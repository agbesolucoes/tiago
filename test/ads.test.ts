import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adsReports } from "../src/db/schema";
import {
  addDays,
  evaluateAudience,
  evaluateCampaign,
  EMPTY,
  finish,
  localDate,
  mondayOf,
  periodsFor,
  routineKey,
  runDueRoutines,
  type CampaignData,
} from "../src/integrations/ads-evaluator";
import { metaFetch, resultTypeFor } from "../src/integrations/meta-ads";
import { call, db, json, makeUser, type TestUser } from "./helpers";

// ---------- Meta falsa ----------

const MSG = "onsite_conversion.messaging_conversation_started_7d";
const row = (o: { id?: string; spend: number; imp: number; reach: number; link?: number; msg?: number; lead?: number; freq?: number; extra?: Record<string, string> }) => ({
  ...(o.id && { campaign_id: o.id, campaign_name: o.id === "c1" ? "Promo Piso" : "Vídeo Leads" }),
  spend: String(o.spend),
  impressions: String(o.imp),
  reach: String(o.reach),
  frequency: String(o.freq ?? o.imp / o.reach),
  clicks: String(o.link ?? 0),
  inline_link_clicks: String(o.link ?? 0),
  actions: [
    ...(o.msg ? [{ action_type: MSG, value: String(o.msg) }] : []),
    ...(o.lead ? [{ action_type: "lead", value: String(o.lead) }] : []),
  ],
  ...o.extra,
});

let tokenOk = true;
let calls: string[] = [];

function fakeMeta(url: URL) {
  const path = url.pathname.replace(/^\/v[\d.]+\//, "");
  if (path === "me") return tokenOk ? { id: "9", name: "Central (usuário do sistema)" } : { error: { message: "Invalid OAuth access token", code: 190 } };
  if (!tokenOk) return { error: { message: "Invalid OAuth access token", code: 190 } };
  if (path === "me/adaccounts")
    return {
      data: [
        { account_id: "111", name: "Omega Pisos", account_status: 1, currency: "BRL" },
        { account_id: "222", name: "Omega Rede", account_status: 1, currency: "BRL" },
        { account_id: "333", name: "Conta antiga", account_status: 101, currency: "BRL" },
      ],
    };
  if (path === "act_111/campaigns")
    return {
      data: [
        { id: "c1", name: "Promo Piso", objective: "OUTCOME_ENGAGEMENT", effective_status: "ACTIVE" },
        { id: "c2", name: "Vídeo Leads", objective: "OUTCOME_LEADS", effective_status: "ACTIVE" },
      ],
    };
  if (path === "act_222/campaigns" || path === "act_222/insights") return { data: [] };
  if (path === "act_111/insights") {
    const tr = JSON.parse(url.searchParams.get("time_range")!);
    const breakdowns = url.searchParams.get("breakdowns");
    const today = localDate(Date.now(), "America/Sao_Paulo");
    const y = addDays(today, -1);
    if (breakdowns === "age,gender")
      return {
        data: [
          row({ spend: 100, imp: 4000, reach: 1500, link: 40, msg: 2, extra: { age: "35-44", gender: "female" } }),
          row({ spend: 60, imp: 3000, reach: 1500, link: 60, msg: 20, extra: { age: "25-34", gender: "male" } }),
          row({ spend: 40, imp: 2000, reach: 900, link: 30, msg: 3, extra: { age: "25-34", gender: "female" } }),
        ],
      };
    if (breakdowns === "region") return { data: [row({ spend: 200, imp: 9000, reach: 3000, msg: 25, extra: { region: "Sao Paulo (state)" } })] };
    if (breakdowns) return { data: [row({ spend: 200, imp: 9000, reach: 3000, msg: 25, extra: { publisher_platform: "instagram", platform_position: "stream" } })] };
    if (tr.since === y && tr.until === y)
      return { data: [row({ id: "c1", spend: 30, imp: 1000, reach: 900, link: 5 }), row({ id: "c2", spend: 10, imp: 700, reach: 650, link: 12, lead: 5 })] };
    if (tr.until === y)
      return { data: [row({ id: "c1", spend: 130, imp: 8000, reach: 2000, link: 60, msg: 25 }), row({ id: "c2", spend: 70, imp: 5000, reach: 4000, link: 80, lead: 40 })] };
    return { data: [row({ id: "c1", spend: 100, imp: 7000, reach: 2500, link: 70, msg: 25 }), row({ id: "c2", spend: 60, imp: 4500, reach: 3800, link: 70, lead: 30 })] };
  }
  return { data: [] };
}

const realFetch = metaFetch.impl;
beforeEach(() => {
  tokenOk = true;
  calls = [];
  metaFetch.impl = async (input) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    const body = fakeMeta(url);
    return Response.json(body, { status: "error" in body ? 400 : 200 });
  };
});
afterEach(() => {
  metaFetch.impl = realFetch;
});

async function waitReport(u: TestUser, id: string) {
  for (let i = 0; i < 100; i++) {
    const r = await json(await call(u, "GET", `/api/ads/reports/${id}`));
    if (r.status !== "running") return r;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error("relatório não terminou");
}

async function connect(u: TestUser) {
  const res = await call(u, "PUT", "/api/ads/token", { token: "EAAG-token-de-teste-com-mais-de-20" });
  expect(res.status).toBe(200);
}

describe("avaliador de campanhas", () => {
  it("conecta o token, lista as contas e marca as ativas para monitorar", async () => {
    const u = await makeUser();
    let o = await json(await call(u, "GET", "/api/ads"));
    expect(o.connected).toBe(false);
    expect((await call(u, "POST", "/api/ads/reports", { kind: "diario" })).status).toBe(409);

    await connect(u);
    o = await json(await call(u, "GET", "/api/ads"));
    expect(o).toMatchObject({ connected: true, tokenHint: "e-20", tokenOwner: "Central (usuário do sistema)" });
    expect(o.accounts.map((a: any) => [a.name, a.monitored])).toEqual([
      ["Omega Pisos", true],
      ["Omega Rede", true],
      ["Conta antiga", false],
    ]);
    expect(o.routines.map((r: any) => r.kind)).toEqual(["diario", "semanal", "mensal"]);
    // O token não volta para a tela.
    expect(JSON.stringify(o)).not.toContain("EAAG");

    // Outro workspace não vê nada.
    const other = await makeUser();
    expect((await json(await call(other, "GET", "/api/ads"))).accounts).toEqual([]);
    // Membro comum não troca o token.
    const member = await makeUser({ workspaceId: u.workspaceId, role: "member" });
    expect((await call(member, "PUT", "/api/ads/token", { token: "EAAG-outro-token-de-teste-longo" })).status).toBe(403);
  });

  it("recusa token inválido com mensagem clara", async () => {
    const u = await makeUser();
    tokenOk = false;
    const res = await call(u, "PUT", "/api/ads/token", { token: "EAAG-token-vencido-de-teste-xx" });
    expect(res.status).toBe(400);
    expect((await json(res)).issues[0].message).toContain("venceu ou foi revogado");
  });

  it("gera o relatório diário com alertas e orientações e não repete a mesma orientação", async () => {
    const u = await makeUser();
    await connect(u);
    const accs = (await json(await call(u, "GET", "/api/ads"))).accounts;
    const pisos = accs.find((a: any) => a.accountId === "111");
    await call(u, "PATCH", `/api/ads/accounts/${pisos.id}`, { client: "Omega Pisos SP", costGoal: 5 });

    const res = await call(u, "POST", "/api/ads/reports", { kind: "diario" });
    expect(res.status).toBe(202);
    const r = await waitReport(u, (await json(res)).id);
    expect(r.status).toBe("ready");
    expect(r.summary).toContain("# Relatório diário de campanhas");
    expect(r.summary).toContain("Omega Pisos (Omega Pisos SP)");
    expect(r.summary).toContain("Sem veiculação no período");
    expect(r.summary).toContain("Omega Rede");
    expect(r.summary).toContain("Homens 25-34");
    // Conta encerrada não é lida.
    expect(calls.some((p) => p.includes("act_333"))).toBe(false);

    const evals = await json(await call(u, "GET", "/api/ads/evaluations?status=abertas"));
    const keys = evals.map((e: any) => e.ruleKey).sort();
    expect(keys).toEqual(["ctr_caiu:c1", "escalar:c2", "poucos_posicionamentos:111", "publico_idade:111", "saturacao:c1", "sem_resultado:c1"]);
    const sem = evals.find((e: any) => e.ruleKey === "sem_resultado:c1");
    expect(sem).toMatchObject({ severity: "alta", category: "alerta", campaignName: "Promo Piso", accountName: "Omega Pisos", status: "pendente" });
    const pub = evals.find((e: any) => e.ruleKey === "publico_idade:111");
    expect(pub.diagnosis).toContain("Mulheres 35-44");
    expect(pub.diagnosis).toContain("Homens 25-34");

    // Em teste ganha revisão em 3 dias.
    const sat = evals.find((e: any) => e.ruleKey === "saturacao:c1");
    const patched = await json(await call(u, "PATCH", `/api/ads/evaluations/${sat.id}`, { status: "em_teste", note: "criativo novo" }));
    expect(patched.reviewDate).toBe(addDays(localDate(Date.now(), "America/Sao_Paulo"), 3));
    // Descartada não volta.
    await call(u, "PATCH", `/api/ads/evaluations/${pub.id}`, { status: "descartada" });

    const r2 = await waitReport(u, (await json(await call(u, "POST", "/api/ads/reports", { kind: "diario" }))).id);
    expect(r2.status).toBe("ready");
    const all = await json(await call(u, "GET", "/api/ads/evaluations"));
    expect(all).toHaveLength(6);
    expect(all.find((e: any) => e.id === sat.id)).toMatchObject({ status: "em_teste", note: "criativo novo", occurrences: 1 });

    // Manual, com data, para a agenda.
    const manual = await call(u, "POST", "/api/ads/evaluations", { title: "Conferir teste de público", accountId: "111", reviewDate: "2026-12-20" });
    expect(manual.status).toBe(201);
    expect(await json(manual)).toMatchObject({ source: "manual", accountName: "Omega Pisos", category: "outro" });
    expect((await call(u, "POST", "/api/ads/evaluations", { title: "x", accountId: "999" })).status).toBe(400);
  });

  it("relatório falha com o motivo quando o token vence", async () => {
    const u = await makeUser();
    await connect(u);
    tokenOk = false;
    const r = await waitReport(u, (await json(await call(u, "POST", "/api/ads/reports", { kind: "semanal" }))).id);
    expect(r.status).toBe("failed");
    expect(r.error).toContain("venceu");
    expect((await json(await call(u, "GET", "/api/ads"))).lastError).toContain("venceu");
  });

  it("rotinas rodam uma vez por período, depois do horário", async () => {
    const u = await makeUser();
    await connect(u);
    await call(u, "PATCH", "/api/ads/routines/semanal", { active: false });
    await call(u, "PATCH", "/api/ads/routines/mensal", { active: false });
    const deps = { db: db(), env };
    // 06h em São Paulo: cedo demais.
    const today = localDate(Date.now(), "America/Sao_Paulo");
    const at = (h: number) => Date.parse(`${today}T${String(h + 3).padStart(2, "0")}:05:00Z`);
    const kinds = async () => (await db().select().from(adsReports).where(eq(adsReports.workspaceId, u.workspaceId))).map((r) => r.kind);
    await runDueRoutines({ ...deps, now: () => at(6) });
    expect(await kinds()).toEqual([]);
    await runDueRoutines({ ...deps, now: () => at(8) });
    expect(await kinds()).toEqual(["diario"]);
    await runDueRoutines({ ...deps, now: () => at(9) });
    expect(await kinds()).toEqual(["diario"]);
  });
});

describe("regras", () => {
  it("períodos de cada relatório", () => {
    expect(periodsFor("diario", "2026-12-17")).toEqual({ current: ["2026-12-16", "2026-12-16"], baseline: ["2026-12-09", "2026-12-15"], window: ["2026-12-10", "2026-12-16"] });
    expect(periodsFor("semanal", "2026-12-14").current).toEqual(["2026-12-07", "2026-12-13"]);
    expect(periodsFor("mensal", "2026-03-01")).toMatchObject({ current: ["2026-02-01", "2026-02-28"], baseline: ["2026-01-01", "2026-01-31"] });
    expect(mondayOf("2026-12-17")).toBe("2026-12-14");
    expect(routineKey("mensal", "2026-12-17")).toBe("2026-12-01");
  });

  it("tipo de resultado pelo objetivo", () => {
    expect(resultTypeFor("OUTCOME_ENGAGEMENT", [{ action_type: MSG, value: "3" }]).label).toBe("conversas");
    expect(resultTypeFor("OUTCOME_TRAFFIC", []).label).toBe("cliques no link");
    expect(resultTypeFor("OUTCOME_AWARENESS", []).action).toBe("reach");
    expect(resultTypeFor("OUTCOME_LEADS", [{ action_type: "lead", value: "2" }]).label).toBe("leads");
  });

  it("campanha ativa sem entrega vira alerta e para por aí", () => {
    const c: CampaignData = { id: "x", name: "X", status: "ACTIVE", label: "leads", action: "lead", current: { ...EMPTY }, baseline: { ...EMPTY }, window: { ...EMPTY } };
    const f = evaluateCampaign(c, { accountId: "1", accountName: "A", costGoal: null, kind: "diario", periods: periodsFor("diario", "2026-12-17") }, []);
    expect(f.map((x) => x.key)).toEqual(["sem_entrega:x"]);
  });

  it("custo subiu explica a causa provável", () => {
    const m = (spend: number, imp: number, link: number, results: number) => finish({ ...EMPTY, spend, impressions: imp, reach: imp / 1.5, linkClicks: link, results, frequency: 1.5 });
    const c: CampaignData = { id: "y", name: "Y", status: "ACTIVE", label: "leads", action: "lead", current: m(50, 1000, 10, 5), baseline: m(140, 7000, 70, 28), window: m(190, 8000, 80, 33) };
    const f = evaluateCampaign(c, { accountId: "1", accountName: "A", costGoal: null, kind: "diario", periods: periodsFor("diario", "2026-12-17") }, []);
    const up = f.find((x) => x.key === "custo_subiu:y")!;
    expect(up.severity).toBe("alta");
    expect(up.recommendation).toContain("leilão ficou mais caro");
  });

  it("público com poucos resultados compara por clique", () => {
    const f = evaluateAudience(
      "regiao",
      [
        { name: "São Paulo", spend: 80, results: 1, linkClicks: 20, impressions: 4000 },
        { name: "Campinas", spend: 20, results: 0, linkClicks: 30, impressions: 2000 },
      ],
      "leads",
      { accountId: "1", accountName: "A", costGoal: null, kind: "semanal", periods: periodsFor("semanal", "2026-12-17") },
    );
    expect(f).toHaveLength(1);
    expect(f[0].diagnosis).toContain("por clique no link");
    expect(f[0].diagnosis).toContain("Campinas saiu por");
  });
});

import { and, asc, desc, eq, inArray, type SQL } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { adsAccounts, adsEvalCategories, adsEvaluations, adsEvalStatuses, adsReports, adsRoutines, adsSettings } from "../db/schema";
import {
  addDays,
  AdsError,
  ensureRoutines,
  localDate,
  refreshAccounts,
  REPORT_TIMEOUT,
  runReport,
  saveToken,
  startReport,
} from "../integrations/ads-evaluator";
import { importReport } from "../integrations/ads-import";
import { MetaError } from "../integrations/meta-ads";
import { newId } from "../lib/crypto";
import { toIso } from "../lib/time";
import { requireRole, type AppEnv, type RequestContext } from "./context";
import { notFound, parseBody, ValidationError } from "./helpers";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use AAAA-MM-DD");
const text = (max: number) => z.string().trim().max(max);

const tokenBody = z.strictObject({ token: z.string().trim().min(20, "cole o token completo").max(2000) });
const accountBody = z.strictObject({
  client: text(120).nullable().optional(),
  monitored: z.boolean().optional(),
  costGoal: z.number().positive().max(1_000_000).nullable().optional(),
  note: text(2000).nullable().optional(),
});
const reportBody = z.strictObject({ kind: z.enum(["diario", "semanal", "mensal", "manual"]).default("manual") });
const evalCreate = z.strictObject({
  title: text(200).min(1, "escreva o título"),
  category: z.enum(adsEvalCategories).default("outro"),
  severity: z.enum(["alta", "media", "baixa"]).default("media"),
  accountId: text(40).nullable().optional(),
  campaignName: text(300).nullable().optional(),
  diagnosis: text(4000).nullable().optional(),
  recommendation: text(4000).nullable().optional(),
  reviewDate: date.nullable().optional(),
  note: text(4000).nullable().optional(),
});
const evalPatch = z.strictObject({
  status: z.enum(adsEvalStatuses).optional(),
  severity: z.enum(["alta", "media", "baixa"]).optional(),
  reviewDate: date.nullable().optional(),
  note: text(4000).nullable().optional(),
  title: text(200).min(1).optional(),
  diagnosis: text(4000).nullable().optional(),
  recommendation: text(4000).nullable().optional(),
});
const num = z.number().finite().min(0).max(1e12);
const opt = (max: number) => z.string().trim().max(max).nullable().optional();
const fileRow = z.object({
  account: z.string().trim().min(1).max(300),
  accountId: opt(60),
  campaign: z.string().trim().min(1).max(500),
  campaignId: opt(60),
  date,
  spend: num,
  impressions: num,
  reach: num,
  linkClicks: num,
  results: num,
  resultAction: opt(200),
  resultLabel: opt(200),
  delivery: opt(100),
  objective: opt(100),
  age: opt(40),
  gender: opt(40),
  region: opt(200),
  platform: opt(100),
  placement: opt(200),
});
const importBody = z.strictObject({
  kind: z.enum(["diario", "semanal", "mensal"]).default("diario"),
  files: z.array(z.string().trim().max(300)).max(10).default([]),
  rows: z.array(fileRow).min(1, "o arquivo não tem linhas por dia").max(40_000, "arquivo grande demais: exporte um período menor"),
});
const routinePatch = z.strictObject({ active: z.boolean().optional(), hour: z.number().int().min(0).max(23).optional() });

type Report = typeof adsReports.$inferSelect;

function reportView(r: Report, full: boolean) {
  const stale = r.status === "running" && r.updatedAt < Date.now() - REPORT_TIMEOUT;
  return {
    id: r.id,
    kind: r.kind,
    periodStart: r.periodStart,
    periodEnd: r.periodEnd,
    status: stale ? "failed" : r.status,
    error: stale ? "o relatório não terminou; gere de novo" : r.error,
    evaluations: r.evaluations,
    ...(full && { summary: r.summary, data: r.data }),
    createdAt: toIso(r.createdAt),
    updatedAt: toIso(r.updatedAt),
  };
}

const evalView = (e: typeof adsEvaluations.$inferSelect) => ({ ...e, workspaceId: undefined, createdAt: toIso(e.createdAt), updatedAt: toIso(e.updatedAt) });

async function getEval(ctx: RequestContext, id: string) {
  return (await ctx.db.query.adsEvaluations.findFirst({ where: and(eq(adsEvaluations.id, id), eq(adsEvaluations.workspaceId, ctx.workspaceId)) })) ?? notFound();
}

/** Erros da Meta viram mensagem para a tela, não erro interno. */
function metaFailure(e: unknown) {
  if (e instanceof MetaError || e instanceof AdsError) return e.message;
  throw e;
}

export function registerAds(api: Hono<AppEnv>) {
  api.get("/ads", async (c) => {
    const ctx = c.get("ctx");
    const s = await ctx.db.query.adsSettings.findFirst({ where: eq(adsSettings.workspaceId, ctx.workspaceId) });
    const accounts = await ctx.db.select().from(adsAccounts).where(eq(adsAccounts.workspaceId, ctx.workspaceId)).orderBy(desc(adsAccounts.monitored), asc(adsAccounts.name));
    const routines = await ctx.db.select().from(adsRoutines).where(eq(adsRoutines.workspaceId, ctx.workspaceId));
    const open = await ctx.db
      .select({ severity: adsEvaluations.severity, status: adsEvaluations.status })
      .from(adsEvaluations)
      .where(and(eq(adsEvaluations.workspaceId, ctx.workspaceId), inArray(adsEvaluations.status, ["pendente", "em_teste"])));
    const order = { diario: 0, semanal: 1, mensal: 2 };
    return c.json({
      connected: !!s?.tokenEnc,
      tokenHint: s?.tokenHint ?? null,
      tokenOwner: s?.tokenOwner ?? null,
      lastSyncAt: toIso(s?.lastSyncAt),
      lastError: s?.lastError ?? null,
      encryption: !!c.env.TOKEN_ENCRYPTION_KEY,
      today: localDate(Date.now(), ctx.timezone),
      timezone: ctx.timezone,
      accounts: accounts.map((a) => ({ ...a, workspaceId: undefined, createdAt: toIso(a.createdAt), updatedAt: toIso(a.updatedAt) })),
      routines: routines.sort((a, b) => order[a.kind] - order[b.kind]).map((r) => ({ ...r, workspaceId: undefined, createdAt: toIso(r.createdAt), updatedAt: toIso(r.updatedAt) })),
      open: {
        total: open.length,
        alta: open.filter((o) => o.severity === "alta").length,
        emTeste: open.filter((o) => o.status === "em_teste").length,
      },
    });
  });

  api.put("/ads/token", async (c) => {
    const ctx = c.get("ctx");
    requireRole(ctx, "owner", "admin");
    if (!c.env.TOKEN_ENCRYPTION_KEY) return c.json({ error: "falta TOKEN_ENCRYPTION_KEY no servidor para guardar o token com segurança" }, 409);
    const body = await parseBody(c, tokenBody);
    try {
      const me = await saveToken({ db: ctx.db, env: c.env }, ctx.workspaceId, body.token);
      return c.json({ ok: true, owner: me.name });
    } catch (e) {
      throw new ValidationError([{ path: "token", message: metaFailure(e) }]);
    }
  });

  api.delete("/ads/token", async (c) => {
    const ctx = c.get("ctx");
    requireRole(ctx, "owner", "admin");
    await ctx.db.update(adsSettings).set({ tokenEnc: null, tokenHint: null, tokenOwner: null, updatedAt: Date.now() }).where(eq(adsSettings.workspaceId, ctx.workspaceId));
    return c.body(null, 204);
  });

  api.post("/ads/accounts/refresh", async (c) => {
    const ctx = c.get("ctx");
    try {
      const n = await refreshAccounts({ db: ctx.db, env: c.env }, ctx.workspaceId);
      return c.json({ ok: true, accounts: n });
    } catch (e) {
      const msg = metaFailure(e);
      await ctx.db.update(adsSettings).set({ lastError: msg }).where(eq(adsSettings.workspaceId, ctx.workspaceId));
      return c.json({ error: msg }, 502);
    }
  });

  api.patch("/ads/accounts/:id", async (c) => {
    const ctx = c.get("ctx");
    const body = await parseBody(c, accountBody);
    const acc = await ctx.db.query.adsAccounts.findFirst({ where: and(eq(adsAccounts.id, c.req.param("id")), eq(adsAccounts.workspaceId, ctx.workspaceId)) });
    if (!acc) notFound();
    const set = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined));
    if (typeof set.client === "string" && !set.client) set.client = null;
    await ctx.db.update(adsAccounts).set({ ...set, updatedAt: Date.now() }).where(eq(adsAccounts.id, acc.id));
    const row = (await ctx.db.query.adsAccounts.findFirst({ where: eq(adsAccounts.id, acc.id) }))!;
    return c.json({ ...row, workspaceId: undefined, createdAt: toIso(row.createdAt), updatedAt: toIso(row.updatedAt) });
  });

  // ---------- Relatórios ----------

  api.get("/ads/reports", async (c) => {
    const ctx = c.get("ctx");
    const rows = await ctx.db
      .select()
      .from(adsReports)
      .where(eq(adsReports.workspaceId, ctx.workspaceId))
      .orderBy(desc(adsReports.createdAt))
      .limit(Math.min(Number(c.req.query("limit") ?? 60) || 60, 200));
    return c.json(rows.map((r) => reportView(r, false)));
  });

  api.get("/ads/reports/:id", async (c) => {
    const ctx = c.get("ctx");
    const r = await ctx.db.query.adsReports.findFirst({ where: and(eq(adsReports.id, c.req.param("id")), eq(adsReports.workspaceId, ctx.workspaceId)) });
    return c.json(reportView(r ?? notFound(), true));
  });

  /** Gera um relatório agora, em segundo plano; a tela acompanha pelo GET. */
  api.post("/ads/reports", async (c) => {
    const ctx = c.get("ctx");
    const body = await parseBody(c, reportBody);
    const s = await ctx.db.query.adsSettings.findFirst({ where: eq(adsSettings.workspaceId, ctx.workspaceId) });
    if (!s?.tokenEnc) return c.json({ error: "conecte a Meta primeiro, na aba Contas" }, 409);
    const running = await ctx.db.query.adsReports.findFirst({
      where: and(eq(adsReports.workspaceId, ctx.workspaceId), eq(adsReports.status, "running")),
      orderBy: desc(adsReports.createdAt),
    });
    if (running && reportView(running, false).status === "running") return c.json({ error: "já há um relatório sendo gerado; espere terminar" }, 409);
    const deps = { db: ctx.db, env: c.env };
    const id = await startReport(deps, ctx.workspaceId, body.kind);
    c.executionCtx.waitUntil(runReport(deps, id));
    const r = (await ctx.db.query.adsReports.findFirst({ where: eq(adsReports.id, id) }))!;
    return c.json(reportView(r, true), 202);
  });

  /** Relatório a partir do arquivo exportado do Gerenciador de Anúncios (a tela já manda as linhas lidas). */
  api.post("/ads/imports", async (c) => {
    const ctx = c.get("ctx");
    const body = await parseBody(c, importBody);
    const r = await importReport({ db: ctx.db, env: c.env }, ctx.workspaceId, ctx.timezone, body.kind, body.rows, body.files);
    return c.json(r, 201);
  });

  api.delete("/ads/reports/:id", async (c) => {
    const ctx = c.get("ctx");
    await ctx.db.delete(adsReports).where(and(eq(adsReports.id, c.req.param("id")), eq(adsReports.workspaceId, ctx.workspaceId)));
    return c.body(null, 204);
  });

  // ---------- Avaliações ----------

  api.get("/ads/evaluations", async (c) => {
    const ctx = c.get("ctx");
    const status = c.req.query("status");
    const where: SQL[] = [eq(adsEvaluations.workspaceId, ctx.workspaceId)];
    if (status === "abertas") where.push(inArray(adsEvaluations.status, ["pendente", "em_teste"]));
    else if (status && (adsEvalStatuses as readonly string[]).includes(status)) where.push(eq(adsEvaluations.status, status as (typeof adsEvalStatuses)[number]));
    const acc = c.req.query("accountId");
    if (acc) where.push(eq(adsEvaluations.accountId, acc));
    const rows = await ctx.db
      .select()
      .from(adsEvaluations)
      .where(and(...where))
      .orderBy(desc(adsEvaluations.lastSeen), desc(adsEvaluations.updatedAt))
      .limit(500);
    return c.json(rows.map(evalView));
  });

  /** Avaliação ou revisão escrita à mão (ex.: "conferir teste de público na sexta"). */
  api.post("/ads/evaluations", async (c) => {
    const ctx = c.get("ctx");
    const body = await parseBody(c, evalCreate);
    let accountName: string | null = null;
    if (body.accountId) {
      const acc = await ctx.db.query.adsAccounts.findFirst({ where: and(eq(adsAccounts.workspaceId, ctx.workspaceId), eq(adsAccounts.accountId, body.accountId)) });
      if (!acc) throw new ValidationError([{ path: "accountId", message: "conta não encontrada" }]);
      accountName = acc.name;
    }
    const today = localDate(Date.now(), ctx.timezone);
    const id = newId();
    await ctx.db.insert(adsEvaluations).values({
      id,
      workspaceId: ctx.workspaceId,
      source: "manual",
      firstSeen: today,
      lastSeen: today,
      accountName,
      ...body,
      accountId: body.accountId ?? null,
    });
    return c.json(evalView(await getEval(ctx, id)), 201);
  });

  api.patch("/ads/evaluations/:id", async (c) => {
    const ctx = c.get("ctx");
    const body = await parseBody(c, evalPatch);
    const ev = await getEval(ctx, c.req.param("id"));
    const set: Record<string, unknown> = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined));
    // Em teste sem data: a revisão fica para daqui a 3 dias (48 a 72 horas para a Meta reaprender).
    if (body.status === "em_teste" && body.reviewDate === undefined && !ev.reviewDate) set.reviewDate = addDays(localDate(Date.now(), ctx.timezone), 3);
    await ctx.db.update(adsEvaluations).set({ ...set, updatedAt: Date.now() }).where(eq(adsEvaluations.id, ev.id));
    return c.json(evalView(await getEval(ctx, ev.id)));
  });

  api.delete("/ads/evaluations/:id", async (c) => {
    const ctx = c.get("ctx");
    const ev = await getEval(ctx, c.req.param("id"));
    await ctx.db.delete(adsEvaluations).where(eq(adsEvaluations.id, ev.id));
    return c.body(null, 204);
  });

  // ---------- Rotinas ----------

  api.patch("/ads/routines/:kind", async (c) => {
    const ctx = c.get("ctx");
    const kind = c.req.param("kind");
    if (!["diario", "semanal", "mensal"].includes(kind)) notFound();
    const body = await parseBody(c, routinePatch);
    await ensureRoutines(ctx.db, ctx.workspaceId);
    await ctx.db
      .update(adsRoutines)
      .set({ ...Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)), updatedAt: Date.now() })
      .where(and(eq(adsRoutines.workspaceId, ctx.workspaceId), eq(adsRoutines.kind, kind as "diario")));
    const r = (await ctx.db.query.adsRoutines.findFirst({ where: and(eq(adsRoutines.workspaceId, ctx.workspaceId), eq(adsRoutines.kind, kind as "diario")) }))!;
    return c.json({ ...r, workspaceId: undefined, createdAt: toIso(r.createdAt), updatedAt: toIso(r.updatedAt) });
  });
}

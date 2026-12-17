import { and, eq } from "drizzle-orm";
import { adsAccounts, adsReports } from "../db/schema";
import type { AdsFileRow } from "../lib/ads-file";
import { newId } from "../lib/crypto";
import {
  addDays,
  buildMarkdown,
  collectAccount,
  localDate,
  periodsFor,
  saveFindings,
  type AccountReport,
  type AdsSource,
  type Deps,
  type ReportKind,
} from "./ads-evaluator";
import { labelForAction, type InsightRow, type MetaCampaign } from "./meta-ads";

// Relatório a partir do arquivo exportado do Gerenciador de Anúncios: mesmas regras da API,
// para quem não pode (ou não quer) criar um app de desenvolvedor na Meta.

const FILE_RESULT = "file_result";
/** Nome que o leitor dá quando o arquivo não tem a coluna da conta. */
const UNNAMED = "Conta importada";

const isBreakdown = (r: AdsFileRow) => !!(r.age || r.gender || r.region || r.platform || r.placement);
const campaignKey = (r: AdsFileRow) => r.campaignId || r.campaign;

function toInsight(rows: AdsFileRow[], extra: Partial<InsightRow> = {}): InsightRow {
  const sum = (f: (r: AdsFileRow) => number) => rows.reduce((s, r) => s + f(r), 0);
  const reach = sum((r) => r.reach);
  const impressions = sum((r) => r.impressions);
  return {
    spend: String(sum((r) => r.spend)),
    impressions: String(impressions),
    // Alcance somado dia a dia: a mesma pessoa conta mais de uma vez, então a frequência sai aproximada (para menos).
    reach: String(reach),
    frequency: String(reach ? impressions / reach : 0),
    clicks: String(sum((r) => r.linkClicks)),
    inline_link_clicks: String(sum((r) => r.linkClicks)),
    actions: [{ action_type: FILE_RESULT, value: String(sum((r) => r.results)) }],
    ...extra,
  };
}

export function fileSource(rows: AdsFileRow[]): AdsSource {
  const base = rows.filter((r) => !isBreakdown(r));
  const between = (r: AdsFileRow, since: string, until: string) => r.date >= since && r.date <= until;
  const types = new Map<string, { action: string; label: string }>();
  for (const r of base) {
    if (types.has(campaignKey(r)) || !(r.resultAction || r.resultLabel)) continue;
    const a = r.resultAction ?? "";
    const known = labelForAction(a);
    if (a === "reach" || a === "link_click") types.set(campaignKey(r), { action: a, label: known! });
    else types.set(campaignKey(r), { action: FILE_RESULT, label: known ?? r.resultLabel?.toLowerCase() ?? "resultados" });
  }
  return {
    async insights({ since, until, breakdowns }) {
      if (!breakdowns) {
        const groups = new Map<string, AdsFileRow[]>();
        for (const r of base) if (between(r, since, until)) groups.set(campaignKey(r), [...(groups.get(campaignKey(r)) ?? []), r]);
        return [...groups.entries()].map(([id, g]) => toInsight(g, { campaign_id: id, campaign_name: g[0].campaign, objective: g[0].objective ?? undefined }));
      }
      const pick =
        breakdowns === "age,gender"
          ? (r: AdsFileRow) => (r.age || r.gender ? { age: r.age ?? undefined, gender: r.gender ?? "unknown" } : null)
          : breakdowns === "region"
            ? (r: AdsFileRow) => (r.region ? { region: r.region } : null)
            : (r: AdsFileRow) => (r.platform || r.placement ? { publisher_platform: r.platform ?? "", platform_position: r.placement ?? "" } : null);
      const out: InsightRow[] = [];
      for (const r of rows) {
        if (!between(r, since, until)) continue;
        const dims = pick(r);
        if (dims) out.push(toInsight([r], dims));
      }
      return out;
    },
    async campaigns() {
      const last = new Map<string, AdsFileRow>();
      for (const r of base) if (!last.has(campaignKey(r)) || last.get(campaignKey(r))!.date < r.date) last.set(campaignKey(r), r);
      return [...last.entries()].map(([id, r]): MetaCampaign => {
        const d = (r.delivery ?? "").toLowerCase();
        const status = !d ? undefined : /^(ativ|active)/.test(d) ? "ACTIVE" : /reprov|rejected|disapproved/.test(d) ? "DISAPPROVED" : "PAUSED";
        return { id, name: r.campaign, objective: r.objective ?? undefined, effective_status: status };
      });
    },
    resultType: (id) => types.get(id) ?? null,
  };
}

/** Gera o relatório do arquivo e grava as avaliações. Devolve o id do relatório. */
export async function importReport(deps: Deps, workspaceId: string, tz: string, kind: ReportKind, rows: AdsFileRow[], files: string[]) {
  const { db } = deps;
  const dates = rows.map((r) => r.date).sort();
  const last = dates[dates.length - 1];
  // O último dia do arquivo faz o papel de "ontem".
  const periods = periodsFor(kind === "manual" ? "semanal" : kind, kind === "mensal" ? `${addDays(last, 1).slice(0, 7)}-01` : addDays(last, 1));
  // Arquivo sem a coluna da conta (ex.: só o de públicos): se os outros trazem uma conta só, é dela.
  const named = new Map(rows.filter((r) => r.account !== UNNAMED).map((r) => [r.accountId || r.account, r]));
  if (named.size === 1) {
    const only = [...named.values()][0];
    rows = rows.map((r) => (r.account === UNNAMED ? { ...r, account: only.account, accountId: only.accountId } : r));
  }
  const byAccount = new Map<string, AdsFileRow[]>();
  for (const r of rows) {
    const key = r.accountId ? r.accountId.replace(/^act_/, "") : `arquivo:${r.account}`;
    byAccount.set(key, [...(byAccount.get(key) ?? []), r]);
  }
  const done: AccountReport[] = [];
  const idle: string[] = [];
  for (const [accountId, list] of byAccount) {
    let acc = await db.query.adsAccounts.findFirst({ where: and(eq(adsAccounts.workspaceId, workspaceId), eq(adsAccounts.accountId, accountId)) });
    if (!acc) {
      const id = newId();
      // Conta nova vinda do arquivo não entra nas leituras da API (monitorar só vale para a conexão direta).
      await db.insert(adsAccounts).values({ id, workspaceId, accountId, name: list[0].account, monitored: false });
      acc = (await db.query.adsAccounts.findFirst({ where: eq(adsAccounts.id, id) }))!;
    }
    const r = await collectAccount(fileSource(list), acc, kind, periods);
    if (r) done.push(r);
    else idle.push(acc.client ? `${acc.name} (${acc.client})` : acc.name);
  }
  const id = newId();
  await db.insert(adsReports).values({ id, workspaceId, kind, periodStart: periods.current[0], periodEnd: periods.current[1] });
  const findings = done.flatMap((a) => a.findings);
  const saved = await saveFindings(db, workspaceId, id, findings, localDate(deps.now?.() ?? Date.now(), tz));
  const note = `Fonte: arquivo exportado do Gerenciador de Anúncios (${files.join(", ")}; ${rows.length} linhas, ${dates[0]} a ${last}). Frequência aproximada: o arquivo traz o alcance de cada dia, e a mesma pessoa pode contar mais de uma vez.`;
  const summary = buildMarkdown(kind, periods, done, idle, [], note);
  await db
    .update(adsReports)
    .set({
      status: "ready",
      summary,
      evaluations: saved,
      data: { source: "arquivo", files, rows: rows.length, periods, accounts: done.map((a) => ({ accountId: a.accountId, name: a.name, totals: a.totals })) },
      updatedAt: Date.now(),
    })
    .where(eq(adsReports.id, id));
  return { id, accounts: done.length, evaluations: saved, firstDate: dates[0], lastDate: last };
}

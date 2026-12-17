import { and, asc, eq, gte, lte, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { controlAgent, controlDaily, controlIndicators, controlMonthly, controlUnits } from "../db/schema";
import { newId, randomToken, sha256 } from "../lib/crypto";
import { requireRole, type AppEnv, type RequestContext } from "./context";
import { auditInsert, ensureRef, notFound, parseBody, serialize, ValidationError } from "./helpers";

/**
 * Controle anual: planilha de lançamentos diários por unidade (modelo da planilha
 * "Controle Rede Omega - Diário e Anual"), com fechamento mensal opcional e o resumo do ano.
 */

export const METRICS = [
  "students",
  "enrollAnnual",
  "enrollRecurring",
  "enrollMonthly",
  "enrollPacto",
  "cancellations",
  "plansRevenue",
  "totalpassVisits",
  "totalpassValue",
  "wellhubVisits",
  "wellhubValue",
  "otherRevenue",
  "expenses",
] as const;
export type Metric = (typeof METRICS)[number];
type Values = Partial<Record<Metric, number | null>>;

const COUNT_METRICS = new Set<Metric>(["students", "enrollAnnual", "enrollRecurring", "enrollMonthly", "enrollPacto", "cancellations", "totalpassVisits", "wellhubVisits"]);

const count = z.number().int("use um número inteiro").min(0, "não pode ser negativo").max(10_000_000).nullable().optional();
const money = z.number().finite().min(0, "não pode ser negativo").max(1e12).nullable().optional();
const metricFields = Object.fromEntries(METRICS.map((m) => [m, COUNT_METRICS.has(m) ? count : money])) as Record<Metric, typeof count>;

const goal = z.number().finite().min(0).max(1e12).nullable().optional();
const unitFields = {
  name: z.string().trim().min(1, "dê um nome à unidade").max(80),
  active: z.boolean().optional(),
  partners: z.boolean().optional(),
  revenueGoal: goal,
  enrollmentGoal: z.number().int().min(0).max(1e7).nullable().optional(),
  studentsGoal: z.number().int().min(0).max(1e7).nullable().optional(),
  note: z.string().max(500).nullable().optional(),
  position: z.number().finite().optional(),
  pactoKey: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[0-9a-f]{32}$/, "a chave da empresa no Pacto tem 32 letras e números")
    .nullable()
    .optional()
    .or(z.literal("").transform(() => null)),
  pactoUnitId: z.number().int().min(1).max(1e9).nullable().optional(),
};
const unitCreate = z.strictObject(unitFields);
const unitUpdate = z.strictObject({ ...unitFields, name: unitFields.name.optional() });

function isDate(s: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
const dateStr = z.string().refine(isDate, "data inválida (use AAAA-MM-DD)");
const monthStr = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "mês inválido (use AAAA-MM)");
const note = z.string().max(1000).nullable().optional();

const dailyPut = z.strictObject({ unitId: z.string().min(1), date: dateStr, ...metricFields, note });
const monthlyPut = z.strictObject({ unitId: z.string().min(1), month: monthStr, ...metricFields, note });

const indicatorPut = z.strictObject({
  unitId: z.string().min(1),
  month: monthStr,
  asOf: dateStr.nullable().optional(),
  expectedValue: money,
  receivedValue: money,
  delinquencyValue: money,
  delinquentStudents: count,
  riskTotal: count,
  riskBase: count,
  riskLow: count,
  riskHigh: count,
  riskVeryHigh: count,
});

/** O que o agente do Pacto envia de uma vez: dias, fechamentos de meses passados e indicadores do mês. */
export const agentImport = z.strictObject({
  days: z.array(dailyPut.omit({ note: true })).max(5000).optional(),
  closings: z.array(monthlyPut.omit({ note: true })).max(500).optional(),
  indicators: z.array(indicatorPut).max(500).optional(),
  summary: z.string().max(4000).optional(),
});
export type AgentImport = z.infer<typeof agentImport>;
export type IndicatorInput = z.infer<typeof indicatorPut>;

function daysInMonth(year: number, month: number) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Data local de hoje (AAAA-MM-DD) no fuso do workspace. */
function todayLocal(ctx: RequestContext) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: ctx.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(Date.now());
}

function yearParam(v: string | undefined) {
  const y = Number(v ?? new Date().getUTCFullYear());
  if (!Number.isInteger(y) || y < 2000 || y > 2100) throw new ValidationError([{ path: "year", message: "ano inválido" }]);
  return y;
}

async function getUnit(ctx: RequestContext, id: string) {
  const row = await ctx.db.query.controlUnits.findFirst({ where: and(eq(controlUnits.id, id), eq(controlUnits.workspaceId, ctx.workspaceId)) });
  return row ?? notFound();
}

function isEmpty(row: Record<string, unknown>) {
  return METRICS.every((m) => row[m] === null || row[m] === undefined) && !(typeof row.note === "string" && row.note.trim());
}

function pick(before: Record<string, unknown>, changes: Record<string, unknown>) {
  return Object.fromEntries(Object.keys(changes).filter((k) => k in before).map((k) => [k, before[k]]));
}

// ---------- Resumo do ano ----------

type Num = number | null;
const add = (a: Num, b: Num): Num => (a === null ? b : b === null ? a : a + b);
const sumOf = (...xs: Num[]): Num => xs.reduce<Num>((acc, x) => add(acc, x), null);
const ratio = (a: Num, b: Num): Num => (a === null || b === null || b === 0 ? null : a / b);
const round2 = (x: Num) => (x === null ? null : Math.round(x * 100) / 100);

export interface UnitRow {
  id: string;
  name: string;
  active: boolean;
  revenueGoal: number | null;
  /** Primeiro dia controlado (AAAA-MM-DD): o mais antigo entre o cadastro e o primeiro lançamento. Antes dele não há pendência. */
  since?: string | null;
}
export interface DailyRow extends Values {
  unitId: string;
  date: string;
}
export interface MonthlyRow extends Values {
  unitId: string;
  month: string;
}
export interface IndicatorRow {
  unitId: string;
  month: string;
  expectedValue?: number | null;
  receivedValue?: number | null;
  delinquencyValue?: number | null;
  delinquentStudents?: number | null;
  riskTotal?: number | null;
  riskBase?: number | null;
}

export const INDICATORS = [
  "students",
  "enrollAnnual",
  "enrollRecurring",
  "enrollMonthly",
  "enrollPacto",
  "enrollTotal",
  "cancellations",
  "balance",
  "totalpassVisits",
  "wellhubVisits",
  "visitsTotal",
  "plansRevenue",
  "totalpassValue",
  "wellhubValue",
  "otherRevenue",
  "revenue",
  "expenses",
  "result",
  "margin",
  "revenueGoal",
  "goalPct",
  "revenuePerStudent",
  "expectedValue",
  "receivedValue",
  "delinquencyValue",
  "delinquencyPct",
  "delinquentStudents",
  "riskTotal",
  "riskPct",
] as const;
export type Indicator = (typeof INDICATORS)[number];
type Column = Record<Indicator, Num>;

/** Valores de uma unidade num mês: fechamento quando digitado, senão a soma dos dias (alunos = último dia lançado). */
function unitMonth(days: DailyRow[], closing: MonthlyRow | undefined): Record<Metric, Num> {
  const out = {} as Record<Metric, Num>;
  for (const m of METRICS) {
    const official = closing?.[m];
    if (official !== null && official !== undefined) {
      out[m] = official;
      continue;
    }
    if (m === "students") {
      const last = [...days].reverse().find((d) => d[m] !== null && d[m] !== undefined);
      out[m] = last ? (last[m] as number) : null;
    } else {
      out[m] = sumOf(...days.map((d) => d[m] ?? null));
    }
  }
  return out;
}

/**
 * Monta a tabela do controle anual (indicador × mês), seguindo as regras da planilha:
 * faturamento = planos + TotalPass + Wellhub + outras; resultado e margem só com despesas lançadas;
 * alunos ativos é a foto do último dia (não soma entre dias nem meses); % da meta só em meses com
 * faturamento, e no mês em andamento a meta é proporcional aos dias lançados.
 */
export function buildSummary(year: number, units: UnitRow[], daily: DailyRow[], monthly: MonthlyRow[], today: string, indicators: IndicatorRow[] = []) {
  const months: Column[] = [];
  const pending: { unitId: string; name: string; months: { entered: number; expected: number }[] }[] = units.map((u) => ({
    unitId: u.id,
    name: u.name,
    months: [],
  }));
  // Para as colunas Ano e Média.
  let yearResultBase: Num = null;
  let yearResult: Num = null;
  let yearGoal: Num = null;
  let yearRevenueWithGoal: Num = null;

  for (let month = 1; month <= 12; month++) {
    const key = `${year}-${String(month).padStart(2, "0")}`;
    const dim = daysInMonth(year, month);
    const monthStart = `${key}-01`;
    const monthEnd = `${key}-${String(dim).padStart(2, "0")}`;
    /** Dias do mês que já deveriam ter lançamento: do início do controle da unidade até hoje. */
    const expectedDays = (since: string | null | undefined) => {
      const from = since && since > monthStart ? since : monthStart;
      const to = today < monthEnd ? today : monthEnd;
      return from > to ? 0 : Number(to.slice(8, 10)) - Number(from.slice(8, 10)) + 1;
    };

    const col = Object.fromEntries(INDICATORS.map((i) => [i, null])) as Column;
    let resultBase: Num = null;
    let goal: Num = null;
    let revenueWithGoal: Num = null;
    let riskBase: Num = null;

    units.forEach((u, idx) => {
      const ind = indicators.find((i) => i.unitId === u.id && i.month === key);
      if (ind) {
        col.expectedValue = add(col.expectedValue, ind.expectedValue ?? null);
        col.receivedValue = add(col.receivedValue, ind.receivedValue ?? null);
        col.delinquencyValue = add(col.delinquencyValue, ind.delinquencyValue ?? null);
        col.delinquentStudents = add(col.delinquentStudents, ind.delinquentStudents ?? null);
        col.riskTotal = add(col.riskTotal, ind.riskTotal ?? null);
        if (ind.riskTotal !== null && ind.riskTotal !== undefined) riskBase = add(riskBase, ind.riskBase ?? null);
      }
      const days = daily.filter((d) => d.unitId === u.id && d.date.startsWith(key)).sort((a, b) => a.date.localeCompare(b.date));
      const closing = monthly.find((m) => m.unitId === u.id && m.month === key);
      pending[idx].months.push({ entered: new Set(days.map((d) => d.date)).size, expected: u.active ? expectedDays(u.since) : 0 });
      const v = unitMonth(days, closing);
      for (const m of METRICS) col[m] = add(col[m], v[m]);
      // Total de matrículas: os três tipos quando digitados; senão, o total que vem do Pacto.
      col.enrollTotal = add(col.enrollTotal, sumOf(v.enrollAnnual, v.enrollRecurring, v.enrollMonthly) ?? v.enrollPacto);
      const revenue = sumOf(v.plansRevenue, v.totalpassValue, v.wellhubValue, v.otherRevenue);
      if (revenue !== null && v.expenses !== null) {
        resultBase = add(resultBase, revenue);
        col.result = add(col.result, revenue - v.expenses);
      }
      if (revenue !== null && u.revenueGoal) {
        const inProgress = today.slice(0, 7) === key && !closing;
        const share = inProgress ? Math.min(1, new Set(days.map((d) => d.date)).size / dim) : 1;
        goal = add(goal, u.revenueGoal * share);
        revenueWithGoal = add(revenueWithGoal, revenue);
      }
    });

    col.balance = col.enrollTotal === null && col.cancellations === null ? null : (col.enrollTotal ?? 0) - (col.cancellations ?? 0);
    col.visitsTotal = sumOf(col.totalpassVisits, col.wellhubVisits);
    col.revenue = sumOf(col.plansRevenue, col.totalpassValue, col.wellhubValue, col.otherRevenue);
    col.margin = ratio(col.result, resultBase);
    col.revenueGoal = goal;
    col.goalPct = ratio(revenueWithGoal, goal);
    col.revenuePerStudent = ratio(col.revenue, col.students);
    col.delinquencyPct = ratio(col.delinquencyValue, col.expectedValue);
    col.riskPct = ratio(col.riskTotal, riskBase);
    months.push(col);

    yearResultBase = add(yearResultBase, resultBase);
    yearResult = add(yearResult, col.result);
    yearGoal = add(yearGoal, goal);
    yearRevenueWithGoal = add(yearRevenueWithGoal, revenueWithGoal);
  }

  const total = Object.fromEntries(INDICATORS.map((i) => [i, sumOf(...months.map((c) => c[i]))])) as Column;
  total.students = [...months].reverse().find((c) => c.students !== null)?.students ?? null;
  total.result = yearResult;
  total.margin = ratio(yearResult, yearResultBase);
  total.revenueGoal = yearGoal;
  total.goalPct = ratio(yearRevenueWithGoal, yearGoal);
  total.revenuePerStudent = null;
  total.delinquencyPct = ratio(total.delinquencyValue, total.expectedValue);
  // Grupo de risco é foto: no ano vale a do último mês com dado.
  const lastRisk = [...months].reverse().find((c) => c.riskTotal !== null);
  total.riskTotal = lastRisk?.riskTotal ?? null;
  total.riskPct = lastRisk?.riskPct ?? null;
  total.delinquentStudents = null;

  const average = Object.fromEntries(
    INDICATORS.map((i) => {
      const xs = months.map((c) => c[i]).filter((x): x is number => x !== null);
      return [i, xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null];
    }),
  ) as Column;

  const r = (c: Column) => Object.fromEntries(INDICATORS.map((i) => [i, i === "margin" || i === "goalPct" || i === "delinquencyPct" || i === "riskPct" ? c[i] : round2(c[i])])) as Column;
  return { year, months: months.map(r), total: r(total), average: r(average), pending };
}

// ---------- Gravação (tela e agente) ----------

type Fields = Values & { note?: string | null };

/**
 * Salva os campos enviados do dia da unidade (cria a linha se não existir).
 * Campos não enviados ficam como estão. Linha que fica toda vazia é apagada.
 */
export async function saveDaily(ctx: RequestContext, unitId: string, date: string, fields: Fields, audit = true) {
  const where = and(eq(controlDaily.workspaceId, ctx.workspaceId), eq(controlDaily.unitId, unitId), eq(controlDaily.date, date));
  const before = await ctx.db.select().from(controlDaily).where(where).get();
  if (isEmpty({ ...(before ?? {}), ...fields })) {
    if (before) await ctx.db.batch([ctx.db.delete(controlDaily).where(where), auditInsert(ctx, "control_daily", before.id, "delete", before, null)]);
    return null;
  }
  const id = before?.id ?? newId();
  const write = ctx.db
    .insert(controlDaily)
    .values({ id, workspaceId: ctx.workspaceId, unitId, date, ...fields, updatedBy: ctx.userId })
    .onConflictDoUpdate({
      target: [controlDaily.workspaceId, controlDaily.unitId, controlDaily.date],
      set: { ...fields, updatedBy: ctx.userId, updatedAt: Date.now() },
    });
  if (audit) {
    const log = before
      ? auditInsert(ctx, "control_daily", id, "update", pick(before, fields), fields)
      : auditInsert(ctx, "control_daily", id, "create", null, { unitId, date, ...fields });
    await ctx.db.batch([write, log]);
  } else await write;
  return serialize((await ctx.db.select().from(controlDaily).where(where).get())!);
}

/** O mesmo para o fechamento do mês: o campo preenchido substitui a soma dos dias. */
export async function saveClosing(ctx: RequestContext, unitId: string, month: string, fields: Fields, audit = true) {
  const where = and(eq(controlMonthly.workspaceId, ctx.workspaceId), eq(controlMonthly.unitId, unitId), eq(controlMonthly.month, month));
  const before = await ctx.db.select().from(controlMonthly).where(where).get();
  if (isEmpty({ ...(before ?? {}), ...fields })) {
    if (before) await ctx.db.batch([ctx.db.delete(controlMonthly).where(where), auditInsert(ctx, "control_monthly", before.id, "delete", before, null)]);
    return null;
  }
  const id = before?.id ?? newId();
  const write = ctx.db
    .insert(controlMonthly)
    .values({ id, workspaceId: ctx.workspaceId, unitId, month, ...fields, updatedBy: ctx.userId })
    .onConflictDoUpdate({
      target: [controlMonthly.workspaceId, controlMonthly.unitId, controlMonthly.month],
      set: { ...fields, updatedBy: ctx.userId, updatedAt: Date.now() },
    });
  if (audit) {
    const log = before
      ? auditInsert(ctx, "control_monthly", id, "update", pick(before, fields), fields)
      : auditInsert(ctx, "control_monthly", id, "create", null, { unitId, month, ...fields });
    await ctx.db.batch([write, log]);
  } else await write;
  return serialize((await ctx.db.select().from(controlMonthly).where(where).get())!);
}

/** Foto do mês vinda do Pacto (inadimplência e grupo de risco): sobrescreve os campos enviados. */
export async function saveIndicators(ctx: RequestContext, input: IndicatorInput) {
  const { unitId, month, ...fields } = input;
  await ctx.db
    .insert(controlIndicators)
    .values({ id: newId(), workspaceId: ctx.workspaceId, unitId, month, ...fields })
    .onConflictDoUpdate({
      target: [controlIndicators.workspaceId, controlIndicators.unitId, controlIndicators.month],
      set: { ...fields, updatedAt: Date.now() },
    });
}

/** Grava tudo o que o agente mandou. Unidades de outro workspace são recusadas antes de gravar. */
export async function importAgentData(ctx: RequestContext, body: AgentImport) {
  const owned = new Set(
    (await ctx.db.select({ id: controlUnits.id }).from(controlUnits).where(eq(controlUnits.workspaceId, ctx.workspaceId))).map((u) => u.id),
  );
  const all = [...(body.days ?? []), ...(body.closings ?? []), ...(body.indicators ?? [])];
  const bad = all.find((r) => !owned.has(r.unitId));
  if (bad) throw new ValidationError([{ path: "unitId", message: `unidade não encontrada: ${bad.unitId}` }]);
  for (const { unitId, date, ...fields } of body.days ?? []) await saveDaily(ctx, unitId, date, fields, false);
  for (const { unitId, month, ...fields } of body.closings ?? []) await saveClosing(ctx, unitId, month, fields, false);
  for (const ind of body.indicators ?? []) await saveIndicators(ctx, ind);
  const counts = { days: body.days?.length ?? 0, closings: body.closings?.length ?? 0, indicators: body.indicators?.length ?? 0 };
  await ctx.db.batch([
    ctx.db
      .insert(controlAgent)
      .values({ workspaceId: ctx.workspaceId, lastRunAt: Date.now(), lastRunSummary: body.summary ?? null })
      .onConflictDoUpdate({ target: controlAgent.workspaceId, set: { lastRunAt: Date.now(), lastRunSummary: body.summary ?? null, updatedAt: Date.now() } }),
    auditInsert(ctx, "control_import", ctx.workspaceId, "update", null, counts),
  ]);
  return counts;
}

/** Acha o workspace e a pessoa pela chave do agente (Authorization: Bearer ...). */
export async function agentContext(db: RequestContext["db"], key: string): Promise<Omit<RequestContext, "timezone" | "role"> | null> {
  if (!key || key.length < 20) return null;
  const row = await db.query.controlAgent.findFirst({ where: eq(controlAgent.keyHash, await sha256(key)) });
  if (!row?.createdBy) return null;
  return { db, workspaceId: row.workspaceId, userId: row.createdBy };
}

export function registerControl(api: Hono<AppEnv>) {
  // ---------- Unidades ----------

  api.get("/control/units", async (c) => {
    const ctx = c.get("ctx");
    const rows = await ctx.db
      .select()
      .from(controlUnits)
      .where(eq(controlUnits.workspaceId, ctx.workspaceId))
      .orderBy(asc(controlUnits.position), asc(controlUnits.createdAt));
    return c.json(rows.map(serialize));
  });

  api.post("/control/units", async (c) => {
    const ctx = c.get("ctx");
    const body = await parseBody(c, unitCreate);
    const max = await ctx.db
      .select({ max: sql<number | null>`max(${controlUnits.position})` })
      .from(controlUnits)
      .where(eq(controlUnits.workspaceId, ctx.workspaceId))
      .get();
    const row = { id: newId(), workspaceId: ctx.workspaceId, ...body, position: body.position ?? (max?.max ?? 0) + 1 };
    await ctx.db.batch([ctx.db.insert(controlUnits).values(row), auditInsert(ctx, "control_unit", row.id, "create", null, body)]);
    return c.json(serialize(await getUnit(ctx, row.id)), 201);
  });

  api.patch("/control/units/:id", async (c) => {
    const ctx = c.get("ctx");
    const before = await getUnit(ctx, c.req.param("id"));
    const body = await parseBody(c, unitUpdate);
    await ctx.db.batch([
      ctx.db
        .update(controlUnits)
        .set({ ...body, updatedAt: Date.now() })
        .where(and(eq(controlUnits.id, before.id), eq(controlUnits.workspaceId, ctx.workspaceId))),
      auditInsert(ctx, "control_unit", before.id, "update", pick(before, body), body),
    ]);
    return c.json(serialize(await getUnit(ctx, before.id)));
  });

  /** Só apaga unidade sem lançamentos; com histórico, o caminho é desativar. */
  api.delete("/control/units/:id", async (c) => {
    const ctx = c.get("ctx");
    requireRole(ctx, "owner", "admin");
    const before = await getUnit(ctx, c.req.param("id"));
    const [d, m] = await ctx.db.batch([
      ctx.db.select({ id: controlDaily.id }).from(controlDaily).where(eq(controlDaily.unitId, before.id)).limit(1),
      ctx.db.select({ id: controlMonthly.id }).from(controlMonthly).where(eq(controlMonthly.unitId, before.id)).limit(1),
    ]);
    if (d.length || m.length) return c.json({ error: "Esta unidade já tem lançamentos. Desative-a em vez de excluir, para não perder o histórico." }, 409);
    await ctx.db.batch([
      ctx.db.delete(controlUnits).where(and(eq(controlUnits.id, before.id), eq(controlUnits.workspaceId, ctx.workspaceId))),
      auditInsert(ctx, "control_unit", before.id, "delete", before, null),
    ]);
    return c.body(null, 204);
  });

  // ---------- Lançamentos diários ----------

  /** Lançamentos de um período (from/to AAAA-MM-DD, no máximo 1 ano), opcionalmente de uma unidade. */
  api.get("/control/entries", async (c) => {
    const ctx = c.get("ctx");
    const from = c.req.query("from") ?? "";
    const to = c.req.query("to") ?? "";
    if (!isDate(from) || !isDate(to) || to < from) throw new ValidationError([{ path: "from", message: "período inválido" }]);
    const unitId = c.req.query("unitId");
    const rows = await ctx.db
      .select()
      .from(controlDaily)
      .where(
        and(
          eq(controlDaily.workspaceId, ctx.workspaceId),
          gte(controlDaily.date, from),
          lte(controlDaily.date, to),
          unitId ? eq(controlDaily.unitId, unitId) : undefined,
        ),
      )
      .orderBy(asc(controlDaily.date))
      .limit(10_000);
    return c.json(rows.map(serialize));
  });

  /**
   * Salva os campos enviados do dia da unidade (cria a linha se não existir).
   * Campos não enviados ficam como estão. Linha que fica toda vazia é apagada.
   */
  api.put("/control/entries", async (c) => {
    const ctx = c.get("ctx");
    const { unitId, date, ...fields } = await parseBody(c, dailyPut);
    await ensureRef(ctx, controlUnits, unitId, "unitId");
    return c.json(await saveDaily(ctx, unitId, date, fields));
  });

  // ---------- Fechamento mensal (opcional) ----------

  api.get("/control/closings", async (c) => {
    const ctx = c.get("ctx");
    const year = yearParam(c.req.query("year"));
    const unitId = c.req.query("unitId");
    const rows = await ctx.db
      .select()
      .from(controlMonthly)
      .where(
        and(
          eq(controlMonthly.workspaceId, ctx.workspaceId),
          gte(controlMonthly.month, `${year}-01`),
          lte(controlMonthly.month, `${year}-12`),
          unitId ? eq(controlMonthly.unitId, unitId) : undefined,
        ),
      )
      .orderBy(asc(controlMonthly.month));
    return c.json(rows.map(serialize));
  });

  api.put("/control/closings", async (c) => {
    const ctx = c.get("ctx");
    const { unitId, month, ...fields } = await parseBody(c, monthlyPut);
    await ensureRef(ctx, controlUnits, unitId, "unitId");
    return c.json(await saveClosing(ctx, unitId, month, fields));
  });

  // ---------- Agente do Pacto ----------

  api.get("/control/agent", async (c) => {
    const ctx = c.get("ctx");
    const row = await ctx.db.query.controlAgent.findFirst({ where: eq(controlAgent.workspaceId, ctx.workspaceId) });
    return c.json({
      hasKey: !!row?.keyHash,
      keyHint: row?.keyHint ?? null,
      lastRunAt: row?.lastRunAt ? new Date(row.lastRunAt).toISOString() : null,
      lastRunSummary: row?.lastRunSummary ?? null,
    });
  });

  /** Gera (ou troca) a chave do agente. Ela aparece só nesta resposta; o banco guarda o hash. */
  api.post("/control/agent/key", async (c) => {
    const ctx = c.get("ctx");
    requireRole(ctx, "owner", "admin");
    const key = `ctl_${randomToken(24)}`;
    const values = { keyHash: await sha256(key), keyHint: key.slice(-4), createdBy: ctx.userId };
    await ctx.db.batch([
      ctx.db
        .insert(controlAgent)
        .values({ workspaceId: ctx.workspaceId, ...values })
        .onConflictDoUpdate({ target: controlAgent.workspaceId, set: { ...values, updatedAt: Date.now() } }),
      auditInsert(ctx, "control_agent", ctx.workspaceId, "update", null, { keyHint: values.keyHint }),
    ]);
    return c.json({ key, keyHint: values.keyHint });
  });

  api.delete("/control/agent/key", async (c) => {
    const ctx = c.get("ctx");
    requireRole(ctx, "owner", "admin");
    await ctx.db.batch([
      ctx.db.update(controlAgent).set({ keyHash: null, keyHint: null, updatedAt: Date.now() }).where(eq(controlAgent.workspaceId, ctx.workspaceId)),
      auditInsert(ctx, "control_agent", ctx.workspaceId, "delete", null, null),
    ]);
    return c.body(null, 204);
  });

  // ---------- Controle anual ----------

  /** Tabela indicador × mês do ano, de todas as unidades ou de uma (unitId). */
  api.get("/control/summary", async (c) => {
    const ctx = c.get("ctx");
    const year = yearParam(c.req.query("year"));
    const unitId = c.req.query("unitId");
    const [unitRows, firsts, daily, monthly, indicators] = await ctx.db.batch([
      ctx.db
        .select({ id: controlUnits.id, name: controlUnits.name, active: controlUnits.active, revenueGoal: controlUnits.revenueGoal, createdAt: controlUnits.createdAt })
        .from(controlUnits)
        .where(and(eq(controlUnits.workspaceId, ctx.workspaceId), unitId ? eq(controlUnits.id, unitId) : undefined))
        .orderBy(asc(controlUnits.position), asc(controlUnits.createdAt)),
      ctx.db
        .select({ unitId: controlDaily.unitId, first: sql<string>`min(${controlDaily.date})` })
        .from(controlDaily)
        .where(eq(controlDaily.workspaceId, ctx.workspaceId))
        .groupBy(controlDaily.unitId),
      ctx.db
        .select()
        .from(controlDaily)
        .where(
          and(
            eq(controlDaily.workspaceId, ctx.workspaceId),
            gte(controlDaily.date, `${year}-01-01`),
            lte(controlDaily.date, `${year}-12-31`),
            unitId ? eq(controlDaily.unitId, unitId) : undefined,
          ),
        ),
      ctx.db
        .select()
        .from(controlMonthly)
        .where(
          and(
            eq(controlMonthly.workspaceId, ctx.workspaceId),
            gte(controlMonthly.month, `${year}-01`),
            lte(controlMonthly.month, `${year}-12`),
            unitId ? eq(controlMonthly.unitId, unitId) : undefined,
          ),
        ),
      ctx.db
        .select()
        .from(controlIndicators)
        .where(
          and(
            eq(controlIndicators.workspaceId, ctx.workspaceId),
            gte(controlIndicators.month, `${year}-01`),
            lte(controlIndicators.month, `${year}-12`),
            unitId ? eq(controlIndicators.unitId, unitId) : undefined,
          ),
        ),
    ]);
    if (unitId && unitRows.length === 0) notFound();
    const dateFmt = new Intl.DateTimeFormat("en-CA", { timeZone: ctx.timezone, year: "numeric", month: "2-digit", day: "2-digit" });
    const units = unitRows.map(({ createdAt, ...u }) => {
      const created = dateFmt.format(createdAt);
      const first = firsts.find((f) => f.unitId === u.id)?.first;
      return { ...u, since: first && first < created ? first : created };
    });
    return c.json(buildSummary(year, units, daily, monthly, todayLocal(ctx), indicators));
  });
}

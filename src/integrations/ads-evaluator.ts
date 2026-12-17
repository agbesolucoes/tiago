import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import type { Db } from "../db/client";
import { adsAccounts, adsEvaluations, adsReports, adsRoutines, adsSettings, memberships, telegramLinks, workspaces } from "../db/schema";
import type { Env } from "../env";
import { newId } from "../lib/crypto";
import { recordError } from "../lib/log";
import { decryptSecret, encryptSecret } from "../lib/secret";
import { tzOffsetMs } from "../lib/time";
import {
  countResult,
  insights,
  listAccounts,
  listCampaigns,
  MetaError,
  resultTypeFor,
  whoAmI,
  type InsightRow,
  type MetaCampaign,
} from "./meta-ads";
import { pushToUser } from "./push";
import { TelegramClient } from "./telegram-client";

// Avaliador de campanhas: lê a Meta (somente leitura), compara períodos e aplica regras fixas
// para gerar alertas e orientações de público, alcance, criativo e orçamento. Não usa IA nem
// ferramenta paga: tudo sai dos números da própria Meta.

export interface Deps {
  db: Db;
  env: Env;
  now?: () => number;
}

export type ReportKind = "diario" | "semanal" | "mensal" | "manual";
export const REPORT_TIMEOUT = 15 * 60_000;

// ---------- Datas (locais, AAAA-MM-DD) ----------

export function localDate(ms: number, tz: string) {
  return new Date(ms + tzOffsetMs(ms, tz)).toISOString().slice(0, 10);
}
export function localHour(ms: number, tz: string) {
  return new Date(ms + tzOffsetMs(ms, tz)).getUTCHours();
}
export function addDays(date: string, n: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/** Segunda-feira da semana da data. */
export function mondayOf(date: string) {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, -((dow + 6) % 7));
}
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000) + 1;
export const br = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`;
const range = (s: string, e: string) => (s === e ? br(s) : `${br(s)} a ${br(e)}`);

export interface Periods {
  current: [string, string];
  baseline: [string, string];
  /** Janela para frequência e público: ao menos 7 dias, para ter volume. */
  window: [string, string];
}

/** Períodos de cada relatório a partir de "hoje" (o dia corrente não entra: os números ainda mudam). */
export function periodsFor(kind: ReportKind, today: string): Periods {
  const y = addDays(today, -1);
  if (kind === "diario") return { current: [y, y], baseline: [addDays(y, -7), addDays(y, -1)], window: [addDays(y, -6), y] };
  if (kind === "mensal") {
    const first = `${today.slice(0, 7)}-01`;
    const end = addDays(first, -1);
    const start = `${end.slice(0, 7)}-01`;
    const bEnd = addDays(start, -1);
    return { current: [start, end], baseline: [`${bEnd.slice(0, 7)}-01`, bEnd], window: [start, end] };
  }
  const start = addDays(y, -6);
  return { current: [start, y], baseline: [addDays(start, -7), addDays(start, -1)], window: [start, y] };
}

// ---------- Métricas ----------

export interface Metrics {
  spend: number;
  impressions: number;
  reach: number;
  frequency: number;
  clicks: number;
  linkClicks: number;
  results: number;
  /** Custo por resultado (null sem resultado). */
  cpr: number | null;
  /** CTR do link, em %. */
  ctr: number | null;
  cpm: number | null;
  cpc: number | null;
}

export const EMPTY: Metrics = { spend: 0, impressions: 0, reach: 0, frequency: 0, clicks: 0, linkClicks: 0, results: 0, cpr: null, ctr: null, cpm: null, cpc: null };

export function metricsOf(rows: InsightRow[], action: string): Metrics {
  const m = { ...EMPTY };
  for (const r of rows) {
    m.spend += Number(r.spend ?? 0);
    m.impressions += Number(r.impressions ?? 0);
    m.reach += Number(r.reach ?? 0);
    m.clicks += Number(r.clicks ?? 0);
    m.linkClicks += Number(r.inline_link_clicks ?? 0);
    m.results += countResult(r, action);
  }
  // Uma linha só (o caso normal) traz a frequência certa; somando várias, alcance vira aproximação.
  m.frequency = rows.length === 1 ? Number(rows[0].frequency ?? 0) : m.reach ? m.impressions / m.reach : 0;
  return finish(m);
}

export function finish(m: Metrics): Metrics {
  m.spend = Math.round(m.spend * 100) / 100;
  m.cpr = m.results > 0 ? m.spend / m.results : null;
  m.ctr = m.impressions > 0 ? (m.linkClicks / m.impressions) * 100 : null;
  m.cpm = m.impressions > 0 ? (m.spend / m.impressions) * 1000 : null;
  m.cpc = m.linkClicks > 0 ? m.spend / m.linkClicks : null;
  return m;
}

const money = (n: number | null | undefined) =>
  n == null ? "–" : n.toLocaleString("pt-BR", { style: "currency", currency: "BRL", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const int = (n: number | null | undefined) => (n == null ? "–" : Math.round(n).toLocaleString("pt-BR"));
const dec = (n: number | null | undefined, d = 2) => (n == null ? "–" : n.toLocaleString("pt-BR", { minimumFractionDigits: d, maximumFractionDigits: d }));
const pct = (n: number | null | undefined) => (n == null ? "–" : `${dec(n)}%`);
const delta = (cur: number | null, base: number | null) => {
  if (cur == null || base == null || base === 0) return "–";
  const d = ((cur - base) / base) * 100;
  return `${d > 0 ? "+" : ""}${dec(d, 0)}%`;
};

/** Variação sem sinal, para frases como "caiu 30%". */
const change = (cur: number | null, base: number | null) => (cur == null || base == null || base === 0 ? "–" : `${dec(Math.abs(((cur - base) / base) * 100), 0)}%`);

// ---------- Regras ----------

export interface Finding {
  key: string;
  category: "resultado" | "alcance" | "publico" | "criativo" | "orcamento" | "alerta";
  severity: "alta" | "media" | "baixa";
  title: string;
  diagnosis: string;
  recommendation: string;
  metrics: Record<string, number | string | null>;
  accountId: string;
  accountName: string;
  campaignId?: string;
  campaignName?: string;
}

export interface CampaignData {
  id: string;
  name: string;
  objective?: string;
  status?: string;
  label: string;
  action: string;
  current: Metrics;
  baseline: Metrics;
  window: Metrics;
}

export interface AccountCtx {
  accountId: string;
  accountName: string;
  costGoal: number | null;
  kind: ReportKind;
  periods: Periods;
}

/** Avalia uma campanha. `peers` são as demais campanhas da conta, para comparar CPM e custo. */
export function evaluateCampaign(c: CampaignData, a: AccountCtx, peers: CampaignData[]): Finding[] {
  const out: Finding[] = [];
  const { current: C, baseline: B, window: W } = c;
  const days = daysBetween(...a.periods.current);
  const bDays = daysBetween(...a.periods.baseline);
  const wDays = daysBetween(...a.periods.window);
  const when = a.kind === "diario" ? "ontem" : `em ${range(...a.periods.current)}`;
  const freqLimit = wDays <= 7 ? 2.5 : 4;
  const active = c.status === "ACTIVE";
  const base = { accountId: a.accountId, accountName: a.accountName, campaignId: c.id, campaignName: c.name };
  const add = (f: Omit<Finding, keyof typeof base | "key"> & { rule: string }) => {
    const { rule, ...rest } = f;
    out.push({ ...base, ...rest, key: `${rule}:${c.id}` });
  };
  const conv = c.action !== "reach" && c.action !== "link_click";

  if (c.status === "WITH_ISSUES" || c.status === "DISAPPROVED") {
    add({
      rule: "problema_meta",
      category: "alerta",
      severity: "alta",
      title: c.status === "DISAPPROVED" ? "Campanha reprovada" : "Campanha com problema na Meta",
      diagnosis: `A Meta marcou a campanha como ${c.status === "DISAPPROVED" ? "reprovada" : "com problemas"} e a entrega pode estar parada.`,
      recommendation: "Abra a campanha no Gerenciador de Anúncios, veja o aviso no anúncio ou conjunto, corrija (texto, imagem, página de destino ou pagamento) e peça nova análise.",
      metrics: { situacao: c.status },
    });
  }

  if (active && C.impressions === 0) {
    add({
      rule: "sem_entrega",
      category: "alerta",
      severity: "alta",
      title: "Campanha ativa sem entrega",
      diagnosis: `A campanha está ativa, mas não teve nenhuma impressão ${when}.`,
      recommendation:
        "Confira no Gerenciador: anúncio reprovado ou em análise, conjunto pausado, orçamento ou limite de gastos da conta esgotado, cartão recusado ou data de término já passada.",
      metrics: { impressoes: 0 },
    });
    return out;
  }

  const minSpend = a.costGoal ? a.costGoal * 2 : days === 1 ? 20 : 50;
  if (conv && C.spend >= minSpend && C.results === 0) {
    add({
      rule: "sem_resultado",
      category: "alerta",
      severity: "alta",
      title: `Gasto sem ${c.label}`,
      diagnosis: `Gastou ${money(C.spend)} ${when} sem nenhum resultado (${c.label}).`,
      recommendation:
        "Teste o caminho do anúncio como cliente (WhatsApp ou formulário abrindo certo), confira se a conversão está sendo registrada e se o público não ficou restrito demais. Se seguir sem resultado no próximo dia, pause o conjunto e passe a verba para a campanha com melhor custo.",
      metrics: { investido: C.spend, resultados: 0 },
    });
  }

  if (conv && C.cpr != null && B.cpr != null && B.results >= 3 && C.spend >= 10 && C.cpr > B.cpr * 1.3) {
    const r = C.cpr / B.cpr;
    const cpmUp = C.cpm != null && B.cpm != null && C.cpm > B.cpm * 1.2;
    const ctrDown = C.ctr != null && B.ctr != null && C.ctr < B.ctr * 0.8;
    add({
      rule: "custo_subiu",
      category: "resultado",
      severity: r > 1.6 ? "alta" : "media",
      title: `Custo por ${singular(c.label)} subiu ${change(C.cpr, B.cpr)}`,
      diagnosis: `Custo de ${money(C.cpr)} ${when}, contra ${money(B.cpr)} em ${range(...a.periods.baseline)}.${cpmUp ? ` O CPM subiu ${change(C.cpm, B.cpm)}.` : ""}${ctrDown ? ` O CTR caiu ${change(C.ctr, B.ctr)}.` : ""}`,
      recommendation: cpmUp
        ? "O leilão ficou mais caro: o público pode estar saturando ou estreito. Amplie o raio ou as faixas de idade, teste o público Advantage+ e libere todos os posicionamentos."
        : ctrDown
          ? "O anúncio perdeu força. Troque o criativo ou o gancho dos primeiros 3 segundos e teste uma oferta mais direta."
          : "O clique continua, mas converte menos. Confira a mensagem inicial do WhatsApp ou o formulário, o tempo de resposta do atendimento e se a oferta mudou.",
      metrics: { custo: round(C.cpr), custoAnterior: round(B.cpr), cpm: round(C.cpm), ctr: round(C.ctr) },
    });
  }

  if (conv && a.costGoal && C.cpr != null && C.cpr > a.costGoal * 1.2) {
    add({
      rule: "acima_meta",
      category: "resultado",
      severity: C.cpr > a.costGoal * 1.5 ? "alta" : "media",
      title: "Custo acima da meta",
      diagnosis: `Custo por ${singular(c.label)} de ${money(C.cpr)} ${when}; a meta da conta é ${money(a.costGoal)}.`,
      recommendation:
        "Reduza a verba dos conjuntos e anúncios com custo mais alto e concentre nos que estão dentro da meta. Se todos estiverem acima, revise criativo e público antes de aumentar o orçamento.",
      metrics: { custo: round(C.cpr), meta: a.costGoal },
    });
  }

  // Escalar: olha a janela de 7 dias (um dia só é pouco para decidir orçamento).
  const sameAction = peers.filter((p) => p.action === c.action && p.window.results > 0);
  const accSpend = sameAction.reduce((s, p) => s + p.window.spend, 0) + W.spend;
  const accResults = sameAction.reduce((s, p) => s + p.window.results, 0) + W.results;
  const accCpr = accResults > 0 ? accSpend / accResults : null;
  const target = a.costGoal ? a.costGoal * 0.8 : sameAction.length >= 1 && accCpr ? accCpr * 0.75 : null;
  if (conv && active && target && W.cpr != null && W.results >= 5 && W.cpr <= target && W.frequency < freqLimit - 0.5) {
    add({
      rule: "escalar",
      category: "orcamento",
      severity: "baixa",
      title: "Boa campanha para escalar",
      diagnosis: `Custo de ${money(W.cpr)} por ${singular(c.label)} em ${range(...a.periods.window)}, ${a.costGoal ? `abaixo da meta de ${money(a.costGoal)}` : `abaixo da média da conta (${money(accCpr)})`}, e frequência de ${dec(W.frequency)} (público ainda não saturou).`,
      recommendation:
        "Aumente o orçamento entre 15% e 20% e espere 48 a 72 horas antes do próximo aumento, para não reiniciar o aprendizado. Acompanhe o custo e a frequência a cada aumento.",
      metrics: { custo: round(W.cpr), frequencia: round(W.frequency), resultados: W.results },
    });
  }

  if (W.impressions >= 1000 && W.frequency >= freqLimit) {
    const ctrDown = C.ctr != null && B.ctr != null && C.ctr < B.ctr * 0.85;
    add({
      rule: "saturacao",
      category: "alcance",
      severity: W.frequency >= freqLimit + 1 || ctrDown ? "alta" : "media",
      title: "Público saturando (frequência alta)",
      diagnosis: `Cada pessoa viu o anúncio ${dec(W.frequency)} vezes em ${range(...a.periods.window)} (alcance de ${int(W.reach)} pessoas).${ctrDown ? ` O CTR já caiu ${change(C.ctr, B.ctr)}.` : ""}`,
      recommendation:
        "Renove o criativo (vídeo ou imagem e texto novos), amplie o público (raio maior, faixas de idade vizinhas ou público Advantage+) e exclua quem já converteu ou conversou nos últimos 30 dias.",
      metrics: { frequencia: round(W.frequency), alcance: W.reach },
    });
  }

  const others = peers.filter((p) => p.window.impressions >= 1000);
  const oImp = others.reduce((s, p) => s + p.window.impressions, 0);
  const oCpm = oImp ? (others.reduce((s, p) => s + p.window.spend, 0) / oImp) * 1000 : null;
  if (W.impressions >= 1000 && W.cpm != null && ((oCpm && W.cpm > oCpm * 1.5 && W.cpm > 15) || W.cpm >= 40)) {
    add({
      rule: "cpm_alto",
      category: "alcance",
      severity: "media",
      title: "CPM alto: alcance caro",
      diagnosis: `Mil impressões custaram ${money(W.cpm)} em ${range(...a.periods.window)}${oCpm ? `, contra ${money(oCpm)} nas outras campanhas da conta` : ""}.`,
      recommendation:
        "CPM alto costuma indicar público estreito ou muito disputado. Amplie o raio da região, retire interesses que se sobrepõem, teste o público Advantage+ e libere todos os posicionamentos (Reels, Stories e Feed).",
      metrics: { cpm: round(W.cpm), cpmConta: round(oCpm) },
    });
  }

  if (W.impressions >= 2000 && W.ctr != null && W.ctr < 0.6 && c.action !== "reach") {
    add({
      rule: "ctr_baixo",
      category: "criativo",
      severity: "media",
      title: "Poucos cliques no anúncio (CTR baixo)",
      diagnosis: `CTR do link de ${pct(W.ctr)} em ${range(...a.periods.window)}; abaixo de 0,6% o anúncio chama pouca atenção.`,
      recommendation:
        "Teste um criativo novo com a oferta logo no início, vídeo curto vertical (9:16) para Reels e Stories e chamada direta (ex.: \"Chame no WhatsApp\"). Mantenha o antigo rodando junto por 3 dias para comparar.",
      metrics: { ctr: round(W.ctr), impressoes: W.impressions },
    });
  } else if (C.impressions >= 1000 && B.impressions >= 1000 && C.ctr != null && B.ctr != null && C.ctr < B.ctr * 0.7) {
    add({
      rule: "ctr_caiu",
      category: "criativo",
      severity: "media",
      title: `CTR caiu ${change(C.ctr, B.ctr)}`,
      diagnosis: `CTR do link de ${pct(C.ctr)} ${when}, contra ${pct(B.ctr)} antes. Sinal de cansaço do criativo.`,
      recommendation: "Prepare uma variação do criativo (novo gancho, nova imagem ou depoimento) e coloque no mesmo conjunto para a Meta distribuir.",
      metrics: { ctr: round(C.ctr), ctrAnterior: round(B.ctr) },
    });
  }

  const perDay = C.impressions / days;
  const basePerDay = B.impressions / bDays;
  if (active && basePerDay >= 300 && perDay < basePerDay * 0.5) {
    add({
      rule: "queda_entrega",
      category: "alerta",
      severity: "media",
      title: "Entrega caiu pela metade",
      diagnosis: `${int(perDay)} impressões por dia ${when}, contra ${int(basePerDay)} por dia antes.`,
      recommendation: "Confira se o orçamento foi reduzido, se há anúncio em análise ou reprovado e se a conta atingiu o limite de gastos.",
      metrics: { impressoesDia: Math.round(perDay), impressoesDiaAntes: Math.round(basePerDay) },
    });
  }
  return out;
}

export interface Segment {
  name: string;
  spend: number;
  results: number;
  linkClicks: number;
  impressions: number;
}

const GENDER: Record<string, string> = { female: "Mulheres", male: "Homens", unknown: "Gênero não informado" };
const PLACEMENT: Record<string, string> = {
  "facebook/feed": "Feed do Facebook",
  "facebook/facebook_reels": "Reels do Facebook",
  "facebook/facebook_stories": "Stories do Facebook",
  "facebook/marketplace": "Marketplace",
  "facebook/video_feeds": "Vídeos do Facebook",
  "facebook/right_hand_column": "Coluna direita do Facebook",
  "facebook/search": "Busca do Facebook",
  "facebook/instream_video": "Vídeo in-stream do Facebook",
  "instagram/stream": "Feed do Instagram",
  "instagram/story": "Stories do Instagram",
  "instagram/reels": "Reels do Instagram",
  "instagram/explore": "Explorar do Instagram",
  "instagram/explore_home": "Explorar do Instagram",
  "instagram/profile_feed": "Perfil do Instagram",
  "audience_network/classic": "Audience Network",
  "messenger/messenger_inbox": "Messenger",
  "threads/threads_feed": "Threads",
};

export function segmentName(dim: "idade" | "regiao" | "posicionamento", r: InsightRow) {
  if (dim === "idade") return `${GENDER[r.gender ?? "unknown"] ?? r.gender} ${r.age ?? ""}`.trim();
  if (dim === "regiao") return r.region ?? "Sem região";
  const k = `${r.publisher_platform}/${r.platform_position}`;
  return PLACEMENT[k] ?? `${r.publisher_platform ?? ""} · ${r.platform_position ?? ""}`;
}

export function segmentsOf(dim: "idade" | "regiao" | "posicionamento", rows: InsightRow[], action: string): Segment[] {
  const map = new Map<string, Segment>();
  for (const r of rows) {
    const name = segmentName(dim, r);
    const s = map.get(name) ?? { name, spend: 0, results: 0, linkClicks: 0, impressions: 0 };
    s.spend += Number(r.spend ?? 0);
    s.results += countResult(r, action);
    s.linkClicks += Number(r.inline_link_clicks ?? 0);
    s.impressions += Number(r.impressions ?? 0);
    map.set(name, s);
  }
  return [...map.values()].filter((s) => s.spend > 0).sort((a, b) => b.spend - a.spend);
}

const DIM_LABEL = { idade: "idade e gênero", regiao: "região", posicionamento: "posicionamento" } as const;

/** Onde a verba rende mais e onde rende menos, por idade e gênero, região e posicionamento. */
export function evaluateAudience(
  dim: "idade" | "regiao" | "posicionamento",
  segs: Segment[],
  label: string,
  a: AccountCtx,
): Finding[] {
  const total = segs.reduce((s, x) => s + x.spend, 0);
  if (total < 30 || segs.length < 2) {
    if (dim === "posicionamento" && total >= 30 && segs.length === 1)
      return [placementFinding(segs, a)];
    return [];
  }
  const results = segs.reduce((s, x) => s + x.results, 0);
  // Com poucos resultados, compara pelo custo por clique no link.
  const byResult = results >= 5;
  const unit = byResult ? singular(label) : "clique no link";
  const cost = (s: Segment) => (byResult ? (s.results ? s.spend / s.results : null) : s.linkClicks ? s.spend / s.linkClicks : null);
  const avg = byResult ? total / results : (() => {
    const clicks = segs.reduce((s, x) => s + x.linkClicks, 0);
    return clicks ? total / clicks : null;
  })();
  if (!avg) return [];
  const worst = segs
    .filter((s) => s.spend / total >= 0.15)
    .map((s) => ({ s, c: cost(s) }))
    .filter(({ s, c }) => (c == null ? s.spend >= avg * 2 : c >= avg * 1.5))
    .sort((x, y) => y.s.spend - x.s.spend)[0];
  const best = segs
    .filter((s) => s.spend / total >= 0.05 && (byResult ? s.results >= 2 : s.linkClicks >= 10))
    .map((s) => ({ s, c: cost(s)! }))
    .filter(({ c }) => c != null && c <= avg * 0.7)
    .sort((x, y) => x.c - y.c)[0];
  const out: Finding[] = [];
  if (worst || best) {
    const parts: string[] = [];
    if (worst)
      parts.push(
        `${worst.s.name} ficou com ${dec((worst.s.spend / total) * 100, 0)}% da verba e ${worst.c == null ? `nenhum ${unit}` : `custo de ${money(worst.c)} por ${unit}`}`,
      );
    if (best) parts.push(`${best.s.name} saiu por ${money(best.c)} por ${unit}`);
    const recs: string[] = [];
    if (dim === "posicionamento") {
      if (best) recs.push(`Prefira criativos no formato de ${best.s.name} (vertical 9:16 para Reels e Stories, quadrado para Feed).`);
      if (worst) recs.push(`Se ${worst.s.name} seguir caro, exclua esse posicionamento num conjunto de teste e compare por 7 dias.`);
    } else {
      if (best) recs.push(`Crie um conjunto separado para ${best.s.name} com verba própria.`);
      if (worst) recs.push(`Reduza ou exclua ${worst.s.name} num conjunto de teste por 7 dias para comparar.`);
    }
    recs.push(
      byResult
        ? "Custo baixo por contato não garante matrícula ou venda: confira no atendimento quais públicos fecham antes de cortar algum."
        : "Ainda há poucos resultados para comparar por custo de resultado; a comparação usou o custo por clique.",
    );
    out.push({
      key: `publico_${dim}:${a.accountId}`,
      category: "publico",
      severity: worst ? "media" : "baixa",
      title: `Público por ${DIM_LABEL[dim]}: ${best ? `melhor ${best.s.name}` : `${worst!.s.name} caro`}`,
      diagnosis: `Em ${range(...a.periods.window)}, a média da conta foi ${money(avg)} por ${unit}. ${parts.join("; ")}.`,
      recommendation: recs.join(" "),
      metrics: {
        media: round(avg),
        ...(best && { melhor: best.s.name, custoMelhor: round(best.c) }),
        ...(worst && { pior: worst.s.name, custoPior: round(worst.c) }),
      },
      accountId: a.accountId,
      accountName: a.accountName,
    });
  }
  if (dim === "posicionamento" && segs.length <= 2) out.push(placementFinding(segs, a));
  return out;
}

function placementFinding(segs: Segment[], a: AccountCtx): Finding {
  return {
    key: `poucos_posicionamentos:${a.accountId}`,
    category: "alcance",
    severity: "baixa",
    title: "Poucos posicionamentos em uso",
    diagnosis: `A verba saiu só em ${segs.map((s) => s.name).join(" e ")}.`,
    recommendation:
      "Libere os posicionamentos Advantage+ (automáticos) e tenha uma versão vertical do criativo: Reels e Stories costumam trazer alcance mais barato.",
    metrics: { posicionamentos: segs.length },
    accountId: a.accountId,
    accountName: a.accountName,
  };
}

function singular(label: string) {
  const map: Record<string, string> = {
    conversas: "conversa",
    leads: "lead",
    cadastros: "cadastro",
    compras: "compra",
    "cliques no link": "clique no link",
    engajamentos: "engajamento",
    "visualizações de vídeo": "visualização",
    "pessoas alcançadas": "pessoa alcançada",
    resultados: "resultado",
  };
  return map[label] ?? "resultado";
}

const round = (n: number | null | undefined) => (n == null ? null : Math.round(n * 100) / 100);

// ---------- Coleta de uma conta ----------

export interface AccountReport {
  accountId: string;
  name: string;
  client: string | null;
  costGoal: number | null;
  campaigns: CampaignData[];
  totals: { current: Metrics; baseline: Metrics; window: Metrics };
  audience: { idade: Segment[]; regiao: Segment[]; posicionamento: Segment[] };
  audienceLabel: string;
  findings: Finding[];
  error?: string;
}

function sum(list: Metrics[]): Metrics {
  const m = { ...EMPTY };
  for (const x of list) {
    m.spend += x.spend;
    m.impressions += x.impressions;
    m.reach += x.reach;
    m.clicks += x.clicks;
    m.linkClicks += x.linkClicks;
    m.results += x.results;
  }
  // Alcance somado entre campanhas conta a mesma pessoa mais de uma vez: frequência aproximada.
  m.frequency = m.reach ? m.impressions / m.reach : 0;
  return finish(m);
}

/** De onde vêm os números: a API da Meta ou um arquivo exportado do Gerenciador. */
export interface AdsSource {
  insights(opts: { since: string; until: string; level: "campaign" | "account"; breakdowns?: string }): Promise<InsightRow[]>;
  campaigns(): Promise<MetaCampaign[]>;
  /** Tipo de resultado já informado pela fonte (o arquivo traz o indicador de cada campanha). */
  resultType?(campaignId: string): { action: string; label: string } | null;
}

export function metaSource(token: string, accountId: string): AdsSource {
  return {
    insights: (o) => insights(token, accountId, o),
    campaigns: () => listCampaigns(token, accountId),
  };
}

export async function collectAccount(
  src: AdsSource,
  acc: { accountId: string; name: string; client: string | null; costGoal: number | null },
  kind: ReportKind,
  periods: Periods,
): Promise<AccountReport | null> {
  const [ws, we] = periods.window;
  // Janela primeiro: conta sem gasto na janela nem no período não gasta as outras consultas.
  const win = await src.insights({ level: "campaign", since: ws, until: we });
  const same = (a: [string, string], b: [string, string]) => a[0] === b[0] && a[1] === b[1];
  const cur = same(periods.current, periods.window) ? win : await src.insights({ level: "campaign", since: periods.current[0], until: periods.current[1] });
  const campaigns = await src.campaigns().catch(() => [] as MetaCampaign[]);
  const activeIds = new Set(campaigns.filter((c) => c.effective_status === "ACTIVE").map((c) => c.id));
  const spent = [...win, ...cur].some((r) => Number(r.spend ?? 0) > 0);
  if (!spent && !activeIds.size) return null;
  const base = await src.insights({ level: "campaign", since: periods.baseline[0], until: periods.baseline[1] });

  const byId = new Map<string, CampaignData>();
  const info = new Map(campaigns.map((c) => [c.id, c]));
  const ids = new Set([...win, ...cur, ...base].map((r) => r.campaign_id!).filter(Boolean));
  for (const id of activeIds) ids.add(id);
  for (const id of ids) {
    const rows = (list: InsightRow[]) => list.filter((r) => r.campaign_id === id);
    const any = rows(cur)[0] ?? rows(win)[0] ?? rows(base)[0];
    const meta = info.get(id);
    const objective = meta?.objective ?? any?.objective;
    const allActions = [...rows(win), ...rows(cur), ...rows(base)].flatMap((r) => r.actions ?? []);
    const t = src.resultType?.(id) ?? resultTypeFor(objective, allActions);
    // Campanhas sem gasto no período nem na janela e que não estão ativas não entram.
    const w = metricsOf(rows(win), t.action);
    const c = metricsOf(rows(cur), t.action);
    if (!w.spend && !c.spend && !activeIds.has(id)) continue;
    byId.set(id, {
      id,
      name: meta?.name ?? any?.campaign_name ?? id,
      objective,
      status: meta?.effective_status,
      label: t.label,
      action: t.action,
      current: c,
      baseline: metricsOf(rows(base), t.action),
      window: w,
    });
  }
  const list = [...byId.values()].sort((a, b) => b.current.spend - a.current.spend || b.window.spend - a.window.spend);
  const ctx: AccountCtx = { accountId: acc.accountId, accountName: acc.name, costGoal: acc.costGoal, kind, periods };
  const findings = list.flatMap((c) => evaluateCampaign(c, ctx, list.filter((p) => p !== c)));

  // Público: usa o resultado da campanha que mais gastou na janela.
  const lead = [...list].sort((a, b) => b.window.spend - a.window.spend)[0];
  const action = lead?.action ?? "link_click";
  const label = lead?.label ?? "cliques no link";
  const audience = { idade: [] as Segment[], regiao: [] as Segment[], posicionamento: [] as Segment[] };
  const winSpend = list.reduce((s, c) => s + c.window.spend, 0);
  if (winSpend >= 30) {
    const dims = [
      ["idade", "age,gender"],
      ["regiao", "region"],
      ["posicionamento", "publisher_platform,platform_position"],
    ] as const;
    for (const [dim, breakdowns] of dims) {
      try {
        const rows = await src.insights({ level: "account", since: ws, until: we, breakdowns });
        audience[dim] = segmentsOf(dim, rows, action);
        findings.push(...evaluateAudience(dim, audience[dim], label, ctx));
      } catch (e) {
        if (e instanceof MetaError && e.auth) throw e;
      }
    }
  }
  return {
    accountId: acc.accountId,
    name: acc.name,
    client: acc.client,
    costGoal: acc.costGoal,
    campaigns: list,
    totals: { current: sum(list.map((c) => c.current)), baseline: sum(list.map((c) => c.baseline)), window: sum(list.map((c) => c.window)) },
    audience,
    audienceLabel: label,
    findings,
  };
}

// ---------- Relatório em Markdown ----------

const KIND_TITLE: Record<ReportKind, string> = {
  diario: "Relatório diário de campanhas",
  semanal: "Revisão semanal de campanhas e públicos",
  mensal: "Fechamento mensal de campanhas",
  manual: "Análise de campanhas",
};
const SEV: Record<Finding["severity"], string> = { alta: "Alta", media: "Média", baixa: "Baixa" };
const STATUS: Record<string, string> = {
  ACTIVE: "Ativa",
  PAUSED: "Pausada",
  CAMPAIGN_PAUSED: "Pausada",
  ADSET_PAUSED: "Conjuntos pausados",
  IN_PROCESS: "Em processamento",
  WITH_ISSUES: "Com problema",
  PENDING_REVIEW: "Em análise",
  DISAPPROVED: "Reprovada",
};
const cell = (s: string) => s.replace(/\|/g, "\\|");

export function buildMarkdown(kind: ReportKind, periods: Periods, accounts: AccountReport[], idle: string[], failed: { name: string; error: string }[], note?: string) {
  const L: string[] = [];
  const cur = range(...periods.current);
  L.push(`# ${KIND_TITLE[kind]} — ${cur}`, "");
  L.push(`Período: **${cur}**, comparado com ${range(...periods.baseline)}. Frequência e público: ${range(...periods.window)}.`, "");
  if (note) L.push(note, "");

  const total = sum(accounts.map((a) => a.totals.current));
  const totalBase = sum(accounts.map((a) => a.totals.baseline));
  L.push("## Resumo", "");
  if (!accounts.length) L.push("Nenhuma conta monitorada teve veiculação no período.", "");
  else {
    L.push(`Investido: **${money(total.spend)}** (${delta(total.spend, totalBase.spend)} contra o período anterior). Alcance somado: ${int(total.reach)} pessoas.`, "");
    L.push("| Conta | Investido | Resultados | Custo por resultado | vs anterior | Frequência (janela) | CTR | CPM |", "|---|---|---|---|---|---|---|---|");
    for (const a of accounts) {
      const c = a.totals.current;
      // Conversas e leads somados não dão um custo único que faça sentido.
      const mixed = new Set(a.campaigns.filter((x) => x.current.spend > 0).map((x) => x.label)).size > 1;
      L.push(
        `| ${cell(a.client ? `${a.name} (${a.client})` : a.name)} | ${money(c.spend)} | ${int(c.results)}${mixed ? " (tipos variados)" : ""} | ${mixed ? "ver campanhas" : money(c.cpr)} | ${mixed ? "–" : delta(c.cpr, a.totals.baseline.cpr)} | ${dec(a.totals.window.frequency)} | ${pct(c.ctr)} | ${money(c.cpm)} |`,
      );
    }
    L.push("");
  }

  const findings = accounts.flatMap((a) => a.findings);
  const order = { alta: 0, media: 1, baixa: 2 };
  findings.sort((x, y) => order[x.severity] - order[y.severity]);
  L.push("## Alertas e orientações", "");
  if (!findings.length) L.push("Nada fora do normal no período. Siga acompanhando.", "");
  for (const f of findings) {
    const where = f.campaignName ? `${f.accountName} · ${f.campaignName}` : f.accountName;
    L.push(`- **[${SEV[f.severity]}] ${where} — ${f.title}.** ${f.diagnosis} **O que fazer:** ${f.recommendation}`);
  }
  L.push("");

  for (const a of accounts) {
    L.push(`## ${a.name}${a.client ? ` (${a.client})` : ""}`, "");
    if (a.costGoal) L.push(`Meta de custo por resultado: ${money(a.costGoal)}.`, "");
    L.push("| Campanha | Situação | Resultado | Investido | Resultados | Custo | vs anterior | Alcance (janela) | Frequência | CTR | CPM |", "|---|---|---|---|---|---|---|---|---|---|---|");
    for (const c of a.campaigns) {
      const m = c.current;
      L.push(
        `| ${cell(c.name)} | ${STATUS[c.status ?? ""] ?? c.status ?? "–"} | ${c.label} | ${money(m.spend)} | ${int(m.results)} | ${money(m.cpr)} | ${delta(m.cpr, c.baseline.cpr)} | ${int(c.window.reach)} | ${dec(c.window.frequency)} | ${pct(m.ctr)} | ${money(m.cpm)} |`,
      );
    }
    L.push("");
    const dims = [
      ["idade", "Idade e gênero"],
      ["regiao", "Região"],
      ["posicionamento", "Posicionamento"],
    ] as const;
    for (const [dim, title] of dims) {
      const segs = a.audience[dim];
      if (!segs.length) continue;
      const tot = segs.reduce((s, x) => s + x.spend, 0);
      L.push(`**${title}** (${range(...periods.window)}, resultado: ${a.audienceLabel})`, "");
      L.push(`| ${title} | Investido | % da verba | Resultados | Custo por resultado | Custo por clique |`, "|---|---|---|---|---|---|");
      for (const s of segs.slice(0, 8))
        L.push(
          `| ${cell(s.name)} | ${money(s.spend)} | ${dec((s.spend / tot) * 100, 0)}% | ${int(s.results)} | ${money(s.results ? s.spend / s.results : null)} | ${money(s.linkClicks ? s.spend / s.linkClicks : null)} |`,
        );
      L.push("");
    }
  }

  if (idle.length) L.push("## Sem veiculação no período", "", ...idle.map((n) => `- ${n}`), "");
  if (failed.length) L.push("## Contas que não puderam ser lidas", "", ...failed.map((f) => `- ${f.name}: ${f.error}`), "");
  L.push(
    "---",
    "",
    "Relatório automático, feito com regras fixas a partir dos números da Meta (somente leitura; nada foi alterado nas campanhas). Conversa ou lead barato não garante matrícula ou venda: confira no atendimento.",
  );
  return L.join("\n");
}

// ---------- Conexão e contas ----------

export class AdsError extends Error {}

async function tokenFor(deps: Deps, workspaceId: string) {
  const s = await deps.db.query.adsSettings.findFirst({ where: eq(adsSettings.workspaceId, workspaceId) });
  if (!s?.tokenEnc) throw new AdsError("a Meta não está conectada: cole o token na aba Contas");
  return decryptSecret(s.tokenEnc, deps.env.TOKEN_ENCRYPTION_KEY);
}

/** Confere o token na Meta, guarda cifrado e traz as contas. */
export async function saveToken(deps: Deps, workspaceId: string, raw: string) {
  const token = raw.trim().replace(/^["']|["']$/g, "");
  const me = await whoAmI(token);
  const values = {
    tokenEnc: await encryptSecret(token, deps.env.TOKEN_ENCRYPTION_KEY),
    tokenHint: token.slice(-4),
    tokenOwner: me.name,
    lastError: null,
    updatedAt: deps.now?.() ?? Date.now(),
  };
  await deps.db
    .insert(adsSettings)
    .values({ workspaceId, ...values })
    .onConflictDoUpdate({ target: adsSettings.workspaceId, set: values });
  await ensureRoutines(deps.db, workspaceId);
  await refreshAccounts(deps, workspaceId);
  return me;
}

/** Atualiza a lista de contas. Contas novas e ativas já entram como monitoradas. */
export async function refreshAccounts(deps: Deps, workspaceId: string) {
  const token = await tokenFor(deps, workspaceId);
  const remote = await listAccounts(token);
  const local = await deps.db.select().from(adsAccounts).where(eq(adsAccounts.workspaceId, workspaceId));
  const byAcc = new Map(local.map((a) => [a.accountId, a]));
  const now = deps.now?.() ?? Date.now();
  for (const r of remote) {
    const id = String(r.account_id);
    const prev = byAcc.get(id);
    const fields = { name: r.name, currency: r.currency ?? null, timezone: r.timezone_name ?? null, accountStatus: r.account_status ?? null, updatedAt: now };
    if (prev) await deps.db.update(adsAccounts).set(fields).where(eq(adsAccounts.id, prev.id));
    else await deps.db.insert(adsAccounts).values({ id: newId(), workspaceId, accountId: id, monitored: r.account_status === 1, ...fields });
  }
  await deps.db.update(adsSettings).set({ lastSyncAt: now, lastError: null }).where(eq(adsSettings.workspaceId, workspaceId));
  return remote.length;
}

export async function ensureRoutines(db: Db, workspaceId: string) {
  const defaults = [
    { kind: "diario" as const, hour: 7, active: true },
    { kind: "semanal" as const, hour: 7, active: true },
    { kind: "mensal" as const, hour: 7, active: true },
  ];
  for (const r of defaults) await db.insert(adsRoutines).values({ id: newId(), workspaceId, ...r }).onConflictDoNothing();
}

// ---------- Geração do relatório ----------

async function workspaceTz(db: Db, workspaceId: string) {
  const w = await db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId), columns: { timezone: true } });
  return w?.timezone ?? "America/Sao_Paulo";
}

export async function startReport(deps: Deps, workspaceId: string, kind: ReportKind) {
  const tz = await workspaceTz(deps.db, workspaceId);
  const now = deps.now?.() ?? Date.now();
  const p = periodsFor(kind, localDate(now, tz));
  const id = newId();
  await deps.db.insert(adsReports).values({ id, workspaceId, kind, periodStart: p.current[0], periodEnd: p.current[1] });
  return id;
}

/** Lê a Meta, avalia, grava o relatório e as avaliações e avisa no Telegram e no navegador. */
export async function runReport(deps: Deps, reportId: string, opts: { notify?: boolean } = {}) {
  const { db } = deps;
  const report = await db.query.adsReports.findFirst({ where: eq(adsReports.id, reportId) });
  if (!report) return;
  const ws = report.workspaceId;
  const fail = async (error: string) => {
    await db.update(adsReports).set({ status: "failed", error, updatedAt: Date.now() }).where(eq(adsReports.id, reportId));
  };
  try {
    const tz = await workspaceTz(db, ws);
    const today = addDays(report.periodEnd, 1);
    const periods = periodsFor(report.kind, today);
    const token = await tokenFor(deps, ws);
    try {
      await refreshAccounts(deps, ws);
    } catch (e) {
      if (e instanceof MetaError && e.auth) throw e;
    }
    // Contas que só existem por arquivo importado não são lidas na API.
    const accounts = (await db.select().from(adsAccounts).where(and(eq(adsAccounts.workspaceId, ws), eq(adsAccounts.monitored, true)))).filter(
      (a) => !a.accountId.startsWith("arquivo:"),
    );
    const done: AccountReport[] = [];
    const idle: string[] = [];
    const failed: { name: string; error: string }[] = [];
    for (const acc of accounts) {
      try {
        const r = await collectAccount(metaSource(token, acc.accountId), acc, report.kind, periods);
        if (r) done.push(r);
        else idle.push(acc.client ? `${acc.name} (${acc.client})` : acc.name);
        if (acc.lastError) await db.update(adsAccounts).set({ lastError: null }).where(eq(adsAccounts.id, acc.id));
      } catch (e) {
        if (e instanceof MetaError && e.auth && accounts.length === 1) throw e;
        const msg = e instanceof Error ? e.message : String(e);
        failed.push({ name: acc.name, error: msg });
        await db.update(adsAccounts).set({ lastError: msg }).where(eq(adsAccounts.id, acc.id));
      }
    }
    if (!done.length && failed.length && failed.length === accounts.length) throw new MetaError(failed[0].error);
    const today2 = localDate(deps.now?.() ?? Date.now(), tz);
    const findings = done.flatMap((a) => a.findings);
    const saved = await saveFindings(db, ws, reportId, findings, today2);
    const summary = buildMarkdown(report.kind, periods, done, idle, failed);
    const data = {
      periods,
      accounts: done.map((a) => ({ accountId: a.accountId, name: a.name, client: a.client, totals: a.totals, campaigns: a.campaigns.length })),
      idle,
      failed,
    };
    await db
      .update(adsReports)
      .set({ status: "ready", summary, data, evaluations: saved, error: null, updatedAt: Date.now() })
      .where(eq(adsReports.id, reportId));
    if (opts.notify) await notify(deps, ws, reportId, report.kind, periods, done, findings);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await fail(msg);
    if (e instanceof MetaError && e.auth) await db.update(adsSettings).set({ lastError: msg }).where(eq(adsSettings.workspaceId, ws));
    if (!(e instanceof MetaError || e instanceof AdsError)) await recordError(db, "campanhas relatório", e);
  }
}

/** Grava as orientações. A mesma regra na mesma campanha, ainda aberta, atualiza a linha em vez de repetir. */
export async function saveFindings(db: Db, workspaceId: string, reportId: string, findings: Finding[], today: string) {
  if (!findings.length) return 0;
  const keys = findings.map((f) => f.key);
  const existing = await db
    .select()
    .from(adsEvaluations)
    .where(and(eq(adsEvaluations.workspaceId, workspaceId), inArray(adsEvaluations.ruleKey, keys)))
    .orderBy(desc(adsEvaluations.lastSeen));
  let n = 0;
  for (const f of findings) {
    const prev = existing.find((e) => e.ruleKey === f.key);
    const fields = {
      reportId,
      accountName: f.accountName,
      campaignName: f.campaignName ?? null,
      severity: f.severity,
      title: f.title,
      diagnosis: f.diagnosis,
      recommendation: f.recommendation,
      metrics: f.metrics,
      lastSeen: today,
      updatedAt: Date.now(),
    };
    if (prev && (prev.status === "pendente" || prev.status === "em_teste")) {
      await db.update(adsEvaluations).set({ ...fields, occurrences: prev.occurrences + (prev.lastSeen === today ? 0 : 1) }).where(eq(adsEvaluations.id, prev.id));
      n++;
      continue;
    }
    // Descartada há menos de 14 dias: não volta a incomodar.
    if (prev && prev.status === "descartada" && prev.lastSeen >= addDays(today, -14)) continue;
    // Aplicada há menos de 3 dias: espera o efeito da mudança.
    if (prev && prev.status === "aplicada" && prev.lastSeen >= addDays(today, -3)) continue;
    await db.insert(adsEvaluations).values({
      id: newId(),
      workspaceId,
      accountId: f.accountId,
      campaignId: f.campaignId ?? null,
      category: f.category,
      ruleKey: f.key,
      source: "auto",
      firstSeen: today,
      ...fields,
    });
    n++;
  }
  return n;
}

async function notify(deps: Deps, workspaceId: string, reportId: string, kind: ReportKind, periods: Periods, accounts: AccountReport[], findings: Finding[]) {
  const total = sum(accounts.map((a) => a.totals.current));
  const high = findings.filter((f) => f.severity === "alta");
  const link = `${deps.env.APP_URL.replace(/\/$/, "")}/campanhas?relatorio=${reportId}`;
  const head = `${KIND_TITLE[kind]} (${range(...periods.current)})`;
  const body = accounts.length
    ? `${money(total.spend)} investidos, ${int(total.results)} resultados. ${high.length ? `${high.length} alerta(s) de prioridade alta.` : "Sem alertas de prioridade alta."} ${findings.length} orientação(ões) no total.`
    : "Nenhuma conta monitorada teve veiculação no período.";
  const lines = high.slice(0, 5).map((f) => `• ${f.campaignName ?? f.accountName}: ${f.title}`);
  if (deps.env.TELEGRAM_BOT_TOKEN) {
    const links = await deps.db.select().from(telegramLinks).where(and(eq(telegramLinks.workspaceId, workspaceId), eq(telegramLinks.dailySummary, true)));
    const tg = new TelegramClient(deps.env.TELEGRAM_BOT_TOKEN);
    for (const l of links) {
      try {
        await tg.sendMessage(l.chatId, [head, body, ...lines, link].join("\n"));
      } catch (e) {
        await recordError(deps.db, "campanhas telegram", e);
      }
    }
  }
  if (deps.env.TOKEN_ENCRYPTION_KEY) {
    const members = await deps.db
      .select({ userId: memberships.userId })
      .from(memberships)
      .where(and(eq(memberships.workspaceId, workspaceId), inArray(memberships.role, ["owner", "admin"])));
    for (const m of members) {
      try {
        await pushToUser(deps, workspaceId, m.userId, { title: head, body, url: `/campanhas?relatorio=${reportId}`, tag: `campanhas-${kind}` });
      } catch (e) {
        await recordError(deps.db, "campanhas push", e);
      }
    }
  }
}

// ---------- Rotinas (agenda de análise) ----------

/** Chave do período da rotina: o dia, a segunda-feira da semana ou o dia 1 do mês. */
export function routineKey(kind: "diario" | "semanal" | "mensal", today: string) {
  return kind === "diario" ? today : kind === "semanal" ? mondayOf(today) : `${today.slice(0, 7)}-01`;
}

/** Roda a cada hora: dispara as rotinas que chegaram no horário e ainda não rodaram no período. */
export async function runDueRoutines(deps: Deps) {
  const now = deps.now?.() ?? Date.now();
  const rows = await deps.db
    .select({ r: adsRoutines, tz: workspaces.timezone })
    .from(adsRoutines)
    .innerJoin(adsSettings, eq(adsSettings.workspaceId, adsRoutines.workspaceId))
    .innerJoin(workspaces, eq(workspaces.id, adsRoutines.workspaceId))
    .where(and(eq(adsRoutines.active, true), isNotNull(adsSettings.tokenEnc)));
  let ran = 0;
  for (const { r, tz } of rows) {
    const today = localDate(now, tz);
    const key = routineKey(r.kind, today);
    if (r.lastRunDate === key) continue;
    if (today === key && localHour(now, tz) < r.hour) continue;
    await deps.db.update(adsRoutines).set({ lastRunDate: key, updatedAt: now }).where(eq(adsRoutines.id, r.id));
    const id = await startReport(deps, r.workspaceId, r.kind);
    await deps.db.update(adsRoutines).set({ lastReportId: id }).where(eq(adsRoutines.id, r.id));
    await runReport(deps, id, { notify: true });
    ran++;
  }
  return ran;
}

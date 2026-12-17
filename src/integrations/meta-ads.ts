// Cliente mínimo da API de Marketing da Meta, só leitura (permissão ads_read).
// A API é gratuita: basta um token de usuário do sistema do Business Manager.

export const META_VERSION = "v26.0";

/** Trocado nos testes. */
export const metaFetch: { impl: typeof fetch } = { impl: (input, init) => fetch(input, init) };

export class MetaError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    /** Token vencido, revogado ou sem permissão: não adianta tentar de novo. */
    readonly auth = false,
  ) {
    super(message);
  }
}

type Params = Record<string, string | number | undefined>;

function explain(err: { message?: string; code?: number; error_subcode?: number; error_user_msg?: string }) {
  const code = err.code;
  if (code === 190) return new MetaError("o token da Meta venceu ou foi revogado; gere um novo e cole de novo na tela Campanhas", code, true);
  if (code === 10 || code === 200 || (code && code >= 200 && code < 300))
    return new MetaError(`o token não tem permissão para ler esta conta (precisa de ads_read): ${err.message ?? ""}`.trim(), code, true);
  if (code === 4 || code === 17 || code === 613 || code === 80004)
    return new MetaError("a Meta limitou as consultas por agora; a próxima rotina tenta de novo", code);
  return new MetaError(err.error_user_msg || err.message || "erro da API da Meta", code);
}

async function getJson(url: string): Promise<any> {
  let res: Response;
  try {
    res = await metaFetch.impl(url, { headers: { accept: "application/json" } });
  } catch (e) {
    throw new MetaError(`não foi possível falar com a Meta: ${String(e)}`);
  }
  const body = (await res.json().catch(() => null)) as any;
  if (!res.ok || body?.error) throw explain(body?.error ?? { message: `HTTP ${res.status}` });
  return body;
}

function url(path: string, token: string, params: Params = {}) {
  const u = new URL(`https://graph.facebook.com/${META_VERSION}/${path.replace(/^\//, "")}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, String(v));
  u.searchParams.set("access_token", token);
  return u.toString();
}

/** Lê todas as páginas (até `maxPages`) de uma lista da Graph API. */
async function list<T>(path: string, token: string, params: Params, maxPages = 10): Promise<T[]> {
  const out: T[] = [];
  let next: string | undefined = url(path, token, params);
  for (let page = 0; next && page < maxPages; page++) {
    const body = await getJson(next);
    out.push(...((body.data ?? []) as T[]));
    next = body.paging?.next;
  }
  return out;
}

export async function whoAmI(token: string) {
  const me = await getJson(url("me", token, { fields: "id,name" }));
  return { id: String(me.id), name: String(me.name ?? "") };
}

export interface MetaAccount {
  account_id: string;
  name: string;
  currency?: string;
  timezone_name?: string;
  account_status?: number;
}

export function listAccounts(token: string) {
  return list<MetaAccount>("me/adaccounts", token, { fields: "account_id,name,currency,timezone_name,account_status", limit: 200 });
}

export interface MetaCampaign {
  id: string;
  name: string;
  objective?: string;
  effective_status?: string;
  daily_budget?: string;
  lifetime_budget?: string;
}

export function listCampaigns(token: string, accountId: string) {
  return list<MetaCampaign>(`act_${accountId}/campaigns`, token, {
    fields: "id,name,objective,effective_status,daily_budget,lifetime_budget",
    effective_status: JSON.stringify(["ACTIVE", "PAUSED", "CAMPAIGN_PAUSED", "ADSET_PAUSED", "IN_PROCESS", "WITH_ISSUES", "PENDING_REVIEW", "DISAPPROVED"]),
    limit: 200,
  }, 5);
}

export interface InsightRow {
  campaign_id?: string;
  campaign_name?: string;
  objective?: string;
  spend?: string;
  impressions?: string;
  reach?: string;
  frequency?: string;
  clicks?: string;
  inline_link_clicks?: string;
  actions?: { action_type: string; value: string }[];
  age?: string;
  gender?: string;
  region?: string;
  publisher_platform?: string;
  platform_position?: string;
  date_start?: string;
}

const FIELDS = "campaign_id,campaign_name,objective,spend,impressions,reach,frequency,clicks,inline_link_clicks,actions";

/** Insights de um período (datas locais da conta, AAAA-MM-DD, inclusivas). */
export function insights(
  token: string,
  accountId: string,
  opts: { since: string; until: string; level: "campaign" | "account"; breakdowns?: string },
) {
  return list<InsightRow>(`act_${accountId}/insights`, token, {
    level: opts.level,
    fields: opts.level === "campaign" ? FIELDS : FIELDS.replace("campaign_id,campaign_name,objective,", ""),
    time_range: JSON.stringify({ since: opts.since, until: opts.until }),
    breakdowns: opts.breakdowns,
    limit: 500,
  });
}

// ---------- Resultado de cada campanha ----------

/** Ações que contam como "resultado", em ordem de preferência, com o nome que aparece no relatório. */
const RESULT_ACTIONS: [string, string][] = [
  ["onsite_conversion.messaging_conversation_started_7d", "conversas"],
  ["lead", "leads"],
  ["onsite_conversion.lead_grouped", "leads"],
  ["offsite_conversion.fb_pixel_lead", "leads"],
  ["offsite_conversion.fb_pixel_complete_registration", "cadastros"],
  ["complete_registration", "cadastros"],
  ["offsite_conversion.fb_pixel_purchase", "compras"],
  ["purchase", "compras"],
];

/** Nome do resultado para uma ação da Meta, ou null se não for conhecida. */
export function labelForAction(action: string): string | null {
  if (action === "reach") return "pessoas alcançadas";
  if (action === "link_click") return "cliques no link";
  if (action === "post_engagement") return "engajamentos";
  if (action === "video_view") return "visualizações de vídeo";
  return RESULT_ACTIONS.find(([t]) => t === action)?.[1] ?? null;
}

/** Escolhe o tipo de resultado pelo objetivo da campanha; o que não for de conversão cai em cliques, engajamento ou alcance. */
export function resultTypeFor(objective: string | undefined, actions: InsightRow["actions"]): { action: string; label: string } {
  const has = (t: string) => Number(actions?.find((a) => a.action_type === t)?.value ?? 0) > 0;
  const obj = (objective ?? "").toUpperCase();
  if (/AWARENESS|REACH|BRAND/.test(obj)) return { action: "reach", label: "pessoas alcançadas" };
  if (/TRAFFIC|LINK_CLICKS/.test(obj)) return { action: "link_click", label: "cliques no link" };
  for (const [t, label] of RESULT_ACTIONS) if (has(t)) return { action: t, label };
  if (/ENGAGEMENT|POST_ENGAGEMENT|VIDEO/.test(obj)) {
    if (has("post_engagement")) return { action: "post_engagement", label: "engajamentos" };
    if (has("video_view")) return { action: "video_view", label: "visualizações de vídeo" };
  }
  if (/LEAD|MESSAGES|SALES|CONVERSIONS/.test(obj)) return { action: RESULT_ACTIONS[0][0], label: "resultados" };
  return { action: "link_click", label: "cliques no link" };
}

export function countResult(row: InsightRow, action: string) {
  if (action === "reach") return Number(row.reach ?? 0);
  if (action === "link_click") return Number(row.inline_link_clicks ?? row.actions?.find((a) => a.action_type === "link_click")?.value ?? 0);
  return Number(row.actions?.find((a) => a.action_type === action)?.value ?? 0);
}

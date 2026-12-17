// Leitura do relatório exportado do Gerenciador de Anúncios da Meta (CSV ou Excel), sem dependências.
// Roda no navegador: a tela lê o arquivo e manda ao servidor só as linhas já normalizadas.

import { readZipEntry } from "./docx";

export interface AdsFileRow {
  account: string;
  accountId?: string | null;
  campaign: string;
  campaignId?: string | null;
  /** AAAA-MM-DD do dia (relatório dividido por dia). */
  date: string;
  spend: number;
  impressions: number;
  reach: number;
  linkClicks: number;
  results: number;
  /** Ação do indicador de resultado, ex.: onsite_conversion.messaging_conversation_started_7d. */
  resultAction?: string | null;
  resultLabel?: string | null;
  delivery?: string | null;
  objective?: string | null;
  age?: string | null;
  gender?: string | null;
  region?: string | null;
  platform?: string | null;
  placement?: string | null;
}

export class AdsFileError extends Error {}

const norm = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\([^)]*\)/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** Nomes de coluna em português e inglês, já normalizados. */
const COLUMNS: Record<keyof AdsFileRow | "starts" | "ends" | "clicks", string[]> = {
  account: ["nome da conta", "account name"],
  accountId: ["identificacao da conta", "id da conta", "account id"],
  campaign: ["nome da campanha", "campaign name", "campanha", "campaign"],
  campaignId: ["identificacao da campanha", "id da campanha", "campaign id"],
  date: ["dia", "day", "data", "date"],
  starts: ["inicio dos relatorios", "reporting starts"],
  ends: ["termino dos relatorios", "fim dos relatorios", "reporting ends"],
  spend: ["valor usado", "valor gasto", "amount spent", "investimento"],
  impressions: ["impressoes", "impressions"],
  reach: ["alcance", "reach"],
  linkClicks: ["cliques no link", "link clicks"],
  clicks: ["cliques", "cliques todos", "clicks all", "clicks"],
  results: ["resultados", "results"],
  resultAction: ["indicador de resultado", "indicador de resultados", "result indicator"],
  resultLabel: ["tipo de resultado", "result type"],
  delivery: ["veiculacao da campanha", "veiculacao", "campaign delivery", "delivery"],
  objective: ["objetivo", "objective"],
  age: ["idade", "age"],
  gender: ["genero", "gender", "sexo"],
  region: ["regiao", "region", "estado"],
  platform: ["plataforma", "platform"],
  placement: ["posicionamento", "placement"],
};

// ---------- CSV ----------

export function parseCsv(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, "");
  const nl = src.indexOf("\n");
  const first = nl < 0 ? src : src.slice(0, nl);
  const count = (ch: string) => first.split(ch).length;
  const sep = [";", "\t", ","].sort((a, b) => count(b) - count(a))[0];
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') (cell += '"'), i++;
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) row.push(cell), (cell = "");
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) row.push(cell), rows.push(row);
  return rows.filter((r) => r.some((c) => c.trim()));
}

// ---------- Excel (.xlsx) ----------

const decodeXml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
    e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()],
  );

function colIndex(ref: string) {
  let n = 0;
  for (const ch of ref.replace(/\d+/g, "")) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export async function parseXlsx(bytes: Uint8Array): Promise<string[][]> {
  const dec = new TextDecoder();
  let sheet: Uint8Array | null;
  try {
    sheet = await readZipEntry(bytes, "xl/worksheets/sheet1.xml");
  } catch {
    throw new AdsFileError("o arquivo não é um Excel (.xlsx) válido");
  }
  if (!sheet) throw new AdsFileError("não achei a primeira planilha do arquivo Excel");
  const sharedRaw = await readZipEntry(bytes, "xl/sharedStrings.xml");
  const shared = sharedRaw
    ? [...dec.decode(sharedRaw).matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => decodeXml([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join("")))
    : [];
  const rows: string[][] = [];
  for (const r of dec.decode(sheet).matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row: string[] = [];
    for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1];
      const ref = /\br="([A-Z]+)\d+"/.exec(attrs)?.[1];
      const type = /\bt="(\w+)"/.exec(attrs)?.[1];
      const inner = c[2] ?? "";
      let value = "";
      if (type === "s") value = shared[Number(/<v>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? -1)] ?? "";
      else if (type === "inlineStr") value = decodeXml([...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join(""));
      else value = decodeXml(/<v>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? "");
      row[ref ? colIndex(ref) : row.length] = value;
    }
    rows.push(Array.from(row, (v) => v ?? ""));
  }
  return rows.filter((r) => r.some((c) => c.trim()));
}

// ---------- Valores ----------

/** Número em formato brasileiro ou americano ("1.234,56", "1,234.56", "131.77", "R$ 4,12"). */
export function parseNumber(raw: string, integer = false): number {
  let s = raw.replace(/[^\d,.-]/g, "");
  if (!s || s === "-") return 0;
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma >= 0 && lastDot >= 0) {
    s = lastComma > lastDot ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  } else if (lastComma >= 0) {
    // "1,234" (milhar) só quando são três dígitos depois e o número é inteiro.
    s = integer && /,\d{3}$/.test(s) ? s.replace(/,/g, "") : s.replace(/\./g, "").replace(/,(?=[^,]*$)/, ".").replace(/,/g, "");
  } else if (lastDot >= 0 && (integer || /\.\d{3}\./.test(s))) {
    s = /\.\d{3}$/.test(s) ? s.replace(/\./g, "") : s;
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

/** Data em AAAA-MM-DD a partir de "2026-12-16", "16/12/2026" ou número de série do Excel. */
export function parseDate(raw: string): string | null {
  const s = raw.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  if (/^\d{5}(\.\d+)?$/.test(s)) return new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(s)) * 86_400_000).toISOString().slice(0, 10);
  return null;
}

const GENDER: Record<string, string> = { female: "female", feminino: "female", mulheres: "female", mulher: "female", male: "male", masculino: "male", homens: "male", homem: "male" };

/** Converte a tabela (primeira linha = cabeçalho) nas linhas que o avaliador entende. */
export function rowsFromTable(table: string[][]): { rows: AdsFileRow[]; columns: string[]; skipped: number } {
  const headerAt = table.findIndex((r) => r.some((c) => COLUMNS.campaign.includes(norm(c))));
  if (headerAt < 0) throw new AdsFileError('não achei a coluna "Nome da campanha": exporte o relatório no nível de campanha');
  const header = table[headerAt].map(norm);
  const find = (k: keyof typeof COLUMNS) => {
    const names = COLUMNS[k];
    let i = header.findIndex((h) => names.includes(h));
    if (i < 0 && (k === "spend" || k === "linkClicks")) i = header.findIndex((h) => names.some((n) => h.startsWith(n)));
    return i;
  };
  const idx = Object.fromEntries(Object.keys(COLUMNS).map((k) => [k, find(k as keyof typeof COLUMNS)])) as Record<keyof typeof COLUMNS, number>;
  if (idx.spend < 0) throw new AdsFileError('não achei a coluna "Valor usado (BRL)"');
  if (idx.impressions < 0) throw new AdsFileError('não achei a coluna "Impressões"');
  if (idx.date < 0 && idx.starts < 0) throw new AdsFileError('não achei a coluna "Dia": no relatório, use Detalhamento → Tempo → Dia');
  const get = (r: string[], k: keyof typeof COLUMNS) => (idx[k] >= 0 ? (r[idx[k]] ?? "").trim() : "");
  const rows: AdsFileRow[] = [];
  let skipped = 0;
  for (const r of table.slice(headerAt + 1)) {
    const campaign = get(r, "campaign");
    const starts = parseDate(get(r, "starts"));
    const ends = parseDate(get(r, "ends"));
    const date = parseDate(get(r, "date")) ?? (starts && starts === ends ? starts : null);
    // Linha de total, ou sem dia (relatório sem divisão por dia): não dá para comparar períodos.
    if (!campaign || !date) {
      skipped++;
      continue;
    }
    const indicator = get(r, "resultAction").replace(/^actions:/, "") || null;
    const gender = get(r, "gender");
    rows.push({
      account: get(r, "account") || "Conta importada",
      accountId: get(r, "accountId") || null,
      campaign,
      campaignId: get(r, "campaignId") || null,
      date,
      spend: parseNumber(get(r, "spend")),
      impressions: parseNumber(get(r, "impressions"), true),
      reach: parseNumber(get(r, "reach"), true),
      linkClicks: parseNumber(get(r, "linkClicks") || get(r, "clicks"), true),
      results: parseNumber(get(r, "results"), true),
      resultAction: indicator,
      resultLabel: get(r, "resultLabel") || null,
      delivery: get(r, "delivery") || null,
      objective: get(r, "objective") || null,
      age: get(r, "age") || null,
      gender: gender ? (GENDER[norm(gender)] ?? gender) : null,
      region: get(r, "region") || null,
      platform: get(r, "platform") || null,
      placement: get(r, "placement") || null,
    });
  }
  return { rows, columns: table[headerAt], skipped };
}

export async function readAdsFile(name: string, bytes: Uint8Array) {
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (/\.xls$/i.test(name) && !isZip) throw new AdsFileError("arquivo .xls antigo: exporte como .xlsx ou .csv");
  const table = isZip ? await parseXlsx(bytes) : parseCsv(new TextDecoder().decode(bytes));
  return rowsFromTable(table);
}

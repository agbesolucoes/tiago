// Avaliador de SEO: o servidor coleta dados reais do site (HTML, cabeçalhos, robots, sitemap, links,
// PageSpeed Insights) e o Claude, com pesquisa na web, escreve a auditoria seguindo o prompt do Tiago.

import Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { seoAudits, type SeoScore } from "../db/schema";
import type { Env } from "../env";
import { anthropicKey, describeKey } from "../lib/anthropic-key";
import { recordError } from "../lib/log";
import { buildAutoReport } from "./seo-auto";
import { RUNTIME_RULES, SEO_PROMPT } from "./seo-prompt";

/** Modelo barato por padrão: o relatório com IA custa centavos. SEO_MODEL troca (ex.: claude-opus-5-5). */
export const DEFAULT_SEO_MODEL = "claude-haiku-5-5";
/** Uma auditoria parada há mais que isso (servidor reiniciado no meio) aparece como falha. */
export const AUDIT_TIMEOUT = 45 * 60_000;

const UA = "Mozilla/5.0 (compatible; CentralSEOAudit/1.0; +https://tdeottis.com.br)";
const MAX_HTML = 2_000_000;
const EXTRA_PAGES = 7;
const MAX_LINK_CHECKS = 60;

export function seoEnabled(env: Env) {
  return !!anthropicKey(env);
}

/** Trocado nos testes: todo acesso à internet da coleta passa por aqui. */
export const seoFetch: { impl: typeof fetch } = { impl: (input, init) => fetch(input, init) };

export class SeoError extends Error {}

// ---------- URL ----------

const PRIVATE_HOST =
  /^(localhost|.*\.localhost|.*\.local|.*\.internal|0\.0\.0\.0|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|\[.*\])$/i;

/** Aceita "exemplo.com.br" ou a URL completa; recusa endereços internos. */
export function normalizeUrl(input: string): string {
  let raw = input.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new SeoError("endereço inválido; cole o link do site, como https://exemplo.com.br");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new SeoError("use um endereço http ou https");
  if (!u.hostname.includes(".") || PRIVATE_HOST.test(u.hostname)) throw new SeoError("esse endereço não é um site público");
  u.hash = "";
  return u.toString();
}

function safeTarget(url: string) {
  try {
    const u = new URL(url);
    return (u.protocol === "https:" || u.protocol === "http:") && !PRIVATE_HOST.test(u.hostname);
  } catch {
    return false;
  }
}

// ---------- Acesso às páginas ----------

interface Hop {
  url: string;
  status: number;
  location?: string;
}

interface Fetched {
  requestedUrl: string;
  finalUrl: string;
  status: number;
  redirects: Hop[];
  /** Tempo até a resposta final chegar (cabeçalhos), em ms. */
  responseMs: number;
  headers: Record<string, string>;
  html: string;
  bytes: number;
  error?: string;
}

const KEPT_HEADERS = [
  "content-type",
  "content-encoding",
  "cache-control",
  "expires",
  "etag",
  "last-modified",
  "server",
  "x-powered-by",
  "strict-transport-security",
  "content-security-policy",
  "x-frame-options",
  "x-content-type-options",
  "referrer-policy",
  "x-robots-tag",
  "link",
  "vary",
  "cf-cache-status",
  "x-cache",
  "age",
  "alt-svc",
];

async function timed(url: string, init: RequestInit, ms: number) {
  if (!safeTarget(url)) throw new Error("endereço bloqueado");
  return seoFetch.impl(url, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(ms),
    headers: { "user-agent": UA, "accept-language": "pt-BR,pt;q=0.9,en;q=0.5", ...(init.headers ?? {}) },
  });
}

async function readLimited(res: Response, limit: number) {
  if (!res.body) return { text: "", bytes: 0 };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (bytes < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    bytes += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  const all = new Uint8Array(Math.min(bytes, limit));
  let off = 0;
  for (const c of chunks) {
    const part = c.subarray(0, Math.min(c.byteLength, all.length - off));
    all.set(part, off);
    off += part.byteLength;
    if (off >= all.length) break;
  }
  return { text: new TextDecoder().decode(all), bytes };
}

/** GET seguindo redirecionamentos um a um, para registrar a cadeia. */
async function fetchPage(url: string, timeoutMs = 20_000, limit = MAX_HTML): Promise<Fetched> {
  const redirects: Hop[] = [];
  let current = url;
  const start = Date.now();
  try {
    for (let i = 0; i < 8; i++) {
      const res = await timed(current, { method: "GET", headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8" } }, timeoutMs);
      const location = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && location) {
        const next = new URL(location, current).toString();
        redirects.push({ url: current, status: res.status, location: next });
        await res.body?.cancel().catch(() => {});
        current = next;
        continue;
      }
      const responseMs = Date.now() - start;
      const headers: Record<string, string> = {};
      for (const h of KEPT_HEADERS) {
        const v = res.headers.get(h);
        if (v) headers[h] = v.slice(0, 500);
      }
      const { text, bytes } = await readLimited(res, limit);
      return { requestedUrl: url, finalUrl: current, status: res.status, redirects, responseMs, headers, html: text, bytes };
    }
    return { requestedUrl: url, finalUrl: current, status: 0, redirects, responseMs: Date.now() - start, headers: {}, html: "", bytes: 0, error: "redirecionamentos demais (loop)" };
  } catch (e) {
    return { requestedUrl: url, finalUrl: current, status: 0, redirects, responseMs: Date.now() - start, headers: {}, html: "", bytes: 0, error: describeFetchError(e) };
  }
}

function describeFetchError(e: unknown) {
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return "tempo esgotado";
  const msg = e instanceof Error ? `${e.message}${e.cause instanceof Error ? ` (${e.cause.message})` : ""}` : String(e);
  return msg.slice(0, 200);
}

/** Status de um link: HEAD, e GET quando o servidor não aceita HEAD. */
async function linkStatus(url: string): Promise<{ status: number; location?: string; error?: string }> {
  try {
    let res = await timed(url, { method: "HEAD" }, 10_000);
    if (res.status >= 400) {
      // Muitos servidores tratam HEAD mal: confirma o erro com GET.
      res = await timed(url, { method: "GET" }, 10_000);
      await res.body?.cancel().catch(() => {});
    }
    const location = res.headers.get("location");
    return { status: res.status, ...(location && { location: new URL(location, url).toString() }) };
  } catch (e) {
    return { status: 0, error: describeFetchError(e) };
  }
}

async function pool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

// ---------- Leitura do HTML ----------

const decode = (s: string) =>
  s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));

const stripTags = (s: string) => decode(s.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  const body = tag.replace(/^<\s*[a-zA-Z0-9-]+/, "").replace(/\/?>$/, "");
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) out[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? m[4] ?? "");
  return out;
}

const tags = (html: string, name: string) => html.match(new RegExp(`<${name}\\b[^>]*>`, "gi")) ?? [];
const cut = (s: string | undefined | null, n: number) => (s ? (s.length > n ? `${s.slice(0, n)}…` : s) : s ?? null);

const TRACKERS: [string, RegExp][] = [
  ["Google Analytics 4 (gtag G-)", /gtag\/js\?id=G-|['"]G-[A-Z0-9]{6,}['"]/],
  ["Google Tag Manager", /googletagmanager\.com\/gtm\.js|GTM-[A-Z0-9]{4,}/],
  ["Universal Analytics (UA-, descontinuado)", /['"]UA-\d+-\d+['"]/],
  ["Google Ads (AW-)", /['"]AW-\d+['"]/],
  ["Meta Pixel", /connect\.facebook\.net\/[^"']*fbevents\.js|fbq\(['"]init/],
  ["Microsoft Clarity", /clarity\.ms\/tag/],
  ["Hotjar", /static\.hotjar\.com|hjid/],
  ["TikTok Pixel", /analytics\.tiktok\.com/],
  ["LinkedIn Insight", /snap\.licdn\.com/],
  ["RD Station", /d335luupugsy2\.cloudfront\.net|rdstation/i],
  ["Google Search Console (meta de verificação)", /name=["']google-site-verification["']/],
];

const SKIP_EXT = /\.(pdf|jpe?g|png|gif|webp|avif|svg|ico|mp4|mp3|zip|rar|docx?|xlsx?|pptx?|css|js|xml|json|txt)(\?|$)/i;

export interface PageFacts {
  url: string;
  status: number;
  responseMs: number;
  bytes: number;
  redirects: Hop[];
  headers?: Record<string, string>;
  error?: string;
  lang: string | null;
  title: string | null;
  titleLength: number;
  metaDescription: string | null;
  metaDescriptionLength: number;
  metaRobots: string | null;
  canonical: string | null;
  viewport: string | null;
  charset: string | null;
  hreflang: string[];
  openGraph: Record<string, string>;
  twitterCard: string | null;
  h1: string[];
  h2: string[];
  h3: string[];
  wordCount: number;
  textSample: string;
  images: { total: number; withoutAlt: number; emptyAlt: number; lazy: number; withoutSize: number; formats: Record<string, number>; examplesWithoutAlt: string[] };
  links: { internal: number; external: number; nofollow: number; whatsapp: string[]; tel: string[]; mailto: string[]; externalHosts: string[] };
  scripts: { total: number; external: number; async: number; defer: number; thirdPartyHosts: string[]; inlineBytes: number };
  stylesheets: number;
  forms: { count: number; fields: string[] };
  structuredData: { jsonLdTypes: string[]; jsonLdErrors: number; microdata: boolean; sample: string | null };
  trackers: string[];
  favicon: boolean;
  generator: string | null;
  /** Links internos encontrados, para rastrear outras páginas e checar quebrados. */
  internalUrls: string[];
}

export function analyzeHtml(page: Fetched): PageFacts {
  const html = page.html;
  const base = page.finalUrl;
  const host = new URL(base).hostname.replace(/^www\./, "");
  const head = html.match(/<head\b[\s\S]*?<\/head>/i)?.[0] ?? html.slice(0, 50_000);
  const metas = tags(head, "meta").map(attrs);
  const meta = (key: string) => metas.find((m) => (m.name ?? m.property ?? "").toLowerCase() === key)?.content ?? null;
  const linkTags = tags(html, "link").map(attrs);
  const title = (() => {
    const m = head.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    return m ? decode(m[1]).replace(/\s+/g, " ").trim() : null;
  })();
  const headings = (n: number) =>
    (html.match(new RegExp(`<h${n}\\b[^>]*>[\\s\\S]*?<\\/h${n}>`, "gi")) ?? []).map((h) => cut(stripTags(h), 160) ?? "").filter(Boolean).slice(0, 30);
  const body = html.match(/<body\b[\s\S]*<\/body>/i)?.[0] ?? html;
  const text = stripTags(body.replace(/<(nav|footer|header|noscript|svg)\b[\s\S]*?<\/\1>/gi, " "));
  const words = text ? text.split(/\s+/).length : 0;

  const imgs = tags(html, "img").map(attrs);
  const formats: Record<string, number> = {};
  for (const i of imgs) {
    const src = i.src || i["data-src"] || i.srcset?.split(/\s/)[0] || "";
    const ext = src.match(/\.(jpe?g|png|gif|webp|avif|svg)(\?|$)/i)?.[1]?.toLowerCase().replace("jpeg", "jpg") ?? (src.startsWith("data:") ? "inline" : "outro");
    formats[ext] = (formats[ext] ?? 0) + 1;
  }
  for (const s of tags(html, "source").map(attrs)) {
    const t = s.type?.replace("image/", "");
    if (t === "webp" || t === "avif") formats[`${t} (<picture>)`] = (formats[`${t} (<picture>)`] ?? 0) + 1;
  }

  const anchors = tags(html, "a").map(attrs);
  const internal = new Set<string>();
  const externalHosts = new Set<string>();
  let internalCount = 0;
  let externalCount = 0;
  let nofollow = 0;
  const whatsapp = new Set<string>();
  const tel = new Set<string>();
  const mailto = new Set<string>();
  for (const a of anchors) {
    const href = a.href?.trim();
    if (!href || href.startsWith("#") || href.startsWith("javascript:")) continue;
    if (/wa\.me|whatsapp\.com|api\.whatsapp/i.test(href)) whatsapp.add(cut(href, 120)!);
    if (href.startsWith("tel:")) tel.add(href.slice(4, 40));
    if (href.startsWith("mailto:")) mailto.add(href.slice(7, 80).split("?")[0]);
    if (/nofollow/i.test(a.rel ?? "")) nofollow++;
    let u: URL;
    try {
      u = new URL(href, base);
    } catch {
      continue;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    if (u.hostname.replace(/^www\./, "") === host) {
      internalCount++;
      u.hash = "";
      internal.add(u.toString());
    } else {
      externalCount++;
      externalHosts.add(u.hostname);
    }
  }

  const scriptTags = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) ?? [];
  const thirdParty = new Set<string>();
  let ext = 0;
  let asyncN = 0;
  let deferN = 0;
  let inline = 0;
  const jsonLd: string[] = [];
  for (const s of scriptTags) {
    const open = s.match(/^<script\b[^>]*>/i)![0];
    const a = attrs(open);
    if ((a.type ?? "").toLowerCase() === "application/ld+json") {
      jsonLd.push(s.replace(/^<script\b[^>]*>/i, "").replace(/<\/script>$/i, "").trim());
      continue;
    }
    if (a.src) {
      ext++;
      if ("async" in a) asyncN++;
      if ("defer" in a) deferN++;
      try {
        const h = new URL(a.src, base).hostname;
        if (h.replace(/^www\./, "") !== host) thirdParty.add(h);
      } catch {
        // src inválido
      }
    } else inline += s.length;
  }
  const ldTypes = new Set<string>();
  let ldErrors = 0;
  const collectTypes = (v: unknown) => {
    if (Array.isArray(v)) return v.forEach(collectTypes);
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      if (o["@type"]) [o["@type"]].flat().forEach((t) => ldTypes.add(String(t)));
      if (o["@graph"]) collectTypes(o["@graph"]);
    }
  };
  for (const raw of jsonLd) {
    try {
      collectTypes(JSON.parse(raw));
    } catch {
      ldErrors++;
    }
  }

  const forms = html.match(/<form\b[\s\S]*?<\/form>/gi) ?? [];
  const fields = new Set<string>();
  for (const f of forms) for (const i of [...tags(f, "input"), ...tags(f, "textarea"), ...tags(f, "select")].map(attrs)) if (i.type !== "hidden") fields.add(i.name || i.type || "campo");

  const og: Record<string, string> = {};
  for (const m of metas) if (m.property?.startsWith("og:") && m.content) og[m.property] = cut(m.content, 200)!;

  return {
    url: page.finalUrl,
    status: page.status,
    responseMs: page.responseMs,
    bytes: page.bytes,
    redirects: page.redirects,
    ...(page.error && { error: page.error }),
    lang: html.match(/<html\b[^>]*\blang=["']?([^"'\s>]+)/i)?.[1] ?? null,
    title: cut(title, 200),
    titleLength: title?.length ?? 0,
    metaDescription: cut(meta("description"), 400),
    metaDescriptionLength: meta("description")?.length ?? 0,
    metaRobots: meta("robots") ?? meta("googlebot"),
    canonical: linkTags.find((l) => l.rel?.toLowerCase() === "canonical")?.href ?? null,
    viewport: meta("viewport"),
    charset: metas.find((m) => m.charset)?.charset ?? null,
    hreflang: linkTags.filter((l) => l.rel?.toLowerCase() === "alternate" && l.hreflang).map((l) => `${l.hreflang} ${l.href}`).slice(0, 10),
    openGraph: og,
    twitterCard: meta("twitter:card"),
    h1: headings(1),
    h2: headings(2),
    h3: headings(3).slice(0, 15),
    wordCount: words,
    textSample: cut(text, 1500) ?? "",
    images: {
      total: imgs.length,
      withoutAlt: imgs.filter((i) => !("alt" in i)).length,
      emptyAlt: imgs.filter((i) => "alt" in i && !i.alt.trim()).length,
      lazy: imgs.filter((i) => i.loading === "lazy" || "data-src" in i).length,
      withoutSize: imgs.filter((i) => !i.width || !i.height).length,
      formats,
      examplesWithoutAlt: imgs.filter((i) => !i.alt?.trim()).map((i) => cut(i.src || i["data-src"] || "", 120)!).filter(Boolean).slice(0, 5),
    },
    links: {
      internal: internalCount,
      external: externalCount,
      nofollow,
      whatsapp: [...whatsapp].slice(0, 5),
      tel: [...tel].slice(0, 5),
      mailto: [...mailto].slice(0, 5),
      externalHosts: [...externalHosts].slice(0, 25),
    },
    scripts: { total: scriptTags.length - jsonLd.length, external: ext, async: asyncN, defer: deferN, thirdPartyHosts: [...thirdParty].slice(0, 30), inlineBytes: inline },
    stylesheets: linkTags.filter((l) => l.rel?.toLowerCase() === "stylesheet").length,
    forms: { count: forms.length, fields: [...fields].slice(0, 20) },
    structuredData: { jsonLdTypes: [...ldTypes].slice(0, 30), jsonLdErrors: ldErrors, microdata: /\bitemtype=/i.test(html), sample: cut(jsonLd[0], 1500) },
    trackers: TRACKERS.filter(([, re]) => re.test(html)).map(([n]) => n),
    favicon: linkTags.some((l) => /icon/i.test(l.rel ?? "")),
    generator: meta("generator"),
    internalUrls: [...internal].filter((u) => !SKIP_EXT.test(u)),
  };
}

// ---------- robots.txt e sitemap ----------

async function readRobots(origin: string) {
  const page = await fetchPage(`${origin}/robots.txt`, 10_000, 100_000);
  const text = page.status === 200 && !/<html/i.test(page.html.slice(0, 500)) ? page.html : null;
  const sitemaps = text ? [...text.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1]) : [];
  return {
    url: `${origin}/robots.txt`,
    status: page.status,
    error: page.error,
    content: text ? cut(text, 4000) : null,
    sitemaps,
    blocksAll: text ? /user-agent:\s*\*[\s\S]*?^\s*disallow:\s*\/\s*$/im.test(text) : false,
  };
}

async function readSitemaps(origin: string, declared: string[]) {
  const candidates = declared.length ? [...new Set(declared)].slice(0, 4) : [`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`];
  const found: { url: string; status: number; kind: string; entries: number; error?: string }[] = [];
  const urls = new Set<string>();
  const queue = [...candidates];
  const seen = new Set<string>();
  while (queue.length && seen.size < 8) {
    const url = queue.shift()!;
    if (seen.has(url)) continue;
    seen.add(url);
    const page = await fetchPage(url, 15_000, 3_000_000);
    const xml = page.status === 200 ? page.html : "";
    const locs = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => decode(m[1]));
    const isIndex = /<sitemapindex/i.test(xml);
    found.push({ url, status: page.status, kind: isIndex ? "índice de sitemaps" : xml ? "sitemap de URLs" : "não encontrado", entries: locs.length, ...(page.error && { error: page.error }) });
    if (isIndex) queue.push(...locs.slice(0, 5));
    else for (const l of locs) urls.add(l);
    if (!declared.length && urls.size) break; // achou no endereço padrão, chega
  }
  return { files: found, totalUrls: urls.size, sampleUrls: [...urls].slice(0, 40), allUrls: [...urls] };
}

// ---------- PageSpeed Insights ----------

const FIELD_METRICS: Record<string, string> = {
  LARGEST_CONTENTFUL_PAINT_MS: "LCP (ms)",
  INTERACTION_TO_NEXT_PAINT: "INP (ms)",
  CUMULATIVE_LAYOUT_SHIFT_SCORE: "CLS (x100)",
  FIRST_CONTENTFUL_PAINT_MS: "FCP (ms)",
  EXPERIMENTAL_TIME_TO_FIRST_BYTE: "TTFB (ms)",
};
const LAB_AUDITS = ["first-contentful-paint", "largest-contentful-paint", "total-blocking-time", "cumulative-layout-shift", "speed-index", "interactive", "server-response-time", "total-byte-weight", "dom-size"];

function fieldData(exp: any) {
  if (!exp?.metrics) return null;
  const out: Record<string, unknown> = { overall: exp.overall_category ?? null };
  for (const [k, label] of Object.entries(FIELD_METRICS)) {
    const m = exp.metrics[k];
    if (m) out[label] = { p75: m.percentile, categoria: m.category };
  }
  return out;
}

async function pageSpeed(env: Env, url: string, strategy: "mobile" | "desktop") {
  const params = new URLSearchParams({ url, strategy, locale: "pt_BR" });
  for (const c of ["performance", "seo", "accessibility", "best-practices"]) params.append("category", c);
  if (env.PAGESPEED_API_KEY) params.set("key", env.PAGESPEED_API_KEY);
  try {
    const res = await seoFetch.impl(`https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${params}`, { signal: AbortSignal.timeout(120_000) });
    const data = (await res.json().catch(() => null)) as any;
    if (!res.ok || !data?.lighthouseResult) {
      const msg = data?.error?.message ?? `HTTP ${res.status}`;
      return { strategy, error: res.status === 429 ? "limite diário do PageSpeed sem chave atingido (configure PAGESPEED_API_KEY)" : cut(String(msg), 300) };
    }
    const lh = data.lighthouseResult;
    const audits = lh.audits ?? {};
    const lab: Record<string, string> = {};
    for (const id of LAB_AUDITS) if (audits[id]?.displayValue) lab[audits[id].title ?? id] = audits[id].displayValue;
    const opportunities = Object.values<any>(audits)
      .filter((a) => a.details?.type === "opportunity" && typeof a.score === "number" && a.score < 0.9)
      .sort((a, b) => (b.details?.overallSavingsMs ?? 0) - (a.details?.overallSavingsMs ?? 0))
      .slice(0, 10)
      .map((a) => ({ problema: a.title, economia: a.displayValue ?? null, economiaMs: a.details?.overallSavingsMs ?? null }));
    const failed = (cat: string) =>
      (lh.categories?.[cat]?.auditRefs ?? [])
        .map((r: any) => audits[r.id])
        .filter((a: any) => a && a.score === 0 && a.scoreDisplayMode === "binary")
        .map((a: any) => a.title)
        .slice(0, 12);
    const diagnostics = Object.values<any>(audits)
      .filter((a) => a.details?.type === "table" && typeof a.score === "number" && a.score < 0.5 && a.scoreDisplayMode !== "informative" && !a.details?.overallSavingsMs)
      .slice(0, 10)
      .map((a) => ({ problema: a.title, valor: a.displayValue ?? null }));
    const score = (k: string) => (typeof lh.categories?.[k]?.score === "number" ? Math.round(lh.categories[k].score * 100) : null);
    return {
      strategy,
      notas: { performance: score("performance"), seo: score("seo"), acessibilidade: score("accessibility"), boasPraticas: score("best-practices") },
      dadosReaisDaPagina: fieldData(data.loadingExperience),
      dadosReaisDoDominio: fieldData(data.originLoadingExperience),
      laboratorio: lab,
      oportunidades: opportunities,
      diagnosticos: diagnostics,
      seoReprovado: failed("seo"),
      acessibilidadeReprovada: failed("accessibility"),
      terceiros: (audits["third-party-summary"]?.details?.items ?? [])
        .slice(0, 8)
        .map((i: any) => ({ entidade: typeof i.entity === "string" ? i.entity : i.entity?.text, bloqueioMs: Math.round(i.blockingTime ?? 0), kb: Math.round((i.transferSize ?? 0) / 1024) })),
    };
  } catch (e) {
    return { strategy, error: describeFetchError(e) };
  }
}

// ---------- Coleta completa ----------

export async function collectEvidence(env: Env, url: string) {
  const startedAt = new Date().toISOString();
  const psi = Promise.all([pageSpeed(env, url, "mobile"), pageSpeed(env, url, "desktop")]);
  const home = await fetchPage(url);
  if (!home.html && home.status === 0) {
    await psi.catch(() => {});
    throw new SeoError(`não consegui abrir o site (${home.error ?? "sem resposta"}); confira o endereço`);
  }
  const homeFacts = analyzeHtml(home);
  homeFacts.headers = home.headers;
  const final = new URL(home.finalUrl);
  const origin = final.origin;

  // Variações de protocolo e www: devem redirecionar para o endereço final.
  const altHost = final.hostname.startsWith("www.") ? final.hostname.slice(4) : `www.${final.hostname}`;
  const variants = await pool([`http://${final.hostname}/`, `https://${altHost}/`, `http://${altHost}/`], 3, async (v) => {
    const r = await fetchPage(v, 10_000, 1);
    return { url: v, redirects: r.redirects.map((h) => `${h.status} → ${h.location}`), finalUrl: r.finalUrl, status: r.status, ...(r.error && { error: r.error }) };
  });

  const robots = await readRobots(origin);
  const sitemap = await readSitemaps(origin, robots.sitemaps);

  // Outras páginas: primeiro as do menu da home, depois as do sitemap.
  const picked = new Set<string>([home.finalUrl]);
  const candidates = [...homeFacts.internalUrls, ...sitemap.allUrls].filter((u) => {
    try {
      return new URL(u).hostname.replace(/^www\./, "") === final.hostname.replace(/^www\./, "") && !SKIP_EXT.test(u);
    } catch {
      return false;
    }
  });
  for (const c of candidates) {
    if (picked.size > EXTRA_PAGES) break;
    const norm = c.replace(/\/$/, "");
    if (![...picked].some((p) => p.replace(/\/$/, "") === norm)) picked.add(c);
  }
  const fetched = await pool([...picked].slice(1), 4, async (u) => analyzeHtml(await fetchPage(u)));
  // Links diferentes que redirecionam para a mesma página contam uma vez só.
  const seenUrls = new Set([homeFacts.url]);
  const others = fetched.filter((p) => !seenUrls.has(p.url) && (seenUrls.add(p.url), true));
  const pages = [homeFacts, ...others];

  // Links internos quebrados ou redirecionados.
  const allInternal = [...new Set(pages.flatMap((p) => p.internalUrls))].filter((u) => !pages.some((p) => p.url === u));
  const checked = await pool(allInternal.slice(0, MAX_LINK_CHECKS), 6, async (u) => ({ url: u, ...(await linkStatus(u)) }));
  const linkSummary = {
    internosEncontrados: allInternal.length,
    verificados: checked.length,
    // Páginas lidas que responderam com erro também contam como links quebrados.
    quebrados: [
      ...others.filter((p) => p.status >= 400).map((p) => ({ url: p.url, status: p.status, ...(p.error && { error: p.error }) })),
      ...checked.filter((c) => c.status >= 400),
    ].slice(0, 20),
    // Sem resposta (tempo esgotado, bloqueio do servidor): não dá para afirmar que estão quebrados.
    semResposta: checked.filter((c) => c.status === 0).slice(0, 10),
    redirecionados: checked.filter((c) => c.status >= 300 && c.status < 400).slice(0, 15),
  };

  // URLs do sitemap que não aparecem como link em nenhuma página lida: candidatas a órfãs.
  const linked = new Set(pages.flatMap((p) => p.internalUrls).map((u) => u.replace(/\/$/, "")));
  const orphanCandidates = sitemap.allUrls.filter((u) => !linked.has(u.replace(/\/$/, ""))).slice(0, 20);

  const notFoundProbe = await linkStatus(`${origin}/pagina-que-nao-existe-${Date.now().toString(36)}`);
  const [mobile, desktop] = await psi;

  return {
    urlInformada: url,
    urlFinal: home.finalUrl,
    coletadoEm: startedAt,
    https: final.protocol === "https:",
    paginaInicial: { ...homeFacts, internalUrls: undefined, linksInternosUnicos: homeFacts.internalUrls.length },
    variacoesDeEndereco: variants,
    robots,
    sitemap: { files: sitemap.files, totalUrls: sitemap.totalUrls, sampleUrls: sitemap.sampleUrls },
    outrasPaginas: others.map((p) => ({ ...p, internalUrls: undefined, textSample: cut(p.textSample, 600), linksInternosUnicos: p.internalUrls.length })),
    links: linkSummary,
    candidatasAOrfas: orphanCandidates,
    respostaParaPaginaInexistente: notFoundProbe,
    pageSpeed: { mobile, desktop },
  };
}

export type Evidence = Awaited<ReturnType<typeof collectEvidence>>;

// ---------- Claude ----------

export interface AuditOutput {
  report: string;
  scores: SeoScore | null;
}

/** Trocado nos testes por uma resposta pronta. */
export const seoAi: { impl: (env: Env, url: string, evidence: Evidence, today: string) => Promise<AuditOutput> } = { impl: callClaude };

async function callClaude(env: Env, url: string, evidence: Evidence, today: string): Promise<AuditOutput> {
  const client = new Anthropic({ apiKey: anthropicKey(env), timeout: 30 * 60_000 });
  const tools: Anthropic.Beta.BetaToolUnion[] = [
    { type: "web_search_20260318", name: "web_search", max_uses: 12, user_location: { type: "approximate", country: "BR", timezone: "America/Sao_Paulo" } },
    { type: "web_fetch_20260318", name: "web_fetch", max_uses: 8, max_content_tokens: 15_000 },
  ];
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    {
      role: "user",
      content: `Hoje é ${today}. Faça a auditoria completa deste site: ${url}\n\nDados coletados agora pelo servidor da Central (JSON):\n<coleta>\n${JSON.stringify(evidence)}\n</coleta>`,
    },
  ];
  const model = env.SEO_MODEL?.trim() || DEFAULT_SEO_MODEL;
  const texts: string[] = [];
  let container: string | undefined;
  try {
    for (let turn = 0; turn < 8; turn++) {
      const response = await client.beta.messages
        .stream({
          model,
          max_tokens: 64_000,
          // O Haiku não tem troca automática de modelo em caso de recusa; os outros têm.
          ...(!model.includes("haiku") && { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }),
          system: `${SEO_PROMPT}\n\n${RUNTIME_RULES}`,
          messages,
          tools,
          output_config: { effort: "high" },
          ...(container && { container }),
        })
        .finalMessage();
      if (response.container?.id) container = response.container.id;
      for (const b of response.content) if (b.type === "text") texts.push(b.text);
      if (response.stop_reason === "pause_turn") {
        messages.push({ role: "assistant", content: response.content as Anthropic.Beta.BetaContentBlockParam[] });
        continue;
      }
      if (response.stop_reason === "refusal") throw new SeoError("a análise foi recusada pelo modelo");
      if (response.stop_reason === "max_tokens") texts.push("\n\n> Relatório interrompido: atingiu o tamanho máximo de resposta.");
      return parseReport(texts.join(""));
    }
    throw new SeoError("a pesquisa não terminou a tempo; tente de novo");
  } catch (e) {
    if (e instanceof SeoError) throw e;
    if (e instanceof Anthropic.AuthenticationError) throw new SeoError(`a Anthropic recusou a chave ANTHROPIC_API_KEY (${describeKey(env)}): confira se ela foi copiada inteira, se não foi apagada em console.anthropic.com e reimplante`);
    if (e instanceof Anthropic.RateLimitError) throw new SeoError("limite de uso da API do Claude atingido; tente daqui a pouco");
    if (e instanceof Anthropic.BadRequestError && /credit balance/i.test(e.message)) throw new SeoError("a conta da Anthropic está sem crédito; compre créditos em console.anthropic.com → Plans & Billing e tente de novo");
    if (e instanceof Anthropic.BadRequestError) throw new SeoError(`a API do Claude recusou o pedido: ${e.message}`);
    if (e instanceof Anthropic.APIError) throw new SeoError(`a API do Claude falhou (${e.status ?? "sem conexão"}); tente de novo`);
    throw e;
  }
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null);

/** Separa o relatório em Markdown do bloco JSON de notas que vem no fim. */
export function parseReport(raw: string): AuditOutput {
  let report = raw.trim();
  // Texto solto antes do primeiro título (comentários entre pesquisas) não entra no relatório.
  const firstHeading = report.search(/^#{1,3}\s/m);
  if (firstHeading > 0) report = report.slice(firstHeading);
  const blocks = [...report.matchAll(/```json\s*\n([\s\S]*?)\n```/g)];
  const last = blocks.at(-1);
  let scores: SeoScore | null = null;
  if (last && report.slice(last.index! + last[0].length).trim().length < 200) {
    try {
      const j = JSON.parse(last[1]) as Record<string, unknown>;
      const cats = Array.isArray(j.categorias) ? j.categorias : [];
      scores = {
        total: num(j.total),
        classification: typeof j.classificacao === "string" ? j.classificacao.slice(0, 40) : null,
        company: typeof j.empresa === "string" ? j.empresa.slice(0, 120) : null,
        categories: cats.slice(0, 12).map((c: any) => ({
          name: String(c?.nome ?? "").slice(0, 60),
          score: num(c?.nota),
          max: num(c?.max) ?? 0,
          justification: String(c?.justificativa ?? "").slice(0, 600),
        })),
        coverage: typeof j.cobertura === "string" ? j.cobertura.slice(0, 600) : null,
      };
      report = report.slice(0, last.index).trimEnd();
    } catch {
      // bloco malformado: fica no relatório e a tela mostra sem o painel de notas
    }
  }
  return { report, scores };
}

// ---------- Execução em segundo plano ----------

function today(tz = "America/Sao_Paulo") {
  return new Intl.DateTimeFormat("pt-BR", { timeZone: tz, dateStyle: "full" }).format(new Date());
}

/** Coleta os dados (se ainda não tem) e grava o relatório automático grátis. Nunca lança. */
export async function runAudit(deps: { db: Db; env: Env }, auditId: string) {
  const { db, env } = deps;
  const audit = await db.query.seoAudits.findFirst({ where: eq(seoAudits.id, auditId) });
  if (!audit) return;
  const set = (values: Partial<typeof seoAudits.$inferInsert>) => db.update(seoAudits).set({ ...values, updatedAt: Date.now() }).where(eq(seoAudits.id, auditId));
  try {
    const evidence = (audit.evidence as Evidence | null) ?? (await collectEvidence(env, audit.url));
    const auto = buildAutoReport(evidence);
    await set({ evidence, status: "ready", report: auto.report, scores: auto.scores, score: auto.scores.total, error: null, title: audit.aiScores?.company ?? auto.scores.company ?? audit.title });
  } catch (e) {
    if (!(e instanceof SeoError)) await recordError(db, "seo", e);
    await set({ status: "failed", error: e instanceof SeoError ? e.message : "a auditoria falhou; tente de novo" });
  }
}

/** Relatório completo pela IA, a partir da coleta já feita. Nunca lança. */
export async function runAiAnalysis(deps: { db: Db; env: Env }, auditId: string) {
  const { db, env } = deps;
  const audit = await db.query.seoAudits.findFirst({ where: eq(seoAudits.id, auditId) });
  if (!audit?.evidence) return;
  const set = (values: Partial<typeof seoAudits.$inferInsert>) => db.update(seoAudits).set({ ...values, updatedAt: Date.now() }).where(eq(seoAudits.id, auditId));
  try {
    const out = await seoAi.impl(env, audit.url, audit.evidence as Evidence, today());
    if (!out.report.trim()) throw new SeoError("a resposta veio vazia; tente de novo");
    await set({ aiStatus: "ready", aiReport: out.report, aiScores: out.scores, aiError: null, ...(out.scores?.company && { title: out.scores.company }) });
  } catch (e) {
    if (!(e instanceof SeoError)) await recordError(db, "seo ia", e);
    await set({ aiStatus: "failed", aiError: e instanceof SeoError ? e.message : "a análise com IA falhou; tente de novo" });
  }
}

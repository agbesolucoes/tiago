import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { analyzeHtml, normalizeUrl, parseReport, seoAi, seoFetch, type Evidence } from "../src/integrations/seo";
import { call, json, makeUser, type TestUser } from "./helpers";

// ---------- Site falso ----------

const HOME = `<!doctype html><html lang="pt-BR"><head>
<title>Clínica Exemplo | Fisioterapia em Vitória</title>
<meta name="description" content="Fisioterapia e pilates em Vitória.">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="canonical" href="https://www.exemplo.com.br/">
<meta property="og:site_name" content="Clínica Exemplo">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"MedicalClinic","name":"Clínica Exemplo"}</script>
<script async src="https://www.googletagmanager.com/gtag/js?id=G-ABC1234"></script>
</head><body>
<h1>Fisioterapia em Vitória</h1><h2>Serviços</h2>
<img src="/foto.jpg"><img src="/logo.webp" alt="Logo">
<a href="/servicos">Serviços</a><a href="/contato">Contato</a><a href="/quebrado">Velho</a>
<a href="https://wa.me/5527999999999">WhatsApp</a><a href="https://instagram.com/exemplo">Insta</a>
<form><input name="nome"><input type="hidden" name="x"></form>
</body></html>`;

const pages: Record<string, { status: number; body?: string; location?: string }> = {
  "https://www.exemplo.com.br/": { status: 200, body: HOME },
  "http://www.exemplo.com.br/": { status: 301, location: "https://www.exemplo.com.br/" },
  "https://exemplo.com.br/": { status: 301, location: "https://www.exemplo.com.br/" },
  "http://exemplo.com.br/": { status: 301, location: "https://exemplo.com.br/" },
  "https://www.exemplo.com.br/robots.txt": { status: 200, body: "User-agent: *\nDisallow: /admin\nSitemap: https://www.exemplo.com.br/sitemap.xml" },
  "https://www.exemplo.com.br/sitemap.xml": {
    status: 200,
    body: `<urlset><url><loc>https://www.exemplo.com.br/</loc></url><url><loc>https://www.exemplo.com.br/servicos</loc></url><url><loc>https://www.exemplo.com.br/esquecida</loc></url></urlset>`,
  },
  "https://www.exemplo.com.br/servicos": { status: 200, body: "<html><head><title>Serviços</title></head><body><h1>Serviços</h1></body></html>" },
  "https://www.exemplo.com.br/contato": { status: 200, body: "<html><head><title>Contato</title></head><body><h1>Contato</h1></body></html>" },
  "https://www.exemplo.com.br/quebrado": { status: 404, body: "não achei" },
  "https://www.exemplo.com.br/esquecida": { status: 200, body: "<html><head><title>Esquecida</title></head><body></body></html>" },
};

let requested: string[] = [];
const realFetch = seoFetch.impl;
const realAi = seoAi.impl;
let seenEvidence: Evidence | null = null;

beforeEach(() => {
  requested = [];
  seenEvidence = null;
  seoFetch.impl = async (input) => {
    const url = String(input);
    requested.push(url);
    if (url.startsWith("https://www.googleapis.com/pagespeedonline")) {
      return Response.json({
        lighthouseResult: {
          categories: { performance: { score: 0.42, auditRefs: [] }, seo: { score: 0.9, auditRefs: [] } },
          audits: { "largest-contentful-paint": { title: "LCP", displayValue: "5,1 s" } },
        },
        loadingExperience: { overall_category: "SLOW", metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 4100, category: "SLOW" } } },
      });
    }
    const p = pages[url] ?? (url.includes("pagina-que-nao-existe") ? { status: 404, body: "" } : { status: 404, body: "" });
    return new Response(p.body ?? null, { status: p.status, headers: { "content-type": "text/html", ...(p.location && { location: p.location }) } });
  };
  seoAi.impl = async (_env, _url, evidence) => {
    seenEvidence = evidence;
    return parseReport(
      'Vou pesquisar.\n## 1. Identificação da empresa\nClínica Exemplo.\n\n## 2. Resumo executivo\nTexto.\n\n```json\n{"empresa":"Clínica Exemplo","total":58,"classificacao":"Insatisfatório","categorias":[{"nome":"SEO técnico","nota":12,"max":20,"justificativa":"ok"},{"nome":"SEO local","nota":null,"max":10,"justificativa":"sem dados"}],"cobertura":"parcial"}\n```',
    );
  };
});
afterEach(() => {
  seoFetch.impl = realFetch;
  seoAi.impl = realAi;
});

async function waitAudit(u: TestUser, id: string) {
  for (let i = 0; i < 100; i++) {
    const a = await json(await call(u, "GET", `/api/seo/audits/${id}`));
    if (a.status !== "collecting" && a.status !== "analyzing" && a.aiStatus !== "analyzing") return a;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("auditoria não terminou");
}

describe("avaliador de SEO", () => {
  it("normaliza a URL e recusa endereços internos", () => {
    expect(normalizeUrl("exemplo.com.br")).toBe("https://exemplo.com.br/");
    expect(normalizeUrl(" https://www.exemplo.com.br/a#x ")).toBe("https://www.exemplo.com.br/a");
    expect(() => normalizeUrl("localhost:3000")).toThrow();
    expect(() => normalizeUrl("http://192.168.0.1")).toThrow();
    expect(() => normalizeUrl("ftp://exemplo.com.br")).toThrow();
  });

  it("lê os elementos de SEO do HTML", () => {
    const f = analyzeHtml({ requestedUrl: "", finalUrl: "https://www.exemplo.com.br/", status: 200, redirects: [], responseMs: 100, headers: {}, html: HOME, bytes: HOME.length });
    expect(f.title).toBe("Clínica Exemplo | Fisioterapia em Vitória");
    expect(f.metaDescription).toBe("Fisioterapia e pilates em Vitória.");
    expect(f.canonical).toBe("https://www.exemplo.com.br/");
    expect(f.lang).toBe("pt-BR");
    expect(f.h1).toEqual(["Fisioterapia em Vitória"]);
    expect(f.images).toMatchObject({ total: 2, withoutAlt: 1 });
    expect(f.images.formats).toMatchObject({ jpg: 1, webp: 1 });
    expect(f.structuredData.jsonLdTypes).toEqual(["MedicalClinic"]);
    expect(f.trackers).toContain("Google Analytics 4 (gtag G-)");
    expect(f.links.whatsapp).toHaveLength(1);
    expect(f.links.externalHosts).toContain("instagram.com");
    expect(f.forms).toEqual({ count: 1, fields: ["nome"] });
    expect(f.internalUrls).toContain("https://www.exemplo.com.br/servicos");
  });

  it("separa o relatório das notas", () => {
    const r = parseReport("Comentário\n## 1. Empresa\nTexto\n\n```json\n{\"total\": \"72\", \"categorias\": []}\n```\n");
    expect(r.report).toBe("## 1. Empresa\nTexto");
    expect(r.scores?.total).toBe(72);
    const sem = parseReport("## Relatório\nsem notas");
    expect(sem.scores).toBeNull();
    expect(sem.report).toBe("## Relatório\nsem notas");
  });

  it("coleta o site e gera o relatório automático grátis, sem chamar a IA", async () => {
    const u = await makeUser();
    const res = await call(u, "POST", "/api/seo/audits", { url: "exemplo.com.br" });
    expect(res.status).toBe(202);
    const created = await json(res);
    expect(created.url).toBe("https://exemplo.com.br/");
    const a = await waitAudit(u, created.id);
    expect(a.status).toBe("ready");
    expect(seenEvidence).toBeNull();
    expect(a.aiStatus).toBeNull();
    expect(a.title).toBe("Clínica Exemplo");
    expect(a.score).toBeGreaterThan(0);
    expect(a.score).toBeLessThan(100);
    expect(a.scores.categories).toHaveLength(9);
    expect(a.scores.categories.find((c: any) => c.name === "Autoridade digital").score).toBeNull();
    expect(a.report).toContain("## 1. Identificação da empresa");
    expect(a.report).toContain("/quebrado"); // link quebrado aparece
    expect(a.report).toContain("Desempenho ruim no celular"); // PageSpeed 42 vira problema
    expect(a.report).toMatch(/Imagens sem texto alternativo/);

    const ev = a.evidence;
    expect(ev.urlFinal).toBe("https://www.exemplo.com.br/");
    expect(ev.paginaInicial.redirects).toEqual([{ url: "https://exemplo.com.br/", status: 301, location: "https://www.exemplo.com.br/" }]);
    expect(ev.robots.sitemaps).toEqual(["https://www.exemplo.com.br/sitemap.xml"]);
    expect(ev.sitemap.totalUrls).toBe(3);
    expect(ev.links.quebrados.map((l: any) => l.url)).toContain("https://www.exemplo.com.br/quebrado");
    expect(ev.candidatasAOrfas).toContain("https://www.exemplo.com.br/esquecida");
    expect(ev.pageSpeed.mobile.notas.performance).toBe(42);

    // Completar com IA.
    const ai = await call(u, "POST", `/api/seo/audits/${created.id}/ai`, {});
    expect(ai.status).toBe(202);
    expect((await json(ai)).aiStatus).toBe("analyzing");
    const done = await waitAudit(u, created.id);
    expect(done.aiStatus).toBe("ready");
    expect(seenEvidence!.urlFinal).toBe("https://www.exemplo.com.br/");
    expect(done.aiReport.startsWith("## 1. Identificação da empresa")).toBe(true);
    expect(done.aiReport).not.toContain("```json");
    expect(done.aiScore).toBe(58);
    expect(done.aiScores.categories[1]).toMatchObject({ name: "SEO local", score: null, max: 10 });
    expect(done.report).toBe(a.report); // o automático continua guardado

    const list = await json(await call(u, "GET", "/api/seo"));
    expect(list.enabled).toBe(true);
    expect(list.audits).toHaveLength(1);
    expect(list.audits[0]).toMatchObject({ id: created.id, aiScore: 58, aiClassification: "Insatisfatório", aiStatus: "ready" });
    expect(list.audits[0].report).toBeUndefined();

    // Outro workspace não enxerga a auditoria.
    const other = await makeUser();
    expect((await call(other, "GET", `/api/seo/audits/${created.id}`)).status).toBe(404);
    expect((await call(other, "POST", `/api/seo/audits/${created.id}/ai`, {})).status).toBe(404);
    expect((await json(await call(other, "GET", "/api/seo"))).audits).toHaveLength(0);

    expect((await call(u, "DELETE", `/api/seo/audits/${created.id}`)).status).toBe(204);
    expect((await json(await call(u, "GET", "/api/seo"))).audits).toHaveLength(0);
  });

  it("falha da IA não apaga o relatório automático e pode ser repetida sem nova coleta", async () => {
    const u = await makeUser();
    let calls = 0;
    seoAi.impl = async () => {
      calls++;
      if (calls === 1) throw new (await import("../src/integrations/seo")).SeoError("a conta da Anthropic está sem crédito");
      return { report: "## Relatório\nOk", scores: null };
    };
    const created = await json(await call(u, "POST", "/api/seo/audits", { url: "https://www.exemplo.com.br" }));
    await waitAudit(u, created.id);
    const before = requested.length;
    await call(u, "POST", `/api/seo/audits/${created.id}/ai`, {});
    const failed = await waitAudit(u, created.id);
    expect(failed).toMatchObject({ status: "ready", aiStatus: "failed", aiError: "a conta da Anthropic está sem crédito" });
    expect(failed.report).toContain("## 1.");
    expect((await call(u, "POST", `/api/seo/audits/${created.id}/ai`, {})).status).toBe(202);
    const done = await waitAudit(u, created.id);
    expect(done).toMatchObject({ aiStatus: "ready", aiReport: "## Relatório\nOk" });
    expect(requested.length).toBe(before); // a coleta não foi refeita
  });

  it("site fora do ar vira falha sem chamar o Claude", async () => {
    const u = await makeUser();
    seoFetch.impl = async () => {
      throw new TypeError("fetch failed");
    };
    let called = false;
    seoAi.impl = async () => ((called = true), { report: "x", scores: null });
    const created = await json(await call(u, "POST", "/api/seo/audits", { url: "fora-do-ar.com.br" }));
    const a = await waitAudit(u, created.id);
    expect(a.status).toBe("failed");
    expect(a.error).toMatch(/não consegui abrir o site/);
    expect(called).toBe(false);
  });

  it("recusa URL inválida", async () => {
    const u = await makeUser();
    const res = await call(u, "POST", "/api/seo/audits", { url: "http://localhost" });
    expect(res.status).toBe(400);
  });
});

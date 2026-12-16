// Relatório automático e gratuito: regras fixas sobre os dados que a Central coleta do site.
// Cobre o que dá para medir (técnico, on-page, performance, rastreamento, contato); o que exige
// pesquisa e redação (concorrentes, palavras-chave, textos, estratégia) fica para o relatório com IA.

import type { SeoScore } from "../db/schema";
import type { Evidence, PageFacts } from "./seo";

type Prio = "CRÍTICA" | "ALTA" | "MÉDIA" | "BAIXA";
type Cat = "SEO técnico" | "SEO On-Page" | "Performance" | "Conteúdo" | "SEO local" | "Experiência do usuário" | "Conversões" | "GEO e AEO";

interface Finding {
  cat: Cat;
  prio: Prio;
  page: string;
  problem: string;
  evidence: string;
  fix: string;
  example?: string;
  who: "Desenvolvedor" | "Redator / SEO" | "Designer" | "Marketing";
  effort: "Baixa" | "Média" | "Alta";
}

const WEIGHTS: Record<Cat | "Autoridade digital", number> = {
  "SEO técnico": 20,
  "SEO On-Page": 15,
  Performance: 15,
  Conteúdo: 10,
  "Autoridade digital": 10,
  "SEO local": 10,
  "Experiência do usuário": 10,
  Conversões: 5,
  "GEO e AEO": 5,
};
const PENALTY: Record<Prio, number> = { CRÍTICA: 0.5, ALTA: 0.25, MÉDIA: 0.12, BAIXA: 0.05 };
const ORDER: Prio[] = ["CRÍTICA", "ALTA", "MÉDIA", "BAIXA"];

const LOCAL_TYPES = /LocalBusiness|Store|Restaurant|Clinic|Dentist|Physician|Gym|ExerciseGym|SportsActivityLocation|HealthClub|Hotel|LegalService|Attorney|AutoRepair|BeautySalon|RealEstateAgent|School|MedicalBusiness|HomeAndConstructionBusiness|FoodEstablishment|ProfessionalService/i;

const esc = (s: string | null | undefined) => (s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
const path = (url: string) => {
  try {
    const u = new URL(url);
    return u.pathname + u.search || "/";
  } catch {
    return url;
  }
};
const quote = (s: string | null) => (s ? `“${s}”` : "ausente");

type PSI = { error?: string; notas?: Record<string, number | null>; dadosReaisDaPagina?: any; dadosReaisDoDominio?: any; laboratorio?: Record<string, string>; oportunidades?: { problema: string; economia: string | null }[]; seoReprovado?: string[]; acessibilidadeReprovada?: string[]; terceiros?: { entidade: string; bloqueioMs: number; kb: number }[] };

export function buildAutoReport(ev: Evidence): { report: string; scores: SeoScore } {
  const home = ev.paginaInicial as unknown as PageFacts;
  const others = (ev.outrasPaginas as unknown as PageFacts[]).filter((p) => p.status >= 200 && p.status < 300);
  const pages = [home, ...others];
  const site = new URL(ev.urlFinal).hostname.replace(/^www\./, "");
  const company = home.openGraph["og:site_name"] || home.title?.split(/\s[|\-–—]\s/)[0]?.trim() || site;
  const mobile = ev.pageSpeed.mobile as PSI;
  const desktop = ev.pageSpeed.desktop as PSI;
  const f: Finding[] = [];
  const add = (x: Finding) => f.push(x);
  const headers = home.headers ?? {};

  // ---------- SEO técnico ----------
  if (!ev.https)
    add({ cat: "SEO técnico", prio: "CRÍTICA", page: "todo o site", problem: "Site sem HTTPS", evidence: `O endereço final é ${ev.urlFinal}`, fix: "Instalar certificado SSL e redirecionar todo o tráfego http para https com 301.", who: "Desenvolvedor", effort: "Baixa" });
  const httpVariant = ev.variacoesDeEndereco.find((v) => v.url.startsWith("http://"));
  if (ev.https && httpVariant && !httpVariant.finalUrl.startsWith("https://"))
    add({ cat: "SEO técnico", prio: "ALTA", page: httpVariant.url, problem: "A versão http não redireciona para https", evidence: `${httpVariant.url} termina em ${httpVariant.finalUrl}`, fix: "Criar redirecionamento 301 de http para https no servidor.", who: "Desenvolvedor", effort: "Baixa" });
  const finals = new Set(ev.variacoesDeEndereco.filter((v) => v.status >= 200 && v.status < 300).map((v) => v.finalUrl.replace(/\/$/, "")));
  finals.add(ev.urlFinal.replace(/\/$/, ""));
  if (finals.size > 1)
    add({ cat: "SEO técnico", prio: "MÉDIA", page: "/", problem: "Versões com e sem www (ou http/https) abrem endereços diferentes", evidence: [...finals].join(" · "), fix: "Escolher uma versão oficial e redirecionar as outras com 301; usar a mesma no canonical e no sitemap.", who: "Desenvolvedor", effort: "Baixa" });
  if (home.redirects.length > 1)
    add({ cat: "SEO técnico", prio: "BAIXA", page: ev.urlInformada, problem: "Cadeia de redirecionamentos na página inicial", evidence: home.redirects.map((r) => `${r.status} → ${r.location}`).join(" · "), fix: "Redirecionar direto para o endereço final, em um salto só.", who: "Desenvolvedor", effort: "Baixa" });
  if (ev.robots.status !== 200 || !ev.robots.content)
    add({ cat: "SEO técnico", prio: "MÉDIA", page: "/robots.txt", problem: "robots.txt não encontrado", evidence: `Resposta ${ev.robots.status || ev.robots.error}`, fix: "Publicar um robots.txt simples que libere o site e indique o sitemap.", example: `User-agent: *\nAllow: /\nSitemap: ${new URL(ev.urlFinal).origin}/sitemap.xml`, who: "Desenvolvedor", effort: "Baixa" });
  if (ev.robots.blocksAll)
    add({ cat: "SEO técnico", prio: "CRÍTICA", page: "/robots.txt", problem: "robots.txt bloqueia o site inteiro", evidence: "Há “Disallow: /” para todos os robôs", fix: "Remover o bloqueio geral; bloquear só áreas privadas.", who: "Desenvolvedor", effort: "Baixa" });
  const sitemapOk = ev.sitemap.totalUrls > 0;
  if (!sitemapOk)
    add({ cat: "SEO técnico", prio: "ALTA", page: "/sitemap.xml", problem: "Sitemap XML não encontrado", evidence: ev.sitemap.files.map((s) => `${path(s.url)}: ${s.status || s.error}`).join(" · ") || "nenhum sitemap declarado", fix: "Gerar sitemap.xml com as páginas públicas, declarar no robots.txt e enviar no Google Search Console.", who: "Desenvolvedor", effort: "Baixa" });
  else if (!ev.robots.sitemaps.length)
    add({ cat: "SEO técnico", prio: "BAIXA", page: "/robots.txt", problem: "robots.txt não indica o sitemap", evidence: `Sitemap existe (${ev.sitemap.totalUrls} URLs), mas não está no robots.txt`, fix: "Acrescentar a linha Sitemap ao robots.txt.", example: `Sitemap: ${ev.sitemap.files[0]?.url}`, who: "Desenvolvedor", effort: "Baixa" });
  if (/noindex/i.test(headers["x-robots-tag"] ?? ""))
    add({ cat: "SEO técnico", prio: "CRÍTICA", page: "/", problem: "Cabeçalho X-Robots-Tag impede a indexação", evidence: `X-Robots-Tag: ${headers["x-robots-tag"]}`, fix: "Remover o noindex do cabeçalho no servidor.", who: "Desenvolvedor", effort: "Baixa" });
  for (const p of pages)
    if (/noindex/i.test(p.metaRobots ?? ""))
      add({ cat: "SEO técnico", prio: p === home ? "CRÍTICA" : "ALTA", page: path(p.url), problem: "Página marcada como noindex", evidence: `meta robots: ${p.metaRobots}`, fix: "Retirar o noindex se a página deve aparecer no Google.", who: "Desenvolvedor", effort: "Baixa" });
  for (const p of pages) {
    if (!p.canonical) {
      if (p === home) add({ cat: "SEO técnico", prio: "MÉDIA", page: path(p.url), problem: "Sem tag canonical", evidence: "Nenhum <link rel=\"canonical\">", fix: "Indicar a URL oficial de cada página.", example: `<link rel="canonical" href="${p.url}">`, who: "Desenvolvedor", effort: "Baixa" });
    } else {
      try {
        const c = new URL(p.canonical, p.url);
        if (c.hostname.replace(/^www\./, "") !== site) add({ cat: "SEO técnico", prio: "ALTA", page: path(p.url), problem: "Canonical aponta para outro domínio", evidence: `canonical: ${p.canonical}`, fix: "Apontar o canonical para a própria página.", who: "Desenvolvedor", effort: "Baixa" });
      } catch {
        // canonical inválido
      }
    }
  }
  const noCanonical = others.filter((p) => !p.canonical);
  if (noCanonical.length)
    add({ cat: "SEO técnico", prio: "BAIXA", page: noCanonical.map((p) => path(p.url)).slice(0, 4).join(", "), problem: "Páginas internas sem canonical", evidence: `${noCanonical.length} de ${others.length} páginas lidas`, fix: "Incluir canonical próprio em todas as páginas.", who: "Desenvolvedor", effort: "Baixa" });
  if (ev.links.quebrados.length)
    add({ cat: "SEO técnico", prio: "ALTA", page: "links internos", problem: `${ev.links.quebrados.length} link(s) interno(s) quebrado(s)`, evidence: ev.links.quebrados.slice(0, 6).map((l) => `${path(l.url)} (${l.status || l.error})`).join(" · "), fix: "Corrigir o destino dos links ou redirecionar com 301 para a página certa.", who: "Desenvolvedor", effort: "Baixa" });
  if (ev.links.redirecionados.length >= 3)
    add({ cat: "SEO técnico", prio: "BAIXA", page: "links internos", problem: "Links internos passando por redirecionamento", evidence: `${ev.links.redirecionados.length} links, ex.: ${ev.links.redirecionados.slice(0, 3).map((l) => `${path(l.url)} → ${l.location ? path(l.location) : "?"}`).join(" · ")}`, fix: "Atualizar os links para o endereço final.", who: "Desenvolvedor", effort: "Baixa" });
  if (ev.respostaParaPaginaInexistente.status === 200)
    add({ cat: "SEO técnico", prio: "MÉDIA", page: "páginas inexistentes", problem: "Página inexistente responde 200 (soft 404)", evidence: "Um endereço aleatório abriu normalmente em vez de dar 404", fix: "Configurar o servidor para responder 404 com uma página de erro útil.", who: "Desenvolvedor", effort: "Baixa" });
  if (ev.candidatasAOrfas.length >= 3)
    add({ cat: "SEO técnico", prio: "BAIXA", page: "sitemap", problem: "Páginas do sitemap sem link nas páginas lidas (possíveis órfãs)", evidence: ev.candidatasAOrfas.slice(0, 5).map(path).join(", "), fix: "Ligar essas páginas pelo menu, rodapé ou conteúdo, ou retirar do sitemap se não forem mais usadas.", who: "Redator / SEO", effort: "Média" });
  if (!home.lang) add({ cat: "SEO técnico", prio: "BAIXA", page: "/", problem: "Idioma da página não declarado", evidence: "<html> sem atributo lang", fix: "Declarar o idioma.", example: '<html lang="pt-BR">', who: "Desenvolvedor", effort: "Baixa" });
  if (ev.https && !headers["strict-transport-security"])
    add({ cat: "SEO técnico", prio: "BAIXA", page: "/", problem: "Sem cabeçalho HSTS", evidence: "Strict-Transport-Security ausente", fix: "Ativar HSTS no servidor para forçar https.", example: "Strict-Transport-Security: max-age=31536000; includeSubDomains", who: "Desenvolvedor", effort: "Baixa" });
  const ldTypes = [...new Set(pages.flatMap((p) => p.structuredData.jsonLdTypes))];
  if (!ldTypes.length && !home.structuredData.microdata)
    add({ cat: "SEO técnico", prio: "MÉDIA", page: "/", problem: "Nenhum dado estruturado (Schema.org)", evidence: "Nenhum bloco JSON-LD nas páginas lidas", fix: "Adicionar JSON-LD de Organization ou LocalBusiness na página inicial.", example: schemaExample(company, ev.urlFinal, home), who: "Desenvolvedor", effort: "Baixa" });
  if (pages.some((p) => p.structuredData.jsonLdErrors))
    add({ cat: "SEO técnico", prio: "MÉDIA", page: pages.filter((p) => p.structuredData.jsonLdErrors).map((p) => path(p.url)).join(", "), problem: "JSON-LD com erro de sintaxe", evidence: "O bloco application/ld+json não é JSON válido", fix: "Corrigir e validar no Teste de pesquisa aprimorada do Google.", who: "Desenvolvedor", effort: "Baixa" });

  // ---------- On-page ----------
  for (const p of pages) {
    const where = path(p.url);
    if (!p.title) add({ cat: "SEO On-Page", prio: "CRÍTICA", page: where, problem: "Página sem title", evidence: "<title> ausente", fix: "Escrever um title único com a palavra-chave principal e a marca.", example: `<title>Serviço principal em Cidade | ${company}</title>`, who: "Redator / SEO", effort: "Baixa" });
    else if (p.titleLength < 30 || p.titleLength > 65)
      add({ cat: "SEO On-Page", prio: "MÉDIA", page: where, problem: p.titleLength < 30 ? "Title curto demais" : "Title longo demais (cortado no Google)", evidence: `${quote(p.title)} (${p.titleLength} caracteres)`, fix: "Deixar entre 30 e 60 caracteres, com a palavra-chave no início e a marca no fim.", who: "Redator / SEO", effort: "Baixa" });
    if (!p.metaDescription) add({ cat: "SEO On-Page", prio: "ALTA", page: where, problem: "Sem meta description", evidence: "<meta name=\"description\"> ausente", fix: "Escrever uma descrição de 120 a 155 caracteres com benefício e chamada para ação.", example: `<meta name="description" content="${company}: [serviço] em [cidade] com [diferencial]. Agende pelo WhatsApp.">`, who: "Redator / SEO", effort: "Baixa" });
    else if (p.metaDescriptionLength < 70 || p.metaDescriptionLength > 160)
      add({ cat: "SEO On-Page", prio: "BAIXA", page: where, problem: p.metaDescriptionLength < 70 ? "Meta description curta" : "Meta description longa (cortada no Google)", evidence: `${p.metaDescriptionLength} caracteres`, fix: "Ajustar para 120 a 155 caracteres.", who: "Redator / SEO", effort: "Baixa" });
    if (!p.h1.length) add({ cat: "SEO On-Page", prio: "ALTA", page: where, problem: "Página sem H1", evidence: "Nenhum título <h1>", fix: "Ter um único H1 que diga o assunto da página com a palavra-chave principal.", who: "Desenvolvedor", effort: "Baixa" });
    else if (p.h1.length > 1) add({ cat: "SEO On-Page", prio: "MÉDIA", page: where, problem: `${p.h1.length} títulos H1 na mesma página`, evidence: p.h1.slice(0, 3).map((h) => quote(h)).join(" · "), fix: "Manter um H1 e passar os outros para H2.", who: "Desenvolvedor", effort: "Baixa" });
    const noAlt = p.images.withoutAlt + p.images.emptyAlt;
    if (noAlt >= 2 || (noAlt && p.images.total <= 3))
      add({ cat: "SEO On-Page", prio: "MÉDIA", page: where, problem: "Imagens sem texto alternativo", evidence: `${noAlt} de ${p.images.total} imagens; ex.: ${p.images.examplesWithoutAlt.slice(0, 3).map(path).join(", ")}`, fix: "Descrever cada imagem relevante no atributo alt (imagens decorativas podem ficar com alt vazio).", example: '<img src="..." alt="Aula de musculação com acompanhamento de professor">', who: "Redator / SEO", effort: "Baixa" });
    if (p.wordCount < 300)
      add({ cat: "Conteúdo", prio: p === home ? "MÉDIA" : "BAIXA", page: where, problem: "Pouco texto na página", evidence: `cerca de ${p.wordCount} palavras`, fix: "Explicar melhor o serviço: para quem é, como funciona, diferenciais, preços ou condições, perguntas frequentes.", who: "Redator / SEO", effort: "Média" });
  }
  const dupes = (key: "title" | "metaDescription") => {
    const m = new Map<string, string[]>();
    for (const p of pages) if (p[key]) m.set(p[key]!, [...(m.get(p[key]!) ?? []), path(p.url)]);
    return [...m.entries()].filter(([, v]) => v.length > 1);
  };
  for (const [t, ps] of dupes("title")) add({ cat: "SEO On-Page", prio: "ALTA", page: ps.join(", "), problem: "Title repetido em várias páginas", evidence: quote(t), fix: "Cada página precisa de um title próprio, descrevendo o seu assunto.", who: "Redator / SEO", effort: "Baixa" });
  for (const [, ps] of dupes("metaDescription")) add({ cat: "SEO On-Page", prio: "MÉDIA", page: ps.join(", "), problem: "Meta description repetida em várias páginas", evidence: `${ps.length} páginas com o mesmo texto`, fix: "Escrever uma descrição própria por página.", who: "Redator / SEO", effort: "Baixa" });
  if (!home.openGraph["og:title"] || !home.openGraph["og:image"])
    add({ cat: "SEO On-Page", prio: "BAIXA", page: "/", problem: "Tags Open Graph incompletas", evidence: `og:title ${home.openGraph["og:title"] ? "ok" : "ausente"}, og:image ${home.openGraph["og:image"] ? "ok" : "ausente"}`, fix: "Definir título, descrição e imagem para compartilhamento no WhatsApp e redes sociais.", example: `<meta property="og:title" content="${esc(home.title ?? company)}">\n<meta property="og:image" content="${new URL(ev.urlFinal).origin}/imagem-1200x630.jpg">`, who: "Desenvolvedor", effort: "Baixa" });
  if (home.h2.length < 2) add({ cat: "Conteúdo", prio: "BAIXA", page: "/", problem: "Página inicial com poucos subtítulos", evidence: `${home.h2.length} H2`, fix: "Organizar a home em seções com H2 (serviços, diferenciais, depoimentos, localização, perguntas).", who: "Redator / SEO", effort: "Média" });
  if (pages.length <= 2 && ev.sitemap.totalUrls <= 3)
    add({ cat: "Conteúdo", prio: "MÉDIA", page: "site", problem: "Site com poucas páginas", evidence: `${Math.max(pages.length, ev.sitemap.totalUrls)} página(s) encontradas`, fix: "Criar uma página por serviço ou produto principal e uma de perguntas frequentes; cada uma pode ranquear para buscas diferentes.", who: "Redator / SEO", effort: "Alta" });

  // ---------- Performance ----------
  const perf = (s: PSI, label: string, strong: boolean) => {
    const n = s.notas?.performance;
    if (n === null || n === undefined) return;
    if (n < 50) add({ cat: "Performance", prio: strong ? "CRÍTICA" : "ALTA", page: "/", problem: `Desempenho ruim no ${label}`, evidence: `PageSpeed ${n}/100 (${label})`, fix: "Atacar as oportunidades listadas na análise de performance: imagens, scripts e tempo do servidor.", who: "Desenvolvedor", effort: "Média" });
    else if (n < 90) add({ cat: "Performance", prio: strong ? "ALTA" : "MÉDIA", page: "/", problem: `Desempenho a melhorar no ${label}`, evidence: `PageSpeed ${n}/100 (${label})`, fix: "Seguir as oportunidades do PageSpeed listadas abaixo.", who: "Desenvolvedor", effort: "Média" });
  };
  perf(mobile, "celular", true);
  perf(desktop, "computador", false);
  const field = mobile.dadosReaisDaPagina ?? mobile.dadosReaisDoDominio;
  if (field) {
    const lcp = field["LCP (ms)"];
    const inp = field["INP (ms)"];
    const cls = field["CLS (x100)"];
    if (lcp && lcp.p75 > 2500) add({ cat: "Performance", prio: "ALTA", page: "/", problem: "LCP lento para visitantes reais (Core Web Vitals)", evidence: `LCP p75 ${(lcp.p75 / 1000).toFixed(1)} s no celular (bom: até 2,5 s)`, fix: "Otimizar a imagem principal (WebP/AVIF, tamanho certo, preload) e reduzir CSS/JS que bloqueiam a renderização.", example: '<link rel="preload" as="image" href="/imagem-principal.webp" fetchpriority="high">', who: "Desenvolvedor", effort: "Média" });
    if (inp && inp.p75 > 200) add({ cat: "Performance", prio: "ALTA", page: "/", problem: "INP alto: o site demora a responder ao toque", evidence: `INP p75 ${inp.p75} ms (bom: até 200 ms)`, fix: "Reduzir JavaScript, adiar scripts de terceiros e dividir tarefas longas.", who: "Desenvolvedor", effort: "Alta" });
    if (cls && cls.p75 > 10) add({ cat: "Performance", prio: "ALTA", page: "/", problem: "Layout muda de lugar ao carregar (CLS)", evidence: `CLS p75 ${(cls.p75 / 100).toFixed(2)} (bom: até 0,10)`, fix: "Definir largura e altura de imagens, banners e iframes; reservar espaço para anúncios e fontes.", who: "Desenvolvedor", effort: "Média" });
  }
  if (home.responseMs > 800)
    add({ cat: "Performance", prio: home.responseMs > 1800 ? "ALTA" : "MÉDIA", page: "/", problem: "Servidor demora a responder", evidence: `${(home.responseMs / 1000).toFixed(1)} s até a resposta (medido do servidor da Central)`, fix: "Ativar cache de página, CDN e revisar a hospedagem e plugins.", who: "Desenvolvedor", effort: "Média" });
  if (!headers["content-encoding"])
    add({ cat: "Performance", prio: "ALTA", page: "/", problem: "HTML sem compressão", evidence: "Cabeçalho Content-Encoding ausente", fix: "Ativar compressão Brotli ou Gzip no servidor.", who: "Desenvolvedor", effort: "Baixa" });
  const formats = pages.reduce<Record<string, number>>((acc, p) => {
    for (const [k, v] of Object.entries(p.images.formats)) acc[k] = (acc[k] ?? 0) + v;
    return acc;
  }, {});
  const legacy = (formats.jpg ?? 0) + (formats.png ?? 0) + (formats.gif ?? 0);
  const modern = Object.entries(formats).filter(([k]) => /webp|avif/.test(k)).reduce((a, [, v]) => a + v, 0);
  if (legacy >= 3 && modern < legacy / 2)
    add({ cat: "Performance", prio: "MÉDIA", page: "imagens", problem: "Imagens em formatos antigos (JPG/PNG)", evidence: `${legacy} JPG/PNG/GIF e ${modern} WebP/AVIF nas páginas lidas`, fix: "Converter para WebP ou AVIF e servir no tamanho exibido.", example: '<picture>\n  <source srcset="foto.avif" type="image/avif">\n  <img src="foto.webp" alt="..." width="800" height="600" loading="lazy">\n</picture>', who: "Desenvolvedor", effort: "Média" });
  if (home.images.total > 6 && home.images.lazy < home.images.total / 3)
    add({ cat: "Performance", prio: "BAIXA", page: "/", problem: "Imagens sem carregamento sob demanda", evidence: `${home.images.lazy} de ${home.images.total} imagens com lazy loading`, fix: "Usar loading=\"lazy\" nas imagens abaixo da primeira tela.", who: "Desenvolvedor", effort: "Baixa" });
  if (home.images.withoutSize > 3)
    add({ cat: "Performance", prio: "BAIXA", page: "/", problem: "Imagens sem largura e altura definidas", evidence: `${home.images.withoutSize} imagens`, fix: "Informar width e height para evitar mudanças de layout.", who: "Desenvolvedor", effort: "Baixa" });
  if (home.scripts.thirdPartyHosts.length > 8)
    add({ cat: "Performance", prio: "MÉDIA", page: "/", problem: "Muitos scripts de terceiros", evidence: `${home.scripts.thirdPartyHosts.length} domínios: ${home.scripts.thirdPartyHosts.slice(0, 6).join(", ")}…`, fix: "Remover o que não é usado e carregar o resto com defer ou via Tag Manager após a interação.", who: "Desenvolvedor", effort: "Média" });

  // ---------- UX, conversão, local, mensuração, GEO ----------
  const all = (k: "whatsapp" | "tel" | "mailto") => [...new Set(pages.flatMap((p) => p.links[k]))];
  const whatsapp = all("whatsapp");
  const tel = all("tel");
  const forms = pages.reduce((a, p) => a + p.forms.count, 0);
  if (!home.viewport) add({ cat: "Experiência do usuário", prio: "CRÍTICA", page: "/", problem: "Sem meta viewport: o site não se adapta ao celular", evidence: "<meta name=\"viewport\"> ausente", fix: "Adicionar a meta viewport e revisar o layout responsivo.", example: '<meta name="viewport" content="width=device-width, initial-scale=1">', who: "Desenvolvedor", effort: "Baixa" });
  const a11y = mobile.notas?.acessibilidade;
  if (typeof a11y === "number" && a11y < 85)
    add({ cat: "Experiência do usuário", prio: a11y < 70 ? "ALTA" : "MÉDIA", page: "/", problem: "Problemas de acessibilidade", evidence: `PageSpeed acessibilidade ${a11y}/100${mobile.acessibilidadeReprovada?.length ? `: ${mobile.acessibilidadeReprovada.slice(0, 3).join("; ")}` : ""}`, fix: "Corrigir contraste, rótulos de botões e campos e ordem dos títulos.", who: "Designer", effort: "Média" });
  if (!whatsapp.length && !tel.length)
    add({ cat: "Conversões", prio: "ALTA", page: "/", problem: "Sem botão de WhatsApp ou telefone clicável", evidence: "Nenhum link wa.me, api.whatsapp ou tel: nas páginas lidas", fix: "Colocar botão de WhatsApp fixo e telefone clicável no topo e no rodapé.", example: '<a href="https://wa.me/55DDDNUMERO?text=Olá! Vim pelo site" class="btn-whatsapp">Fale no WhatsApp</a>', who: "Desenvolvedor", effort: "Baixa" });
  else if (!whatsapp.length)
    add({ cat: "Conversões", prio: "MÉDIA", page: "/", problem: "Sem botão de WhatsApp", evidence: "Há telefone, mas nenhum link de WhatsApp", fix: "Adicionar um botão de WhatsApp com mensagem pronta.", who: "Desenvolvedor", effort: "Baixa" });
  if (!forms)
    add({ cat: "Conversões", prio: "MÉDIA", page: "site", problem: "Nenhum formulário de contato ou captação", evidence: "Nenhum <form> nas páginas lidas", fix: "Oferecer um formulário curto (nome, WhatsApp, interesse) para quem não quer chamar na hora.", who: "Desenvolvedor", effort: "Baixa" });
  const hasLocal = ldTypes.some((t) => LOCAL_TYPES.test(t));
  if (!hasLocal)
    add({ cat: "SEO local", prio: "MÉDIA", page: "/", problem: "Sem dados estruturados de empresa local", evidence: ldTypes.length ? `Tipos encontrados: ${ldTypes.join(", ")}` : "Nenhum JSON-LD", fix: "Marcar nome, endereço, telefone, horário e área atendida com LocalBusiness (ou o tipo mais específico).", example: schemaExample(company, ev.urlFinal, home), who: "Desenvolvedor", effort: "Baixa" });
  if (!tel.length) add({ cat: "SEO local", prio: "BAIXA", page: "/", problem: "Telefone não aparece como link", evidence: "Nenhum link tel:", fix: "Exibir o telefone igual ao do Perfil da Empresa no Google, clicável.", example: '<a href="tel:+55DDDNUMERO">(DDD) NÚMERO</a>', who: "Desenvolvedor", effort: "Baixa" });
  const trackers = [...new Set(pages.flatMap((p) => p.trackers))];
  const hasGa = trackers.some((t) => /GA4|Tag Manager/.test(t));
  if (!hasGa)
    add({ cat: "Experiência do usuário", prio: "ALTA", page: "site", problem: "Sem Google Analytics 4 nem Tag Manager", evidence: trackers.length ? `Encontrado: ${trackers.join(", ")}` : "Nenhuma ferramenta de medição encontrada", fix: "Instalar GA4 (de preferência via Google Tag Manager) e marcar cliques no WhatsApp e envios de formulário como conversões.", who: "Marketing", effort: "Baixa" });
  if (trackers.some((t) => /Universal Analytics/.test(t)))
    add({ cat: "Experiência do usuário", prio: "MÉDIA", page: "site", problem: "Código antigo do Universal Analytics", evidence: "UA- encontrado no HTML (o UA parou de coletar dados em 2023)", fix: "Remover o código UA e manter só o GA4.", who: "Marketing", effort: "Baixa" });
  if (!ldTypes.some((t) => /FAQPage/i.test(t)))
    add({ cat: "GEO e AEO", prio: "BAIXA", page: "site", problem: "Sem seção de perguntas frequentes marcada", evidence: "Nenhum FAQPage nos dados estruturados", fix: "Criar perguntas e respostas diretas sobre o serviço (preço, horário, como funciona) e marcar com FAQPage; isso ajuda Google e assistentes de IA a citar o site.", who: "Redator / SEO", effort: "Média" });
  if (!ldTypes.some((t) => /Organization|LocalBusiness/i.test(t) || LOCAL_TYPES.test(t)))
    add({ cat: "GEO e AEO", prio: "MÉDIA", page: "/", problem: "Empresa não identificada como entidade", evidence: "Sem Organization ou LocalBusiness no JSON-LD", fix: "Declarar a empresa com nome, logo, redes sociais (sameAs) e contato, para buscadores e IAs reconhecerem a marca.", who: "Desenvolvedor", effort: "Baixa" });

  // ---------- Notas ----------
  const categories = (Object.keys(WEIGHTS) as (Cat | "Autoridade digital")[]).map((name) => {
    const max = WEIGHTS[name];
    if (name === "Autoridade digital") return { name, score: null, max, justification: "Backlinks e menções dependem de ferramentas pagas ou de pesquisa na web; use o relatório com IA." };
    if (name === "Performance" && mobile.notas?.performance == null && desktop.notas?.performance == null)
      return { name, score: null, max, justification: `PageSpeed indisponível nesta coleta (${mobile.error ?? desktop.error ?? "sem resposta"}), por isso sem nota; os demais sinais estão na análise de performance.` };
    const mine = f.filter((x) => x.cat === name);
    // O mesmo problema em várias páginas pesa mais, mas não conta como problemas separados.
    const groups = new Map<string, { prio: Prio; n: number }>();
    for (const x of mine) {
      const g = groups.get(x.problem);
      groups.set(x.problem, { prio: g && ORDER.indexOf(g.prio) < ORDER.indexOf(x.prio) ? g.prio : x.prio, n: (g?.n ?? 0) + 1 });
    }
    const penalty = [...groups.values()].reduce((a, g) => a + PENALTY[g.prio] * Math.min(2, 1 + 0.15 * (g.n - 1)), 0);
    let score = max * Math.max(0, 1 - penalty);
    if (name === "Performance" && (mobile.notas?.performance != null || desktop.notas?.performance != null)) {
      const m = mobile.notas?.performance ?? desktop.notas?.performance!;
      const d = desktop.notas?.performance ?? m;
      const fromPsi = (max * (m * 0.65 + d * 0.35)) / 100;
      score = Math.min(score, fromPsi + max * 0.1);
    }
    score = Math.round(score * 10) / 10;
    const counts = ORDER.map((p) => [p, mine.filter((x) => x.prio === p).length] as const).filter(([, n]) => n);
    const justification = mine.length ? `${counts.map(([p, n]) => `${n} ${p.toLowerCase()}`).join(", ")}: ${[...groups.keys()].slice(0, 2).map((t) => t.charAt(0).toLowerCase() + t.slice(1)).join("; ")}.` : "Nenhum problema encontrado nas verificações automáticas.";
    return { name, score, max, justification };
  });
  const verifiable = categories.filter((c) => c.score !== null);
  const total = Math.round((verifiable.reduce((a, c) => a + c.score!, 0) / verifiable.reduce((a, c) => a + c.max, 0)) * 100);
  const classification = total < 40 ? "Crítico" : total < 60 ? "Insatisfatório" : total < 75 ? "Regular" : total < 90 ? "Bom" : "Excelente";
  const psiMissing = !!mobile.error || !!desktop.error;
  const coverage = `Verificações automáticas em ${pages.length} página(s). Autoridade digital não verificada${psiMissing ? "; PageSpeed indisponível em parte ou em toda a coleta" : ""}; nota total proporcional aos ${verifiable.reduce((a, c) => a + c.max, 0)} pontos verificáveis.`;

  // ---------- Texto ----------
  const sorted = [...f].sort((a, b) => ORDER.indexOf(a.prio) - ORDER.indexOf(b.prio));
  const critical = sorted.filter((x) => x.prio === "CRÍTICA" || x.prio === "ALTA");
  const strengths: string[] = [];
  if (ev.https) strengths.push("Site em HTTPS.");
  if (sitemapOk) strengths.push(`Sitemap XML publicado (${ev.sitemap.totalUrls} URLs).`);
  if (home.title && home.titleLength >= 30 && home.titleLength <= 65) strengths.push(`Title da home bem dimensionado: ${quote(home.title)}.`);
  if (home.metaDescription) strengths.push("Página inicial com meta description.");
  if (home.h1.length === 1) strengths.push(`H1 único na home: ${quote(home.h1[0])}.`);
  if (whatsapp.length) strengths.push("Botão de WhatsApp presente.");
  if (hasGa) strengths.push(`Medição instalada: ${trackers.filter((t) => /GA4|Tag Manager|Pixel/.test(t)).join(", ")}.`);
  if (ldTypes.length) strengths.push(`Dados estruturados: ${ldTypes.slice(0, 6).join(", ")}.`);
  if ((mobile.notas?.performance ?? 0) >= 90) strengths.push(`Boa performance no celular (${mobile.notas!.performance}/100).`);
  if (!ev.links.quebrados.length && ev.links.verificados) strengths.push(`Nenhum link interno quebrado entre ${ev.links.verificados} verificados.`);

  const L: string[] = [];
  L.push("## 1. Identificação da empresa");
  L.push(`- **Empresa:** ${company}`, `- **Site:** ${ev.urlFinal}`, `- **Data da coleta:** ${new Date(ev.coletadoEm).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}`);
  if (home.metaDescription) L.push(`- **Como o site se apresenta:** ${home.metaDescription}`);
  L.push("", "> Relatório automático (grátis): regras fixas aplicadas aos dados coletados do site. Concorrentes, palavras-chave, textos sugeridos e estratégia estão no relatório completo com IA.");
  L.push("", "## 2. Resumo executivo");
  L.push(`Nota **${total}/100 (${classification})** nas verificações automáticas. Foram encontrados **${f.length} pontos de melhoria**: ${ORDER.map((p) => `${f.filter((x) => x.prio === p).length} ${p.toLowerCase()}`).join(", ")}.`);
  if (critical.length) L.push("", "Prioridades:", ...critical.slice(0, 5).map((x) => `- **${x.problem}** (${x.page}): ${x.fix}`));
  L.push("", "## 3. Pontos fortes");
  L.push(...(strengths.length ? strengths.map((s) => `- ${s}`) : ["- Nenhum ponto forte claro nas verificações automáticas."]));
  L.push("", "## 4. Problemas críticos e de alta prioridade");
  if (!critical.length) L.push("Nenhum problema crítico ou de alta prioridade encontrado.");
  for (const x of critical) {
    L.push("", `### ${x.prio}: ${x.problem}`, `- **Onde:** ${x.page}`, `- **Evidência:** ${x.evidence}`, `- **Como corrigir:** ${x.fix}`);
    if (x.example) L.push("", "```html", x.example, "```");
  }
  L.push("", "## 5. Auditoria técnica");
  L.push("| Item | Situação |", "|---|---|");
  L.push(`| HTTPS | ${ev.https ? "ok" : "**não**"} |`);
  for (const v of ev.variacoesDeEndereco) L.push(`| ${esc(v.url)} | ${v.redirects.length ? esc(v.redirects.join(" · ")) : v.error ? `erro: ${esc(v.error)}` : `abre direto (${v.status})`} |`);
  L.push(`| robots.txt | ${ev.robots.status === 200 ? "encontrado" : `não encontrado (${ev.robots.status || ev.robots.error})`}${ev.robots.blocksAll ? ", **bloqueia tudo**" : ""} |`);
  L.push(`| Sitemap | ${sitemapOk ? `${ev.sitemap.totalUrls} URLs (${ev.sitemap.files.filter((s) => s.entries).map((s) => path(s.url)).join(", ")})` : "não encontrado"} |`);
  L.push(`| Links internos verificados | ${ev.links.verificados} de ${ev.links.internosEncontrados}; ${ev.links.quebrados.length} quebrados, ${ev.links.redirecionados.length} redirecionados${ev.links.semResposta?.length ? `, ${ev.links.semResposta.length} sem resposta (não verificados)` : ""} |`);
  L.push(`| Página inexistente | responde ${ev.respostaParaPaginaInexistente.status || "erro"} |`);
  L.push(`| Dados estruturados | ${ldTypes.length ? esc(ldTypes.join(", ")) : "nenhum"} |`);
  L.push(`| Idioma / viewport | ${home.lang ?? "sem lang"} / ${home.viewport ? "ok" : "**ausente**"} |`);
  L.push(`| Servidor | ${esc(headers.server ?? "não informado")}${headers["x-powered-by"] ? ` (${esc(headers["x-powered-by"])})` : ""}${home.generator ? `, ${esc(home.generator)}` : ""} |`);
  L.push("", "## 6. Análise de performance");
  for (const [label, s] of [["Celular", mobile], ["Computador", desktop]] as const) {
    L.push("", `### ${label}`);
    if (s.error) {
      L.push(`PageSpeed indisponível: ${s.error}.`);
      continue;
    }
    const n = s.notas ?? {};
    L.push(`Notas do PageSpeed: performance **${n.performance ?? "–"}**, SEO ${n.seo ?? "–"}, acessibilidade ${n.acessibilidade ?? "–"}, boas práticas ${n.boasPraticas ?? "–"}.`);
    const fd = s.dadosReaisDaPagina ?? s.dadosReaisDoDominio;
    if (fd) L.push("", `Dados de visitantes reais (Chrome, p75)${s.dadosReaisDaPagina ? "" : " do domínio"}: ${Object.entries(fd).filter(([k]) => k !== "overall").map(([k, v]: [string, any]) => `${k.replace(" (x100)", "")} ${k.includes("CLS") ? (v.p75 / 100).toFixed(2) : v.p75} (${v.categoria})`).join(", ")}.`);
    else L.push("", "Sem dados de visitantes reais (o site tem pouco tráfego no Chrome); valem as medições de laboratório.");
    if (s.laboratorio && Object.keys(s.laboratorio).length) L.push("", `Laboratório: ${Object.entries(s.laboratorio).map(([k, v]) => `${k} ${v}`).join(", ")}.`);
    if (s.oportunidades?.length) L.push("", "| Oportunidade | Economia estimada |", "|---|---|", ...s.oportunidades.map((o) => `| ${esc(o.problema)} | ${esc(o.economia ?? "–")} |`));
    if (s.terceiros?.length) L.push("", `Terceiros que mais pesam: ${s.terceiros.map((t) => `${t.entidade} (${t.kb} KB, ${t.bloqueioMs} ms de bloqueio)`).join(", ")}.`);
  }
  L.push("", `Resposta do servidor para a home: ${(home.responseMs / 1000).toFixed(2)} s; compressão: ${headers["content-encoding"] ?? "nenhuma"}; cache: ${headers["cache-control"] ?? "não definido"}.`);
  L.push("", "## 7. Análise de SEO On-Page");
  L.push("| Página | Title | Description | H1 | Imagens sem alt | Palavras |", "|---|---|---|---|---|---|");
  for (const p of pages)
    L.push(`| ${esc(path(p.url))} | ${p.title ? `${esc(p.title)} (${p.titleLength})` : "**ausente**"} | ${p.metaDescription ? `${p.metaDescriptionLength} caracteres` : "**ausente**"} | ${p.h1.length ? esc(p.h1[0]) + (p.h1.length > 1 ? ` (+${p.h1.length - 1})` : "") : "**ausente**"} | ${p.images.withoutAlt + p.images.emptyAlt}/${p.images.total} | ${p.wordCount} |`);
  L.push("", "## 8. Experiência do usuário, conversão e mensuração");
  L.push(`- **WhatsApp:** ${whatsapp.length ? "sim" : "não encontrado"}; **telefone clicável:** ${tel.length ? tel.join(", ") : "não"}; **e-mail:** ${all("mailto").join(", ") || "não"}; **formulários:** ${forms}.`);
  L.push(`- **Ferramentas de medição encontradas no código:** ${trackers.length ? trackers.join(", ") : "nenhuma"}. A presença do código não garante que os eventos de conversão estejam configurados; confira no GA4 em Administrador → Eventos.`);
  L.push(`- **Redes e sites externos linkados:** ${home.links.externalHosts.slice(0, 10).join(", ") || "nenhum"}.`);
  L.push("", "## 9. Matriz de melhorias");
  L.push("| Prioridade | Página | Problema | Solução | Responsável | Dificuldade |", "|---|---|---|---|---|---|");
  for (const x of sorted) L.push(`| ${x.prio} | ${esc(x.page)} | ${esc(x.problem)} | ${esc(x.fix)} | ${x.who} | ${x.effort} |`);
  L.push("", "## 10. Plano de ação");
  const plan: [string, Prio[]][] = [["Primeiros 7 dias", ["CRÍTICA"]], ["Até 15 dias", ["ALTA"]], ["Até 30 dias", ["MÉDIA"]], ["Até 90 dias", ["BAIXA"]]];
  for (const [label, prios] of plan) {
    const items = sorted.filter((x) => prios.includes(x.prio));
    L.push("", `### ${label}`, ...(items.length ? items.map((x) => `- ${x.problem} (${x.page})`) : ["- Nada pendente nesta faixa."]));
  }
  L.push("", "## 11. Indicadores para acompanhar todo mês");
  L.push("- Cliques e impressões orgânicas, posição média e páginas que mais crescem (Google Search Console).", "- Usuários orgânicos e conversões: cliques no WhatsApp, ligações e formulários (GA4).", "- Nota de performance no celular e Core Web Vitals (PageSpeed).", "- Avaliações novas e nota no Perfil da Empresa no Google.");
  L.push("", "## 12. Páginas analisadas e limitações");
  L.push(...pages.map((p) => `- ${p.url}`));
  L.push("", "Este relatório não pesquisa concorrentes, palavras-chave, backlinks, Perfil da Empresa no Google nem avaliações, e não escreve textos sob medida. Para isso, use **Completar com IA**.");
  return { report: L.join("\n"), scores: { total, classification, company, categories, coverage } };
}

function schemaExample(company: string, url: string, home: PageFacts) {
  const json = {
    "@context": "https://schema.org",
    "@type": "LocalBusiness",
    name: company,
    url,
    telephone: home.links.tel[0] ?? "+55-DDD-NUMERO",
    address: { "@type": "PostalAddress", streetAddress: "Rua, número", addressLocality: "Cidade", addressRegion: "UF", postalCode: "00000-000", addressCountry: "BR" },
    openingHours: "Mo-Fr 06:00-22:00",
    sameAs: home.links.externalHosts.filter((h) => /instagram|facebook|youtube|linkedin|tiktok/.test(h)).map((h) => `https://${h}/...`),
  };
  return `<script type="application/ld+json">\n${JSON.stringify(json, null, 2)}\n</script>`;
}

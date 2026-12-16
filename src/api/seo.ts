import { and, desc, eq } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { seoAudits } from "../db/schema";
import { AUDIT_TIMEOUT, normalizeUrl, runAiAnalysis, runAudit, SeoError, seoEnabled } from "../integrations/seo";
import { newId } from "../lib/crypto";
import type { AppEnv, RequestContext } from "./context";
import { notFound, parseBody, serialize, ValidationError } from "./helpers";

const createBody = z.strictObject({ url: z.string().trim().min(3, "cole o link do site").max(2000) });

type Audit = typeof seoAudits.$inferSelect;

function view(a: Audit, full = true) {
  // Servidor reiniciado no meio: a auditoria não vai mais terminar.
  const stale = (a.status === "collecting" || a.status === "analyzing") && a.updatedAt < Date.now() - AUDIT_TIMEOUT;
  const aiStale = a.aiStatus === "analyzing" && a.updatedAt < Date.now() - AUDIT_TIMEOUT;
  return serialize({
    id: a.id,
    url: a.url,
    title: a.title,
    status: stale ? "failed" : a.status,
    error: stale ? "a auditoria não terminou; tente de novo" : a.error,
    score: a.score,
    classification: a.scores?.classification ?? null,
    aiStatus: aiStale ? "failed" : a.aiStatus,
    aiError: aiStale ? "a análise com IA não terminou; tente de novo" : a.aiError,
    aiScore: a.aiScores?.total ?? null,
    aiClassification: a.aiScores?.classification ?? null,
    ...(full && { report: a.report, scores: a.scores, aiReport: a.aiReport, aiScores: a.aiScores, evidence: a.evidence }),
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  });
}

async function getAudit(ctx: RequestContext, id: string) {
  const a = await ctx.db.query.seoAudits.findFirst({ where: and(eq(seoAudits.id, id), eq(seoAudits.workspaceId, ctx.workspaceId)) });
  return a ?? notFound();
}

const OFF = { error: "o relatório com IA não está ligado: falta a chave ANTHROPIC_API_KEY no servidor" };

export function registerSeo(api: Hono<AppEnv>) {
  api.get("/seo", async (c) => {
    const ctx = c.get("ctx");
    const rows = await ctx.db
      .select({
        id: seoAudits.id,
        url: seoAudits.url,
        title: seoAudits.title,
        status: seoAudits.status,
        error: seoAudits.error,
        score: seoAudits.score,
        scores: seoAudits.scores,
        aiStatus: seoAudits.aiStatus,
        aiScores: seoAudits.aiScores,
        aiError: seoAudits.aiError,
        createdAt: seoAudits.createdAt,
        updatedAt: seoAudits.updatedAt,
      })
      .from(seoAudits)
      .where(eq(seoAudits.workspaceId, ctx.workspaceId))
      .orderBy(desc(seoAudits.createdAt))
      .limit(50);
    return c.json({ enabled: seoEnabled(c.env), pageSpeedKey: !!c.env.PAGESPEED_API_KEY, audits: rows.map((r) => view(r as Audit, false)) });
  });

  /** Recebe a URL e começa a auditoria em segundo plano; a tela acompanha pelo GET da auditoria. */
  api.post("/seo/audits", async (c) => {
    const ctx = c.get("ctx");
    const body = await parseBody(c, createBody);
    let url: string;
    try {
      url = normalizeUrl(body.url);
    } catch (e) {
      if (e instanceof SeoError) throw new ValidationError([{ path: "url", message: e.message }]);
      throw e;
    }
    const id = newId();
    await ctx.db.insert(seoAudits).values({ id, workspaceId: ctx.workspaceId, userId: ctx.userId, url, title: new URL(url).hostname.replace(/^www\./, "") });
    c.executionCtx.waitUntil(runAudit({ db: ctx.db, env: c.env }, id));
    return c.json(view(await getAudit(ctx, id)), 202);
  });

  api.get("/seo/audits/:id", async (c) => c.json(view(await getAudit(c.get("ctx"), c.req.param("id")))));

  /** Repete a auditoria que falhou. Com a coleta já feita, só refaz o relatório automático. */
  api.post("/seo/audits/:id/retry", async (c) => {
    const ctx = c.get("ctx");
    const audit = await getAudit(ctx, c.req.param("id"));
    if (view(audit).status !== "failed") return c.json({ error: "esta auditoria não falhou" }, 409);
    await ctx.db.update(seoAudits).set({ status: "collecting", error: null, updatedAt: Date.now() }).where(eq(seoAudits.id, audit.id));
    c.executionCtx.waitUntil(runAudit({ db: ctx.db, env: c.env }, audit.id));
    return c.json(view(await getAudit(ctx, audit.id)), 202);
  });

  /** Pede o relatório completo à IA (cobrado na API da Anthropic). Também serve para tentar de novo. */
  api.post("/seo/audits/:id/ai", async (c) => {
    const ctx = c.get("ctx");
    if (!seoEnabled(c.env)) return c.json(OFF, 409);
    const audit = await getAudit(ctx, c.req.param("id"));
    const v = view(audit);
    if (v.status !== "ready" || !audit.evidence) return c.json({ error: "espere a coleta do site terminar" }, 409);
    if (v.aiStatus === "analyzing") return c.json({ error: "a análise com IA já está em andamento" }, 409);
    await ctx.db.update(seoAudits).set({ aiStatus: "analyzing", aiError: null, updatedAt: Date.now() }).where(eq(seoAudits.id, audit.id));
    c.executionCtx.waitUntil(runAiAnalysis({ db: ctx.db, env: c.env }, audit.id));
    return c.json(view(await getAudit(ctx, audit.id)), 202);
  });

  api.delete("/seo/audits/:id", async (c) => {
    const ctx = c.get("ctx");
    const audit = await getAudit(ctx, c.req.param("id"));
    await ctx.db.delete(seoAudits).where(and(eq(seoAudits.id, audit.id), eq(seoAudits.workspaceId, ctx.workspaceId)));
    return c.body(null, 204);
  });
}

import { and, asc, eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { attachments, boardNotes, events, noteColors, noteColumns, projects } from "../db/schema";
import { newId } from "../lib/crypto";
import type { AppEnv, RequestContext } from "./context";
import { auditInsert, ensureRef, likePattern, notFound, parseBody, serialize } from "./helpers";

/** Colunas criadas na primeira vez que alguém abre o quadro. Dá para renomear, apagar e criar outras. */
export const DEFAULT_NOTE_COLUMNS = ["Entrada", "Projetos", "Reuniões", "Arquivadas"];

const position = z.number().finite();

const columnCreate = z.strictObject({ title: z.string().trim().min(1, "dê um nome à coluna").max(60), position: position.optional() });
const columnUpdate = z.strictObject({ title: z.string().trim().min(1, "dê um nome à coluna").max(60).optional(), position: position.optional() });

const noteFields = {
  title: z.string().trim().min(1, "dê um título à anotação").max(200),
  body: z.string().max(50_000).nullable().optional(),
  color: z.enum(noteColors).optional(),
  projectId: z.string().min(1).nullable().optional(),
  eventId: z.string().min(1).nullable().optional(),
  position: position.optional(),
};
const noteCreate = z.strictObject({ columnId: z.string().min(1), ...noteFields });
const noteUpdate = z.strictObject({ columnId: z.string().min(1).optional(), ...noteFields, title: noteFields.title.optional() });

async function getColumn(ctx: RequestContext, id: string) {
  const row = await ctx.db.query.noteColumns.findFirst({ where: and(eq(noteColumns.id, id), eq(noteColumns.workspaceId, ctx.workspaceId)) });
  return row ?? notFound();
}

async function getNote(ctx: RequestContext, id: string) {
  const row = await ctx.db.query.boardNotes.findFirst({ where: and(eq(boardNotes.id, id), eq(boardNotes.workspaceId, ctx.workspaceId)) });
  return row ?? notFound();
}

async function ensureColumn(ctx: RequestContext, id: string) {
  await ensureRef(ctx, noteColumns, id, "columnId");
}

/** Próxima posição no fim da coluna (ou do quadro, para colunas). */
async function nextPosition(ctx: RequestContext, columnId?: string) {
  const row = columnId
    ? await ctx.db
        .select({ max: sql<number | null>`max(${boardNotes.position})` })
        .from(boardNotes)
        .where(and(eq(boardNotes.workspaceId, ctx.workspaceId), eq(boardNotes.columnId, columnId)))
        .get()
    : await ctx.db
        .select({ max: sql<number | null>`max(${noteColumns.position})` })
        .from(noteColumns)
        .where(eq(noteColumns.workspaceId, ctx.workspaceId))
        .get();
  return (row?.max ?? 0) + 1;
}

/** Cria as colunas padrão uma única vez. Ids fixos por workspace evitam duplicar em aberturas simultâneas. */
async function ensureDefaultColumns(ctx: RequestContext) {
  const any = await ctx.db.select({ id: noteColumns.id }).from(noteColumns).where(eq(noteColumns.workspaceId, ctx.workspaceId)).limit(1).get();
  if (any) return;
  await ctx.db
    .insert(noteColumns)
    .values(DEFAULT_NOTE_COLUMNS.map((title, i) => ({ id: `${ctx.workspaceId}-notas-${i + 1}`, workspaceId: ctx.workspaceId, title, position: i + 1 })))
    .onConflictDoNothing();
}

function pick(before: Record<string, unknown>, changes: Record<string, unknown>) {
  return Object.fromEntries(Object.keys(changes).filter((k) => k in before).map((k) => [k, before[k]]));
}

export function registerBoardNotes(api: Hono<AppEnv>) {
  /** Quadro inteiro: colunas em ordem e cartões em ordem. Filtros opcionais: q (texto), projeto. */
  api.get("/note-board", async (c) => {
    const ctx = c.get("ctx");
    await ensureDefaultColumns(ctx);
    const q = c.req.query("q")?.trim();
    const projectId = c.req.query("projectId");
    const p = q ? likePattern(q) : null;
    const [columns, notes] = await ctx.db.batch([
      ctx.db.select().from(noteColumns).where(eq(noteColumns.workspaceId, ctx.workspaceId)).orderBy(asc(noteColumns.position), asc(noteColumns.createdAt)),
      ctx.db
        .select()
        .from(boardNotes)
        .where(
          and(
            eq(boardNotes.workspaceId, ctx.workspaceId),
            projectId ? eq(boardNotes.projectId, projectId) : undefined,
            p ? sql`(${boardNotes.title} LIKE ${p} ESCAPE '\\' OR ${boardNotes.body} LIKE ${p} ESCAPE '\\')` : undefined,
          ),
        )
        .orderBy(asc(boardNotes.position), asc(boardNotes.createdAt))
        .limit(2000),
    ]);
    // Quantos anexos cada cartão tem, para mostrar o clipe no quadro.
    const counts = await ctx.db
      .select({ id: attachments.parentId, n: sql<number>`count(*)` })
      .from(attachments)
      .where(and(eq(attachments.workspaceId, ctx.workspaceId), eq(attachments.parentKind, "note")))
      .groupBy(attachments.parentId);
    const byNote = new Map(counts.map((r) => [r.id, Number(r.n)]));
    return c.json({ columns: columns.map(serialize), notes: notes.map((n) => ({ ...serialize(n), attachmentCount: byNote.get(n.id) ?? 0 })) });
  });

  // ---------- Colunas ----------

  api.post("/note-columns", async (c) => {
    const ctx = c.get("ctx");
    const body = await parseBody(c, columnCreate);
    const row = { id: newId(), workspaceId: ctx.workspaceId, title: body.title, position: body.position ?? (await nextPosition(ctx)) };
    await ctx.db.batch([ctx.db.insert(noteColumns).values(row), auditInsert(ctx, "note_column", row.id, "create", null, body)]);
    return c.json(serialize(await getColumn(ctx, row.id)), 201);
  });

  api.patch("/note-columns/:id", async (c) => {
    const ctx = c.get("ctx");
    const before = await getColumn(ctx, c.req.param("id"));
    const body = await parseBody(c, columnUpdate);
    await ctx.db.batch([
      ctx.db
        .update(noteColumns)
        .set({ ...body, updatedAt: Date.now() })
        .where(and(eq(noteColumns.id, before.id), eq(noteColumns.workspaceId, ctx.workspaceId))),
      auditInsert(ctx, "note_column", before.id, "update", pick(before, body), body),
    ]);
    return c.json(serialize(await getColumn(ctx, before.id)));
  });

  /** Só apaga coluna vazia, para ninguém perder anotações sem querer. */
  api.delete("/note-columns/:id", async (c) => {
    const ctx = c.get("ctx");
    const before = await getColumn(ctx, c.req.param("id"));
    const used = await ctx.db.select({ id: boardNotes.id }).from(boardNotes).where(eq(boardNotes.columnId, before.id)).limit(1).get();
    if (used) return c.json({ error: "Mova ou apague as anotações desta coluna antes de excluí-la." }, 409);
    await ctx.db.batch([
      ctx.db.delete(noteColumns).where(and(eq(noteColumns.id, before.id), eq(noteColumns.workspaceId, ctx.workspaceId))),
      auditInsert(ctx, "note_column", before.id, "delete", before, null),
    ]);
    return c.body(null, 204);
  });

  // ---------- Anotações ----------

  api.post("/board-notes", async (c) => {
    const ctx = c.get("ctx");
    const body = await parseBody(c, noteCreate);
    await ensureColumn(ctx, body.columnId);
    await ensureRef(ctx, projects, body.projectId, "projectId");
    await ensureRef(ctx, events, body.eventId, "eventId");
    const row = {
      id: newId(),
      workspaceId: ctx.workspaceId,
      createdBy: ctx.userId,
      ...body,
      position: body.position ?? (await nextPosition(ctx, body.columnId)),
    };
    await ctx.db.batch([ctx.db.insert(boardNotes).values(row), auditInsert(ctx, "board_note", row.id, "create", null, body)]);
    return c.json(serialize(await getNote(ctx, row.id)), 201);
  });

  api.get("/board-notes/:id", async (c) => {
    const ctx = c.get("ctx");
    return c.json(serialize(await getNote(ctx, c.req.param("id"))));
  });

  /** Editar texto e vínculos, ou mover (columnId + position). Sem position ao trocar de coluna, vai para o fim. */
  api.patch("/board-notes/:id", async (c) => {
    const ctx = c.get("ctx");
    const before = await getNote(ctx, c.req.param("id"));
    const body = await parseBody(c, noteUpdate);
    if (body.columnId) await ensureColumn(ctx, body.columnId);
    await ensureRef(ctx, projects, body.projectId, "projectId");
    await ensureRef(ctx, events, body.eventId, "eventId");
    const changes = { ...body };
    if (body.columnId && body.columnId !== before.columnId && body.position === undefined) changes.position = await nextPosition(ctx, body.columnId);
    await ctx.db.batch([
      ctx.db
        .update(boardNotes)
        .set({ ...changes, updatedAt: Date.now() })
        .where(and(eq(boardNotes.id, before.id), eq(boardNotes.workspaceId, ctx.workspaceId))),
      auditInsert(ctx, "board_note", before.id, "update", pick(before, changes), changes),
    ]);
    return c.json(serialize(await getNote(ctx, before.id)));
  });

  api.delete("/board-notes/:id", async (c) => {
    const ctx = c.get("ctx");
    const before = await getNote(ctx, c.req.param("id"));
    await ctx.db.batch([
      // Os arquivos continuam no Drive; só os vínculos saem junto com a anotação.
      ctx.db.delete(attachments).where(and(eq(attachments.workspaceId, ctx.workspaceId), eq(attachments.parentKind, "note"), eq(attachments.parentId, before.id))),
      ctx.db.delete(boardNotes).where(and(eq(boardNotes.id, before.id), eq(boardNotes.workspaceId, ctx.workspaceId))),
      auditInsert(ctx, "board_note", before.id, "delete", before, null),
    ]);
    return c.body(null, 204);
  });
}

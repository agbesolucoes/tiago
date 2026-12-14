import { describe, expect, it } from "vitest";
import { call, json, makeUser } from "./helpers";

describe("quadro de anotações", () => {
  it("cria as colunas padrão na primeira abertura, uma vez só", async () => {
    const u = await makeUser();
    const [a, b] = await Promise.all([json(await call(u, "GET", "/api/note-board")), json(await call(u, "GET", "/api/note-board"))]);
    expect(a.columns.map((c: any) => c.title)).toEqual(["Entrada", "Projetos", "Reuniões", "Arquivadas"]);
    const again = await json(await call(u, "GET", "/api/note-board"));
    expect(again.columns).toHaveLength(4);
    expect(b.notes).toEqual([]);
  });

  it("cria, edita, move entre colunas e apaga anotações", async () => {
    const u = await makeUser();
    const { columns } = await json(await call(u, "GET", "/api/note-board"));
    const [entrada, projetos] = columns;
    const project = await json(await call(u, "POST", "/api/projects", { title: "Reforma" }));
    const ev = await json(await call(u, "POST", "/api/events", { title: "Reunião com arquiteto", startAt: "2026-12-15T14:00", endAt: "2026-12-15T15:00" }));

    const r1 = await call(u, "POST", "/api/board-notes", { columnId: entrada.id, title: "Ideias da reunião", body: "- planta\n- prazos", eventId: ev.id });
    expect(r1.status).toBe(201);
    const n1 = await json(r1);
    const n2 = await json(await call(u, "POST", "/api/board-notes", { columnId: entrada.id, title: "Orçamento", projectId: project.id, color: "yellow" }));
    expect(n2.position).toBeGreaterThan(n1.position);

    // Mover para outra coluna sem posição: vai para o fim dela.
    const moved = await json(await call(u, "PATCH", `/api/board-notes/${n2.id}`, { columnId: projetos.id }));
    expect(moved).toMatchObject({ columnId: projetos.id, projectId: project.id, color: "yellow" });

    // Reordenar na mesma coluna com posição explícita.
    await call(u, "PATCH", `/api/board-notes/${n2.id}`, { columnId: entrada.id, position: n1.position - 1 });
    const board = await json(await call(u, "GET", "/api/note-board"));
    expect(board.notes.filter((n: any) => n.columnId === entrada.id).map((n: any) => n.title)).toEqual(["Orçamento", "Ideias da reunião"]);

    // Filtros por texto e projeto.
    expect((await json(await call(u, "GET", "/api/note-board?q=prazos"))).notes.map((n: any) => n.id)).toEqual([n1.id]);
    expect((await json(await call(u, "GET", `/api/note-board?projectId=${project.id}`))).notes.map((n: any) => n.id)).toEqual([n2.id]);
    expect((await json(await call(u, "GET", "/api/search?q=prazos"))).notes.map((n: any) => n.id)).toEqual([n1.id]);

    expect((await call(u, "DELETE", `/api/board-notes/${n1.id}`)).status).toBe(204);
    expect((await call(u, "GET", `/api/board-notes/${n1.id}`)).status).toBe(404);
  });

  it("colunas: criar, renomear, reordenar; só apaga coluna vazia", async () => {
    const u = await makeUser();
    const { columns } = await json(await call(u, "GET", "/api/note-board"));
    const created = await json(await call(u, "POST", "/api/note-columns", { title: "Clientes" }));
    expect(created.position).toBeGreaterThan(columns[3].position);
    await call(u, "PATCH", `/api/note-columns/${created.id}`, { title: "Clientes VIP", position: 0 });
    const board = await json(await call(u, "GET", "/api/note-board"));
    expect(board.columns[0].title).toBe("Clientes VIP");

    await call(u, "POST", "/api/board-notes", { columnId: created.id, title: "Ligar para o João" });
    expect((await call(u, "DELETE", `/api/note-columns/${created.id}`)).status).toBe(409);
    expect((await call(u, "DELETE", `/api/note-columns/${columns[3].id}`)).status).toBe(204);
  });

  it("valida título e vínculos, e não mistura workspaces", async () => {
    const a = await makeUser();
    const b = await makeUser();
    const colA = (await json(await call(a, "GET", "/api/note-board"))).columns[0];
    const colB = (await json(await call(b, "GET", "/api/note-board"))).columns[0];
    const projectB = await json(await call(b, "POST", "/api/projects", { title: "Projeto de B" }));

    expect((await call(a, "POST", "/api/board-notes", { columnId: colA.id, title: "  " })).status).toBe(400);
    expect((await call(a, "POST", "/api/board-notes", { columnId: colB.id, title: "x" })).status).toBe(400);
    expect((await call(a, "POST", "/api/board-notes", { columnId: colA.id, title: "x", projectId: projectB.id })).status).toBe(400);

    const note = await json(await call(a, "POST", "/api/board-notes", { columnId: colA.id, title: "Segredo" }));
    expect((await call(b, "PATCH", `/api/board-notes/${note.id}`, { title: "invadido" })).status).toBe(404);
    expect((await call(b, "DELETE", `/api/note-columns/${colA.id}`)).status).toBe(404);
    expect((await json(await call(b, "GET", "/api/note-board"))).notes).toEqual([]);
  });
});

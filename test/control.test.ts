import { describe, expect, it } from "vitest";
import { buildSummary } from "../src/api/control";
import { call, json, makeUser } from "./helpers";

describe("controle anual", () => {
  it("cadastra unidades e salva lançamentos diários campo a campo", async () => {
    const u = await makeUser();
    const a = await json(await call(u, "POST", "/api/control/units", { name: "Vinhedo", revenueGoal: 100000 }));
    const b = await json(await call(u, "POST", "/api/control/units", { name: "Campos Elíseos", partners: false }));
    expect(b.position).toBeGreaterThan(a.position);
    expect((await json(await call(u, "GET", "/api/control/units"))).map((x: any) => x.name)).toEqual(["Vinhedo", "Campos Elíseos"]);

    const r1 = await call(u, "PUT", "/api/control/entries", { unitId: a.id, date: "2026-03-02", students: 410, plansRevenue: 1500.5 });
    expect(r1.status).toBe(200);
    // Só o campo enviado muda; o resto fica.
    const r2 = await json(await call(u, "PUT", "/api/control/entries", { unitId: a.id, date: "2026-03-02", enrollAnnual: 2 }));
    expect(r2).toMatchObject({ students: 410, plansRevenue: 1500.5, enrollAnnual: 2 });

    await call(u, "PUT", "/api/control/entries", { unitId: b.id, date: "2026-03-02", students: 200 });
    const list = await json(await call(u, "GET", "/api/control/entries?from=2026-03-01&to=2026-03-31"));
    expect(list).toHaveLength(2);
    expect(await json(await call(u, "GET", `/api/control/entries?from=2026-03-01&to=2026-03-31&unitId=${b.id}`))).toHaveLength(1);

    // Esvaziar a linha apaga o lançamento.
    expect(await json(await call(u, "PUT", "/api/control/entries", { unitId: b.id, date: "2026-03-02", students: null }))).toBeNull();
    expect(await json(await call(u, "GET", `/api/control/entries?from=2026-03-01&to=2026-03-31&unitId=${b.id}`))).toEqual([]);

    // Unidade com lançamentos não é excluída; sem lançamentos, é.
    expect((await call(u, "DELETE", `/api/control/units/${a.id}`)).status).toBe(409);
    expect((await call(u, "DELETE", `/api/control/units/${b.id}`)).status).toBe(204);
  });

  it("valida datas, números e unidade de outro workspace", async () => {
    const u = await makeUser();
    const other = await makeUser();
    const unit = await json(await call(u, "POST", "/api/control/units", { name: "São Bernardo" }));
    expect((await call(u, "PUT", "/api/control/entries", { unitId: unit.id, date: "2026-02-30", students: 1 })).status).toBe(400);
    expect((await call(u, "PUT", "/api/control/entries", { unitId: unit.id, date: "2026-02-10", students: 1.5 })).status).toBe(400);
    expect((await call(u, "PUT", "/api/control/entries", { unitId: unit.id, date: "2026-02-10", expenses: -3 })).status).toBe(400);
    expect((await call(other, "PUT", "/api/control/entries", { unitId: unit.id, date: "2026-02-10", students: 1 })).status).toBe(400);
    expect((await call(other, "PATCH", `/api/control/units/${unit.id}`, { name: "x" })).status).toBe(404);
    expect(await json(await call(other, "GET", "/api/control/units"))).toEqual([]);
  });

  it("monta o resumo do ano com fechamento mensal substituindo a soma dos dias", async () => {
    const u = await makeUser();
    const unit = await json(await call(u, "POST", "/api/control/units", { name: "Suaçuna", revenueGoal: 1000 }));
    await call(u, "PUT", "/api/control/entries", { unitId: unit.id, date: "2025-01-10", students: 100, plansRevenue: 300, enrollMonthly: 3, cancellations: 1 });
    await call(u, "PUT", "/api/control/entries", { unitId: unit.id, date: "2025-01-20", students: 105, plansRevenue: 400, totalpassValue: 100 });
    await call(u, "PUT", "/api/control/closings", { unitId: unit.id, month: "2025-01", expenses: 500 });
    await call(u, "PUT", "/api/control/closings", { unitId: unit.id, month: "2025-02", plansRevenue: 900, students: 110 });

    const s = await json(await call(u, "GET", "/api/control/summary?year=2025"));
    const [jan, feb] = s.months;
    expect(jan).toMatchObject({ students: 105, revenue: 800, expenses: 500, result: 300, enrollTotal: 3, balance: 2, revenueGoal: 1000 });
    expect(jan.margin).toBeCloseTo(0.375);
    expect(jan.goalPct).toBeCloseTo(0.8);
    expect(feb).toMatchObject({ students: 110, revenue: 900, result: null });
    expect(s.total).toMatchObject({ students: 110, revenue: 1700, result: 300, revenueGoal: 2000 });
    expect(s.months[2].revenue).toBeNull();
    // Controle começa no primeiro lançamento (10/jan): pendência conta de 10 a 31.
    expect(s.pending[0].months[0]).toEqual({ entered: 2, expected: 22 });
  });
});

describe("regras do resumo", () => {
  const units = [
    { id: "a", name: "A", active: true, revenueGoal: 3100 },
    { id: "b", name: "B", active: true, revenueGoal: null, since: "2026-11-15" },
  ];

  it("soma alunos entre unidades mas não entre dias, e faz a meta proporcional no mês em andamento", () => {
    const daily = [
      { unitId: "a", date: "2026-12-01", students: 50, plansRevenue: 100 },
      { unitId: "a", date: "2026-12-02", students: 52, plansRevenue: 100 },
      { unitId: "b", date: "2026-12-02", students: 30, plansRevenue: 1000 },
    ];
    const s = buildSummary(2026, units, daily, [], "2026-12-02");
    const dec = s.months[11];
    expect(dec.students).toBe(82);
    expect(dec.revenue).toBe(1200);
    // Meta só da unidade A, proporcional a 2 de 31 dias lançados: 200.
    expect(dec.revenueGoal).toBe(200);
    expect(dec.goalPct).toBeCloseTo(1);
    expect(s.pending[1].months[11]).toEqual({ entered: 1, expected: 2 });
    expect(s.pending[0].months[0].expected).toBe(31);
    expect(s.pending[1].months[10].expected).toBe(16);
    expect(s.pending[1].months[9].expected).toBe(0);
  });
});

describe("agente do Pacto", () => {
  it("grava dias, fechamentos e indicadores com a chave, e o resumo mostra inadimplência e risco", async () => {
    const u = await makeUser();
    const other = await makeUser();
    const unit = await json(
      await call(u, "POST", "/api/control/units", { name: "São Bernardo", pactoKey: "1D408DA87E4C838F8915BE22BC56387C", pactoUnitId: 4 }),
    );
    expect(unit).toMatchObject({ pactoKey: "1d408da87e4c838f8915be22bc56387c", pactoUnitId: 4 });
    expect((await call(u, "PATCH", `/api/control/units/${unit.id}`, { pactoKey: "xyz" })).status).toBe(400);
    const foreign = await json(await call(other, "POST", "/api/control/units", { name: "Outra" }));

    // Sem chave, nada.
    expect((await call(null, "GET", "/integrations/pacto/control/units")).status).toBe(401);
    expect(await json(await call(u, "GET", "/api/control/agent"))).toMatchObject({ hasKey: false, lastRunAt: null });

    const { key } = await json(await call(u, "POST", "/api/control/agent/key", {}));
    expect(key).toMatch(/^ctl_/);
    const auth = { authorization: `Bearer ${key}` };
    const units = await json(await call(null, "GET", "/integrations/pacto/control/units", undefined, auth));
    expect(units).toEqual([expect.objectContaining({ id: unit.id, pactoKey: "1d408da87e4c838f8915be22bc56387c", pactoUnitId: 4 })]);

    // Unidade de outro workspace é recusada e nada é gravado.
    const bad = await call(null, "POST", "/integrations/pacto/control/import", { days: [{ unitId: foreign.id, date: "2026-12-01", wellhubVisits: 1 }] }, auth);
    expect(bad.status).toBe(400);

    await call(u, "PUT", "/api/control/entries", { unitId: unit.id, date: "2026-12-01", students: 500 });
    const ok = await call(
      null,
      "POST",
      "/integrations/pacto/control/import",
      {
        days: [
          { unitId: unit.id, date: "2026-12-01", plansRevenue: 739, wellhubVisits: 30, totalpassVisits: 6 },
          { unitId: unit.id, date: "2026-12-02", wellhubVisits: 34, totalpassVisits: 6 },
        ],
        closings: [{ unitId: unit.id, month: "2026-11", plansRevenue: 85000 }],
        indicators: [
          { unitId: unit.id, month: "2026-12", asOf: "2026-12-17", expectedValue: 50000, receivedValue: 47000, delinquencyValue: 3000, delinquentStudents: 20, riskTotal: 230, riskBase: 561, riskLow: 81, riskHigh: 124, riskVeryHigh: 25 },
        ],
        summary: "6 unidades atualizadas",
      },
      auth,
    );
    expect(ok.status).toBe(200);
    expect(await json(ok)).toMatchObject({ days: 2, closings: 1, indicators: 1 });

    // O que já estava no dia fica; o agente só preenche os campos que mandou.
    const days = await json(await call(u, "GET", "/api/control/entries?from=2026-12-01&to=2026-12-31"));
    expect(days[0]).toMatchObject({ students: 500, plansRevenue: 739, wellhubVisits: 30 });

    const s = await json(await call(u, "GET", "/api/control/summary?year=2026"));
    expect(s.months[11]).toMatchObject({ delinquencyValue: 3000, expectedValue: 50000, receivedValue: 47000, delinquentStudents: 20, riskTotal: 230, wellhubVisits: 64, visitsTotal: 76 });
    expect(s.months[11].delinquencyPct).toBeCloseTo(0.06);
    expect(s.months[11].riskPct).toBeCloseTo(230 / 561);
    expect(s.months[10].plansRevenue).toBe(85000);
    expect(s.total.riskTotal).toBe(230);

    // Reenviar a foto do mês sobrescreve.
    await call(null, "POST", "/integrations/pacto/control/import", { indicators: [{ unitId: unit.id, month: "2026-12", riskTotal: 200 }] }, auth);
    expect((await json(await call(u, "GET", "/api/control/summary?year=2026"))).months[11].riskTotal).toBe(200);

    const status = await json(await call(u, "GET", "/api/control/agent"));
    expect(status).toMatchObject({ hasKey: true, keyHint: key.slice(-4), lastRunSummary: null });
    expect(status.lastRunAt).toBeTruthy();

    // Chave trocada: a antiga para de funcionar. Membro comum não gera chave.
    const { key: key2 } = await json(await call(u, "POST", "/api/control/agent/key", {}));
    expect((await call(null, "GET", "/integrations/pacto/control/units", undefined, auth)).status).toBe(401);
    expect((await call(null, "GET", "/integrations/pacto/control/units", undefined, { authorization: `Bearer ${key2}` })).status).toBe(200);
    const member = await makeUser({ workspaceId: u.workspaceId, role: "member" });
    expect((await call(member, "POST", "/api/control/agent/key", {})).status).toBe(403);
    expect((await call(u, "DELETE", "/api/control/agent/key")).status).toBe(204);
    expect((await call(null, "GET", "/integrations/pacto/control/units", undefined, { authorization: `Bearer ${key2}` })).status).toBe(401);
  });
});

describe("matrículas do Pacto", () => {
  it("entram no total quando os três tipos estão vazios", () => {
    const units = [{ id: "a", name: "A", active: true, revenueGoal: null }, { id: "b", name: "B", active: true, revenueGoal: null }];
    const s = buildSummary(2026, units, [], [
      { unitId: "a", month: "2026-03", enrollPacto: 40, cancellations: 30 },
      { unitId: "b", month: "2026-03", enrollAnnual: 2, enrollMonthly: 3, enrollPacto: 99 },
    ], "2026-12-17");
    expect(s.months[2]).toMatchObject({ enrollPacto: 139, enrollTotal: 45, balance: 15 });
  });
});

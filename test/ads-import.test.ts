import { describe, expect, it } from "vitest";
import { addDays } from "../src/integrations/ads-evaluator";
import { parseCsv, parseNumber, readAdsFile } from "../src/lib/ads-file";
import { call, json, makeUser } from "./helpers";

// Relatório do Gerenciador de Anúncios em português, separado por ponto e vírgula, com BOM e decimais com vírgula.
function csv(lastDay: string) {
  const lines = ['\uFEFF"Nome da conta";"Nome da campanha";"Dia";"Veiculação da campanha";"Valor usado (BRL)";"Impressões";"Alcance";"Frequência";"Cliques no link";"Resultados";"Indicador de resultado"'];
  for (let i = 13; i >= 0; i--) {
    const d = addDays(lastDay, -i);
    // Promo Piso: ontem gastou sem nenhuma conversa; antes, 4 conversas por dia.
    const zero = i === 0;
    lines.push(`"Omega Pisos";"Promo Piso";"${d}";"active";"${zero ? "30,00" : "15,50"}";"1.200";"500";"2,4";"${zero ? 6 : 14}";"${zero ? "" : 4}";"actions:onsite_conversion.messaging_conversation_started_7d"`);
  }
  lines.push('"Omega Pisos";"Promo Piso";"";"";"231,50";"16.800";"5.000";"3,36";"188";"52";""'); // linha de total, sem dia
  return lines.join("\r\n");
}

function ageCsv(lastDay: string) {
  const lines = ["Nome da campanha,Dia,Idade,Gênero,Valor usado (BRL),Impressões,Alcance,Cliques no link,Resultados,Indicador de resultado"];
  for (let i = 6; i >= 0; i--) {
    const d = addDays(lastDay, -i);
    lines.push(`Promo Piso,${d},35-44,female,10.00,600,300,4,0,actions:onsite_conversion.messaging_conversation_started_7d`);
    lines.push(`Promo Piso,${d},25-34,male,4.00,600,300,9,3,actions:onsite_conversion.messaging_conversation_started_7d`);
    lines.push(`Promo Piso,${d},25-34,female,3.00,300,200,3,1,actions:onsite_conversion.messaging_conversation_started_7d`);
  }
  return lines.join("\n");
}

const enc = (s: string) => new TextEncoder().encode(s);

describe("arquivo do Gerenciador de Anúncios", () => {
  it("lê números brasileiros e americanos", () => {
    expect(parseNumber("1.234,56")).toBe(1234.56);
    expect(parseNumber("1,234.56")).toBe(1234.56);
    expect(parseNumber("131.77")).toBe(131.77);
    expect(parseNumber("R$ 4,12")).toBe(4.12);
    expect(parseNumber("2.234", true)).toBe(2234);
    expect(parseNumber("")).toBe(0);
    expect(parseCsv('a;b\n"x;y";2\n')).toEqual([["a", "b"], ["x;y", "2"]]);
  });

  it("lê CSV em português e ignora a linha de total", async () => {
    const r = await readAdsFile("relatorio.csv", enc(csv("2026-12-16")));
    expect(r.rows).toHaveLength(14);
    expect(r.skipped).toBe(1);
    expect(r.rows[13]).toMatchObject({ account: "Omega Pisos", date: "2026-12-16", spend: 30, impressions: 1200, results: 0, linkClicks: 6, delivery: "active" });
    expect(r.rows[0].resultAction).toBe("onsite_conversion.messaging_conversation_started_7d");
  });

  it("lê Excel (.xlsx) com data em número de série", async () => {
    const bytes = Uint8Array.from(atob("UEsDBBQAAAAIAFtikV1+HXSksQAAAHICAAAYAAAAeGwvd29ya3NoZWV0cy9zaGVldDEueG1sfdL9CoIwFIfhW5FdQNtcWcFxUpr3ISIUZcKU2eW3PljnHMK/VJ4JLz8GxaO/Jb5z42W450KvlCgszIO7jueumyy8H1UzNRbcMCcunBEW2tfLQYtkysUYvr1VIL0F2X7tiE1TK7Gl1CpshtoJ25pajW0TTYbmGJ7G8BQdzlg4ti0Lx7Zj4dj2LBybZkvVBPX/dBPTzUK6+SyTKcWkxH9pPjlBvjlBPrpZSpfo6sjfjXoCUEsDBBQAAAAIAFtikV1CM/kHsAAAAI4BAAAUAAAAeGwvc2hhcmVkU3RyaW5ncy54bWxlkLEKwjAURX8ldNKhNom0g9QWxKUgUjq4P5qAgaQpean4Y36BP2aKiJAsbzjnvjvcun0aTR7SobLTMWM7mrVNjejDUU3tm6s1kgggI5gZpjvURVDF6r7+rBJ0A20dWRCEJZvTcNnGgc7MTiK+XxJjNUhctA+fiekmocYgHBGSuF8sTvXOGkt6hYnhlFc54zmrYrOnuzJmjFKa5GIAow+r4UFLEEkBj0mZNrI/KNbNP1BLAQIUAxQAAAAIAFtikV1+HXSksQAAAHICAAAYAAAAAAAAAAAAAACAAQAAAAB4bC93b3Jrc2hlZXRzL3NoZWV0MS54bWxQSwECFAMUAAAACABbYpFdQjP5B7AAAACOAQAAFAAAAAAAAAAAAAAAgAHnAAAAeGwvc2hhcmVkU3RyaW5ncy54bWxQSwUGAAAAAAIAAgCIAAAAyQEAAAAA"), (c) => c.charCodeAt(0));
    const r = await readAdsFile("relatorio.xlsx", bytes);
    expect(r.rows.map((x) => [x.date, x.spend, x.results])).toEqual([
      ["2026-12-16", 30.5, 3],
      ["2025-12-15", 12, 1],
    ]);
  });

  it("explica o que falta no arquivo", async () => {
    await expect(readAdsFile("a.csv", enc("Valor usado,Impressões\n1,2"))).rejects.toThrow("Nome da campanha");
    await expect(readAdsFile("a.csv", enc("Nome da campanha,Valor usado,Impressões\nX,1,2"))).rejects.toThrow("Dia");
  });

  it("importa, avalia com as mesmas regras e cria a conta sem ligar a API", async () => {
    const u = await makeUser();
    const last = "2026-12-16";
    const a = await readAdsFile("campanhas.csv", enc(csv(last)));
    const b = await readAdsFile("idade.csv", enc(ageCsv(last)));
    const res = await call(u, "POST", "/api/ads/imports", { kind: "diario", files: ["campanhas.csv", "idade.csv"], rows: [...a.rows, ...b.rows] });
    expect(res.status).toBe(201);
    const out = await json(res);
    expect(out).toMatchObject({ firstDate: "2026-12-03", lastDate: last });
    const report = await json(await call(u, "GET", `/api/ads/reports/${out.id}`));
    expect(report).toMatchObject({ status: "ready", kind: "diario", periodStart: last, periodEnd: last });
    expect(report.summary).toContain("Fonte: arquivo exportado do Gerenciador");
    expect(report.summary).toContain("conversas");

    const evals = await json(await call(u, "GET", "/api/ads/evaluations?status=abertas"));
    const keys = evals.map((e: any) => e.ruleKey);
    expect(keys).toContain("sem_resultado:Promo Piso");
    expect(keys).toContain("publico_idade:arquivo:Omega Pisos");
    expect(evals.find((e: any) => e.ruleKey === "sem_resultado:Promo Piso").title).toBe("Gasto sem conversas");

    const o = await json(await call(u, "GET", "/api/ads"));
    expect(o.accounts).toEqual([expect.objectContaining({ accountId: "arquivo:Omega Pisos", monitored: false })]);
    expect(o.connected).toBe(false);

    // Segunda importação do mesmo arquivo não duplica as orientações.
    await call(u, "POST", "/api/ads/imports", { kind: "diario", files: ["campanhas.csv"], rows: a.rows });
    expect((await json(await call(u, "GET", "/api/ads/evaluations"))).length).toBe(evals.length);

    expect((await call(u, "POST", "/api/ads/imports", { kind: "diario", rows: [] })).status).toBe(400);
  });
});

import { useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import { api, qs } from "../api";
import { Icon } from "../components/Icon";
import { Empty, ErrorNote, Loading, PageHeader } from "../components/ui";
import { useApp, useResource } from "../state";
import { addDays, formatDay, today } from "../time";
import type { ControlAgentStatus, ControlColumn, ControlDaily, ControlIndicator, ControlMetric, ControlMonthly, ControlSummary, ControlUnit, ControlValues } from "../types";

// ---------- Campos e formatação ----------

type Kind = "count" | "money";
interface FieldDef {
  key: ControlMetric;
  label: string;
  kind: Kind;
  partner?: boolean;
}

/** Colunas da aba Lançamentos Diários da planilha, na mesma ordem. */
const FIELDS: FieldDef[] = [
  { key: "students", label: "Alunos ativos", kind: "count" },
  { key: "enrollAnnual", label: "Matr. anual", kind: "count" },
  { key: "enrollRecurring", label: "Matr. recorrente", kind: "count" },
  { key: "enrollMonthly", label: "Matr. mensal", kind: "count" },
  { key: "cancellations", label: "Cancela-mentos", kind: "count" },
  { key: "plansRevenue", label: "Planos e mensalidades (R$)", kind: "money" },
  { key: "totalpassVisits", label: "TotalPass visitas", kind: "count", partner: true },
  { key: "totalpassValue", label: "TotalPass valor (R$)", kind: "money", partner: true },
  { key: "wellhubVisits", label: "Wellhub visitas", kind: "count", partner: true },
  { key: "wellhubValue", label: "Wellhub valor (R$)", kind: "money", partner: true },
  { key: "otherRevenue", label: "Outras receitas (R$)", kind: "money" },
  { key: "expenses", label: "Despesas (R$)", kind: "money" },
];

const MONTHS = ["Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho", "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"];
const MONTHS_SHORT = ["Jan", "Fev", "Mar", "Abr", "Mai", "Jun", "Jul", "Ago", "Set", "Out", "Nov", "Dez"];

/** Unidades da planilha Controle Rede Omega, para cadastrar com um clique. */
const SHEET_UNITS: { name: string; partners: boolean; pactoKey: string; pactoUnitId: number }[] = [
  { name: "Campos Elíseos", partners: false, pactoKey: "1d408da87e4c838f8915be22bc56387c", pactoUnitId: 1 },
  { name: "São Bernardo", partners: true, pactoKey: "1d408da87e4c838f8915be22bc56387c", pactoUnitId: 4 },
  { name: "Vinhedo", partners: true, pactoKey: "df3259815dd1acc2ca6f0585531adb3e", pactoUnitId: 6 },
  // No Pacto esta unidade se chama Jardim Planalto.
  { name: "Parque das Indústrias", partners: true, pactoKey: "959f55b93b9fbe4c8cea72e40f0c78c8", pactoUnitId: 1 },
  { name: "Suaçuna", partners: true, pactoKey: "8432b7f70972ded137bd1a903bac26b8", pactoUnitId: 1 },
  { name: "Cidade Dutra", partners: true, pactoKey: "a793b3298854d50f5c81cc1c2ae4049a", pactoUnitId: 1 },
];

const fold = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
/** Vínculo com o Pacto das unidades da rede Omega, achado pelo nome. */
export function sheetPacto(name: string) {
  const u = SHEET_UNITS.find((x) => fold(x.name) === fold(name));
  return u ? { pactoKey: u.pactoKey, pactoUnitId: u.pactoUnitId } : null;
}

const nf = (digits: number) => new Intl.NumberFormat("pt-BR", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const n0 = nf(0);
const n2 = nf(2);
const brl0 = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 });
const brl2 = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });

function show(v: number | null | undefined, kind: Kind) {
  if (v === null || v === undefined) return "";
  return kind === "money" ? n2.format(v) : n0.format(v);
}

/** Aceita "1.234,56", "1234,56", "1234.56" e "R$ 1.234". Devolve undefined se não for número. */
export function parseNumber(text: string, kind: Kind): number | null | undefined {
  let t = text.replace(/R\$|\s/g, "");
  if (!t) return null;
  if (t.includes(",")) t = t.replace(/\./g, "").replace(",", ".");
  else if (/^\d{1,3}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, "");
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) return undefined;
  if (kind === "count" && !Number.isInteger(n)) return undefined;
  return kind === "money" ? Math.round(n * 100) / 100 : n;
}

const sum = (...xs: (number | null | undefined)[]) => (xs.some((x) => x !== null && x !== undefined) ? xs.reduce<number>((a, x) => a + (x ?? 0), 0) : null);
const enrollTotal = (v: ControlValues | undefined) => sum(v?.enrollAnnual, v?.enrollRecurring, v?.enrollMonthly);
const revenueOf = (v: ControlValues | undefined) => sum(v?.plansRevenue, v?.totalpassValue, v?.wellhubValue, v?.otherRevenue);

/** Situação da linha, como na planilha: despesas são opcionais no dia; sem TotalPass/Wellhub, esses campos não contam. */
function statusOf(v: ControlValues | undefined, partners: boolean): "" | "Completo" | "Parcial" {
  if (!v || FIELDS.every((f) => v[f.key] === null || v[f.key] === undefined)) return "";
  const required = FIELDS.filter((f) => f.key !== "expenses" && (partners || !f.partner));
  return required.every((f) => v[f.key] !== null && v[f.key] !== undefined) ? "Completo" : "Parcial";
}

// ---------- Página ----------

type Tab = "dia" | "anual" | "fechamento" | "unidades";
const TABS: { id: Tab; label: string }[] = [
  { id: "dia", label: "Lançamentos diários" },
  { id: "anual", label: "Controle anual" },
  { id: "fechamento", label: "Fechamento mensal" },
  { id: "unidades", label: "Unidades" },
];

export function ControlPage() {
  const [params, setParams] = useSearchParams();
  const tab = (TABS.find((t) => t.id === params.get("aba"))?.id ?? "dia") as Tab;
  const { data: units, error, reload, setData } = useResource<ControlUnit[]>("/api/control/units");

  const setTab = (id: Tab) => {
    const next = new URLSearchParams(params);
    next.set("aba", id);
    setParams(next, { replace: true });
  };

  return (
    <>
      <PageHeader title="Controle anual" />
      <div className="tabs control-tabs" role="tablist">
        {TABS.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={`tab${tab === t.id ? " on" : ""}`} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      <ErrorNote message={error} />
      {!units ? (
        !error && <Loading />
      ) : units.length === 0 || tab === "unidades" ? (
        <UnitsTab units={units} reload={reload} setUnits={setData} />
      ) : tab === "dia" ? (
        <DailyTab units={units} />
      ) : tab === "anual" ? (
        <AnnualTab units={units} />
      ) : (
        <ClosingTab units={units} />
      )}
    </>
  );
}

// ---------- Grade editável ----------

interface GridRow {
  key: string;
  label: ReactNode;
  partners: boolean;
  values: ControlValues | undefined;
  muted?: boolean;
}

function focusCell(r: number, c: number) {
  document.querySelector<HTMLInputElement>(`[data-cell="${r}:${c}"]`)?.focus();
}

function NumCell({ value, kind, row, col, onCommit }: { value: number | null | undefined; kind: Kind; row: number; col: number; onCommit: (v: number | null) => Promise<void> }) {
  const [text, setText] = useState(show(value, kind));
  const [editing, setEditing] = useState(false);
  const [state, setState] = useState<"" | "saving" | "error">("");
  useEffect(() => {
    if (!editing) setText(show(value, kind));
  }, [value, kind, editing]);

  async function commit() {
    setEditing(false);
    const parsed = parseNumber(text, kind);
    if (parsed === undefined) {
      setState("error");
      setText(show(value, kind));
      return;
    }
    if (parsed === (value ?? null)) {
      setText(show(value, kind));
      setState("");
      return;
    }
    setState("saving");
    try {
      await onCommit(parsed);
      setState("");
    } catch {
      setState("error");
    }
  }

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      focusCell(row + (e.shiftKey ? -1 : 1), col);
    } else if (e.key === "Escape") {
      setText(show(value, kind));
      e.currentTarget.blur();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      focusCell(row + (e.key === "ArrowDown" ? 1 : -1), col);
    }
  };

  return (
    <input
      className={`cell-input ${state}`}
      data-cell={`${row}:${col}`}
      inputMode={kind === "money" ? "decimal" : "numeric"}
      value={text}
      title={state === "error" ? (kind === "count" ? "Use um número inteiro, sem vírgula" : "Valor inválido") : undefined}
      onFocus={(e) => {
        setEditing(true);
        if (value !== null && value !== undefined) setText(kind === "money" ? String(value).replace(".", ",") : String(value));
        requestAnimationFrame(() => e.target.select());
      }}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={onKey}
    />
  );
}

function NoteCell({ value, row, col, onCommit }: { value: string | null | undefined; row: number; col: number; onCommit: (v: string | null) => Promise<void> }) {
  const [text, setText] = useState(value ?? "");
  const [state, setState] = useState<"" | "saving" | "error">("");
  useEffect(() => setText(value ?? ""), [value]);
  return (
    <input
      className={`cell-input note ${state}`}
      data-cell={`${row}:${col}`}
      value={text}
      maxLength={1000}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          focusCell(row + 1, col);
        }
      }}
      onBlur={async () => {
        const v = text.trim() || null;
        if (v === (value ?? null)) return;
        setState("saving");
        try {
          await onCommit(v);
          setState("");
        } catch {
          setState("error");
        }
      }}
    />
  );
}

function EntryGrid({
  rows,
  firstHeader,
  onSave,
  showStatus = true,
}: {
  rows: GridRow[];
  firstHeader: string;
  onSave: (row: GridRow, patch: ControlValues) => Promise<void>;
  showStatus?: boolean;
}) {
  const totals = useMemo(() => {
    const t: Record<string, number | null> = {};
    for (const f of FIELDS) t[f.key] = f.key === "students" ? null : sum(...rows.map((r) => r.values?.[f.key]));
    t.enroll = sum(...rows.map((r) => enrollTotal(r.values)));
    t.revenue = sum(...rows.map((r) => revenueOf(r.values)));
    return t;
  }, [rows]);

  const cols = FIELDS.length + 1;
  return (
    <div className="sheet-wrap">
      <table className="sheet">
        <thead>
          <tr>
            <th className="sticky-col">{firstHeader}</th>
            {FIELDS.slice(0, 4).map((f) => (
              <th key={f.key}>{f.label}</th>
            ))}
            <th className="calc">Total matr.</th>
            {FIELDS.slice(4, 11).map((f) => (
              <th key={f.key}>{f.label}</th>
            ))}
            <th className="calc">Faturamento (R$)</th>
            <th>{FIELDS[11].label}</th>
            <th>Observação</th>
            {showStatus && <th>Situação</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, ri) => {
            const status = statusOf(r.values, r.partners);
            const cell = (f: FieldDef, ci: number) =>
              f.partner && !r.partners ? (
                <td key={f.key} className="na" title="Unidade sem TotalPass e Wellhub">
                  –
                </td>
              ) : (
                <td key={f.key}>
                  <NumCell value={r.values?.[f.key]} kind={f.kind} row={ri} col={ci} onCommit={(v) => onSave(r, { [f.key]: v })} />
                </td>
              );
            return (
              <tr key={r.key} className={r.muted ? "muted-row" : undefined}>
                <th className="sticky-col" scope="row">
                  {r.label}
                </th>
                {FIELDS.slice(0, 4).map((f, i) => cell(f, i))}
                <td className="calc">{show(enrollTotal(r.values), "count")}</td>
                {FIELDS.slice(4, 11).map((f, i) => cell(f, i + 4))}
                <td className="calc">{show(revenueOf(r.values), "money")}</td>
                {cell(FIELDS[11], 11)}
                <td>
                  <NoteCell value={r.values?.note} row={ri} col={cols} onCommit={(v) => onSave(r, { note: v })} />
                </td>
                {showStatus && <td className={`status ${status === "Completo" ? "ok" : status ? "warn" : ""}`}>{status}</td>}
              </tr>
            );
          })}
        </tbody>
        {rows.length > 1 && (
          <tfoot>
            <tr>
              <th className="sticky-col">Total</th>
              {FIELDS.slice(0, 4).map((f) => (
                <td key={f.key}>{f.key === "students" ? "" : show(totals[f.key], f.kind)}</td>
              ))}
              <td className="calc">{show(totals.enroll, "count")}</td>
              {FIELDS.slice(4, 11).map((f) => (
                <td key={f.key}>{show(totals[f.key], f.kind)}</td>
              ))}
              <td className="calc">{show(totals.revenue, "money")}</td>
              <td>{show(totals.expenses, "money")}</td>
              <td />
              {showStatus && <td />}
            </tr>
          </tfoot>
        )}
      </table>
    </div>
  );
}

// ---------- Lançamentos diários ----------

function DailyTab({ units }: { units: ControlUnit[] }) {
  const { toast } = useApp();
  const [params, setParams] = useSearchParams();
  const mode = params.get("ver") === "unidade" ? "unidade" : "dia";
  const date = params.get("data") ?? today();
  const month = params.get("mes") ?? today().slice(0, 7);
  const active = units.filter((u) => u.active);
  const unitId = params.get("unidade") ?? active[0]?.id ?? units[0].id;
  const unit = units.find((u) => u.id === unitId) ?? units[0];

  const set = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) next.set(k, v);
    setParams(next, { replace: true });
  };

  const [y, m] = month.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const path =
    mode === "dia" ? `/api/control/entries${qs({ from: date, to: date })}` : `/api/control/entries${qs({ from: `${month}-01`, to: `${month}-${lastDay}`, unitId: unit.id })}`;
  const { data, error, setData } = useResource<ControlDaily[]>(path);
  const byKey = useMemo(() => new Map((data ?? []).map((e) => [`${e.unitId}|${e.date}`, e])), [data]);

  const rows: GridRow[] =
    mode === "dia"
      ? units
          .filter((u) => u.active || byKey.has(`${u.id}|${date}`))
          .map((u) => ({ key: `${u.id}|${date}`, label: u.name, partners: u.partners, values: byKey.get(`${u.id}|${date}`), muted: !u.active }))
      : Array.from({ length: lastDay }, (_, i) => {
          const d = `${month}-${String(i + 1).padStart(2, "0")}`;
          return {
            key: `${unit.id}|${d}`,
            label: <span className={d === today() ? "today-mark" : undefined}>{formatDay(d, { weekday: "short", day: "2-digit" })}</span>,
            partners: unit.partners,
            values: byKey.get(`${unit.id}|${d}`),
            muted: d > today(),
          };
        });

  async function save(row: GridRow, patch: ControlValues) {
    const [uid, d] = row.key.split("|");
    try {
      const saved = await api.put<ControlDaily | null>("/api/control/entries", { unitId: uid, date: d, ...patch });
      // Junta só o que foi salvo: respostas fora de ordem não apagam o que outra célula acabou de gravar.
      setData((list) => {
        const all = list ?? [];
        const cur = all.find((e) => e.unitId === uid && e.date === d);
        const rest = all.filter((e) => e !== cur);
        return saved ? [...rest, { ...saved, ...cur, ...patch, id: saved.id }] : rest;
      });
    } catch (e) {
      toast(`Não salvou: ${(e as Error).message}`, "error");
      throw e;
    }
  }

  const done = rows.filter((r) => statusOf(r.values, r.partners) === "Completo").length;
  const shiftMonth = (n: number) => {
    const d = new Date(Date.UTC(y, m - 1 + n, 1));
    set({ mes: d.toISOString().slice(0, 7) });
  };

  return (
    <>
      <div className="control-bar">
        <div className="segmented small" role="group" aria-label="Como lançar">
          <button type="button" className={mode === "dia" ? "active" : ""} onClick={() => set({ ver: "dia" })}>
            Por dia
          </button>
          <button type="button" className={mode === "unidade" ? "active" : ""} onClick={() => set({ ver: "unidade" })}>
            Por unidade
          </button>
        </div>
        {mode === "dia" ? (
          <div className="control-nav">
            <button type="button" className="icon-btn" aria-label="Dia anterior" onClick={() => set({ data: addDays(date, -1) })}>
              <Icon name="left" />
            </button>
            <input type="date" value={date} onChange={(e) => e.target.value && set({ data: e.target.value })} aria-label="Dia" />
            <button type="button" className="icon-btn" aria-label="Próximo dia" onClick={() => set({ data: addDays(date, 1) })}>
              <Icon name="right" />
            </button>
            {date !== today() && (
              <button type="button" className="btn btn-ghost small" onClick={() => set({ data: today() })}>
                Hoje
              </button>
            )}
          </div>
        ) : (
          <div className="control-nav">
            <select value={unit.id} onChange={(e) => set({ unidade: e.target.value })} aria-label="Unidade">
              {units.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                  {u.active ? "" : " (inativa)"}
                </option>
              ))}
            </select>
            <button type="button" className="icon-btn" aria-label="Mês anterior" onClick={() => shiftMonth(-1)}>
              <Icon name="left" />
            </button>
            <input type="month" value={month} onChange={(e) => e.target.value && set({ mes: e.target.value })} aria-label="Mês" />
            <button type="button" className="icon-btn" aria-label="Próximo mês" onClick={() => shiftMonth(1)}>
              <Icon name="right" />
            </button>
          </div>
        )}
        <span className="muted small">
          {mode === "dia" ? `${done} de ${rows.length} unidades completas` : `${rows.filter((r) => r.values).length} dias lançados`}
        </span>
      </div>
      <p className="muted small control-help">
        Cada valor é salvo assim que você sai da célula (Enter desce para a linha de baixo). Digite zero quando não houve movimento e deixe vazio o que ainda não foi
        apurado. Despesas são opcionais no dia.
      </p>
      <ErrorNote message={error} />
      {!data && !error ? (
        <Loading />
      ) : rows.length === 0 ? (
        <Empty title="Nenhuma unidade ativa">Ative ou cadastre unidades na aba Unidades.</Empty>
      ) : (
        <EntryGrid rows={rows} firstHeader={mode === "dia" ? "Unidade" : "Dia"} onSave={save} />
      )}
    </>
  );
}

// ---------- Fechamento mensal ----------

function ClosingTab({ units }: { units: ControlUnit[] }) {
  const { toast } = useApp();
  const [params, setParams] = useSearchParams();
  const year = Number(params.get("ano") ?? today().slice(0, 4));
  const unitId = params.get("unidade") ?? units.find((u) => u.active)?.id ?? units[0].id;
  const unit = units.find((u) => u.id === unitId) ?? units[0];
  const set = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) next.set(k, v);
    setParams(next, { replace: true });
  };
  const { data, error, setData } = useResource<ControlMonthly[]>(`/api/control/closings${qs({ year: String(year), unitId: unit.id })}`);
  const byMonth = useMemo(() => new Map((data ?? []).map((e) => [e.month, e])), [data]);

  const rows: GridRow[] = MONTHS.map((name, i) => {
    const key = `${year}-${String(i + 1).padStart(2, "0")}`;
    return { key, label: name, partners: unit.partners, values: byMonth.get(key) };
  });

  async function save(row: GridRow, patch: ControlValues) {
    try {
      const saved = await api.put<ControlMonthly | null>("/api/control/closings", { unitId: unit.id, month: row.key, ...patch });
      setData((list) => {
        const all = list ?? [];
        const cur = all.find((e) => e.month === row.key);
        const rest = all.filter((e) => e !== cur);
        return saved ? [...rest, { ...saved, ...cur, ...patch, id: saved.id }] : rest;
      });
    } catch (e) {
      toast(`Não salvou: ${(e as Error).message}`, "error");
      throw e;
    }
  }

  return (
    <>
      <div className="control-bar">
        <div className="control-nav">
          <select value={unit.id} onChange={(e) => set({ unidade: e.target.value })} aria-label="Unidade">
            {units.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
                {u.active ? "" : " (inativa)"}
              </option>
            ))}
          </select>
          <YearPicker year={year} onChange={(v) => set({ ano: String(v) })} />
        </div>
      </div>
      <p className="muted small control-help">
        Opcional. Use para valores oficiais do mês e para despesas. O valor digitado aqui substitui a soma dos dias somente naquele campo; o que ficar vazio continua
        vindo dos lançamentos diários.
      </p>
      <ErrorNote message={error} />
      {!data && !error ? <Loading /> : <EntryGrid rows={rows} firstHeader="Mês" onSave={save} showStatus={false} />}
    </>
  );
}

function YearPicker({ year, onChange }: { year: number; onChange: (y: number) => void }) {
  return (
    <span className="control-nav">
      <button type="button" className="icon-btn" aria-label="Ano anterior" onClick={() => onChange(year - 1)}>
        <Icon name="left" />
      </button>
      <strong className="year-label">{year}</strong>
      <button type="button" className="icon-btn" aria-label="Próximo ano" onClick={() => onChange(year + 1)}>
        <Icon name="right" />
      </button>
    </span>
  );
}

// ---------- Controle anual ----------

type Fmt = "count" | "money" | "pct" | "signed";
const ANNUAL_ROWS: ({ group: string } | { key: ControlIndicator; label: string; fmt: Fmt; strong?: boolean })[] = [
  { group: "Alunos" },
  { key: "students", label: "Alunos ativos (fim do mês)", fmt: "count", strong: true },
  { key: "enrollAnnual", label: "Matrículas: plano anual", fmt: "count" },
  { key: "enrollRecurring", label: "Matrículas: recorrente", fmt: "count" },
  { key: "enrollMonthly", label: "Matrículas: mensal", fmt: "count" },
  { key: "enrollPacto", label: "Matrículas (Pacto: novas + rematrículas)", fmt: "count" },
  { key: "enrollTotal", label: "Total de matrículas", fmt: "count", strong: true },
  { key: "cancellations", label: "Cancelamentos", fmt: "count" },
  { key: "balance", label: "Saldo (matrículas − cancelamentos)", fmt: "signed" },
  { group: "Visitas" },
  { key: "totalpassVisits", label: "TotalPass", fmt: "count" },
  { key: "wellhubVisits", label: "Wellhub", fmt: "count" },
  { key: "visitsTotal", label: "Total de visitas", fmt: "count", strong: true },
  { group: "Receitas (R$)" },
  { key: "plansRevenue", label: "Planos e mensalidades", fmt: "money" },
  { key: "totalpassValue", label: "TotalPass", fmt: "money" },
  { key: "wellhubValue", label: "Wellhub", fmt: "money" },
  { key: "otherRevenue", label: "Outras receitas", fmt: "money" },
  { key: "revenue", label: "Faturamento", fmt: "money", strong: true },
  { group: "Resultado (R$)" },
  { key: "expenses", label: "Despesas", fmt: "money" },
  { key: "result", label: "Resultado", fmt: "money", strong: true },
  { key: "margin", label: "Margem", fmt: "pct" },
  { key: "revenueGoal", label: "Meta de faturamento", fmt: "money" },
  { key: "goalPct", label: "% da meta atingido", fmt: "pct" },
  { key: "revenuePerStudent", label: "Faturamento por aluno ativo", fmt: "money" },
  { group: "Inadimplência (Pacto)" },
  { key: "expectedValue", label: "Previsto a receber no mês", fmt: "money" },
  { key: "receivedValue", label: "Recebido no mês", fmt: "money" },
  { key: "delinquencyValue", label: "Em aberto", fmt: "money", strong: true },
  { key: "delinquencyPct", label: "% de inadimplência", fmt: "pct" },
  { key: "delinquentStudents", label: "Alunos inadimplentes", fmt: "count" },
  { group: "Grupo de risco (Pacto, últimos 15 dias)" },
  { key: "riskTotal", label: "Alunos em risco de evasão", fmt: "count", strong: true },
  { key: "riskPct", label: "% da base em risco", fmt: "pct" },
];

function fmtValue(v: number | null, fmt: Fmt) {
  if (v === null) return "";
  if (fmt === "money") return Math.abs(v) < 1000 && !Number.isInteger(v) ? brl2.format(v) : brl0.format(v);
  if (fmt === "pct") return `${nf(1).format(v * 100)}%`;
  if (fmt === "signed") return `${v > 0 ? "+" : ""}${n0.format(v)}`;
  return n0.format(v);
}

function AnnualTab({ units }: { units: ControlUnit[] }) {
  const [params, setParams] = useSearchParams();
  const year = Number(params.get("ano") ?? today().slice(0, 4));
  const unitId = params.get("unidade") ?? "";
  const set = (k: string, v: string) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    setParams(next, { replace: true });
  };
  const { data, error } = useResource<ControlSummary>(`/api/control/summary${qs({ year: String(year), unitId: unitId || undefined })}`);
  const nowMonth = today().slice(0, 7);

  return (
    <>
      <div className="control-bar">
        <div className="control-nav">
          <select value={unitId} onChange={(e) => set("unidade", e.target.value)} aria-label="Unidade">
            <option value="">Todas as unidades</option>
            {units.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
                {u.active ? "" : " (inativa)"}
              </option>
            ))}
          </select>
          <YearPicker year={year} onChange={(v) => set("ano", String(v))} />
        </div>
      </div>
      <ErrorNote message={error} />
      {!data ? (
        !error && <Loading />
      ) : (
        <>
          <div className="sheet-wrap">
            <table className="sheet annual">
              <thead>
                <tr>
                  <th className="sticky-col">Indicador</th>
                  {MONTHS_SHORT.map((mm, i) => (
                    <th key={mm} className={`${year}-${String(i + 1).padStart(2, "0")}` === nowMonth ? "now" : undefined}>
                      {mm}
                    </th>
                  ))}
                  <th className="calc">Ano</th>
                  <th className="calc">Média mensal</th>
                </tr>
              </thead>
              <tbody>
                {ANNUAL_ROWS.map((r) =>
                  "group" in r ? (
                    <tr key={r.group} className="group-row">
                      <th className="sticky-col" colSpan={15}>
                        {r.group}
                      </th>
                    </tr>
                  ) : (
                    <tr key={r.key} className={r.strong ? "strong-row" : undefined}>
                      <th className="sticky-col" scope="row">
                        {r.label}
                      </th>
                      {data.months.map((c: ControlColumn, i) => (
                        <td key={i} className={r.key === "result" && (c.result ?? 0) < 0 ? "neg" : undefined}>
                          {fmtValue(c[r.key], r.fmt)}
                        </td>
                      ))}
                      <td className="calc">{fmtValue(data.total[r.key], r.fmt)}</td>
                      <td className="calc">{fmtValue(data.average[r.key], r.fmt)}</td>
                    </tr>
                  ),
                )}
              </tbody>
            </table>
          </div>
          <p className="muted small control-help">
            Alunos ativos: no mês vale o último dia lançado e a coluna Ano mostra o último mês. % da meta: só meses com faturamento; no mês em andamento, a meta é
            proporcional aos dias lançados. Resultado e margem: só onde há despesas lançadas.
          </p>

          <h2 className="control-sub">Pendências: dias lançados por mês</h2>
          <div className="sheet-wrap">
            <table className="sheet pending">
              <thead>
                <tr>
                  <th className="sticky-col">Unidade</th>
                  {MONTHS_SHORT.map((mm) => (
                    <th key={mm}>{mm}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.pending.map((p) => (
                  <tr key={p.unitId}>
                    <th className="sticky-col" scope="row">
                      {p.name}
                    </th>
                    {p.months.map((x, i) => (
                      <td
                        key={i}
                        className={x.expected === 0 ? "na" : x.entered >= x.expected ? "ok" : x.entered === 0 ? "bad" : "warn"}
                        title={x.expected ? `${x.entered} de ${x.expected} dias lançados` : undefined}
                      >
                        {x.expected === 0 ? (x.entered ? x.entered : "") : `${x.entered}/${x.expected}`}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </>
  );
}

// ---------- Unidades ----------

function UnitsTab({ units, reload, setUnits }: { units: ControlUnit[]; reload: () => void; setUnits: (fn: (u: ControlUnit[] | null) => ControlUnit[] | null) => void }) {
  const { toast, canDelete } = useApp();
  const [busy, setBusy] = useState(false);

  async function patch(u: ControlUnit, change: Partial<ControlUnit>) {
    setUnits((list) => list && list.map((x) => (x.id === u.id ? { ...x, ...change } : x)));
    try {
      await api.patch(`/api/control/units/${u.id}`, change);
    } catch (e) {
      toast((e as Error).message, "error");
      reload();
    }
  }

  async function add(items: { name: string; partners?: boolean }[]) {
    setBusy(true);
    try {
      for (const it of items) await api.post("/api/control/units", it);
      reload();
    } catch (e) {
      toast((e as Error).message, "error");
      reload();
    } finally {
      setBusy(false);
    }
  }

  async function remove(u: ControlUnit) {
    if (!confirm(`Excluir a unidade “${u.name}”?`)) return;
    try {
      await api.del(`/api/control/units/${u.id}`);
      reload();
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }

  if (units.length === 0)
    return (
      <Empty title="Cadastre as unidades para começar">
        <p>Cada unidade ganha uma linha por dia nos lançamentos. Dá para renomear, desativar e definir metas depois.</p>
        <div className="row-actions">
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => add(SHEET_UNITS)}>
            Usar as 6 unidades da planilha
          </button>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => add([{ name: "Nova unidade" }])}>
            <Icon name="plus" size={16} /> Cadastrar uma unidade
          </button>
        </div>
        <p className="muted small">{SHEET_UNITS.map((u) => u.name).join(", ")}.</p>
      </Empty>
    );

  const missingLinks = units
    .filter((u) => !u.pactoKey || !u.pactoUnitId)
    .map((u) => ({ u, link: sheetPacto(u.name) }))
    .filter((x): x is { u: ControlUnit; link: { pactoKey: string; pactoUnitId: number } } => !!x.link);

  const goalInput = (u: ControlUnit, key: "revenueGoal" | "enrollmentGoal" | "studentsGoal", kind: Kind) => (
    <input
      className="cell-input"
      inputMode={kind === "money" ? "decimal" : "numeric"}
      defaultValue={show(u[key], kind)}
      key={`${u.id}-${key}-${u[key]}`}
      onBlur={(e) => {
        const v = parseNumber(e.target.value, kind);
        if (v === undefined) {
          toast(kind === "count" ? "Use um número inteiro." : "Valor inválido.", "error");
          e.target.value = show(u[key], kind);
          return;
        }
        if (v !== u[key]) patch(u, { [key]: v });
      }}
    />
  );

  return (
    <>
      <p className="muted small control-help">
        Unidade encerrada: desative em vez de excluir, para não perder o histórico. Sem TotalPass e Wellhub, essas colunas ficam de fora dos lançamentos.
      </p>
      <div className="sheet-wrap">
        <table className="sheet units">
          <thead>
            <tr>
              <th className="sticky-col">Unidade</th>
              <th>Ativa</th>
              <th>TotalPass e Wellhub</th>
              <th>Meta de faturamento por mês (R$)</th>
              <th>Meta de matrículas por mês</th>
              <th>Meta de alunos ativos</th>
              <th>Responsável / observação</th>
              <th title="Chave da empresa no Pacto (32 letras e números)">Pacto: chave da empresa</th>
              <th title="Código da unidade dentro da empresa no Pacto">Pacto: unidade</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {units.map((u) => (
              <tr key={u.id} className={u.active ? undefined : "muted-row"}>
                <th className="sticky-col" scope="row">
                  <input
                    className="cell-input name"
                    defaultValue={u.name}
                    key={`${u.id}-${u.name}`}
                    maxLength={80}
                    aria-label="Nome da unidade"
                    onBlur={(e) => {
                      const v = e.target.value.trim();
                      if (!v) e.target.value = u.name;
                      else if (v !== u.name) patch(u, { name: v });
                    }}
                  />
                </th>
                <td className="center">
                  <input type="checkbox" checked={u.active} onChange={(e) => patch(u, { active: e.target.checked })} aria-label={`${u.name} ativa`} />
                </td>
                <td className="center">
                  <input type="checkbox" checked={u.partners} onChange={(e) => patch(u, { partners: e.target.checked })} aria-label={`${u.name} trabalha com TotalPass e Wellhub`} />
                </td>
                <td>{goalInput(u, "revenueGoal", "money")}</td>
                <td>{goalInput(u, "enrollmentGoal", "count")}</td>
                <td>{goalInput(u, "studentsGoal", "count")}</td>
                <td>
                  <input
                    className="cell-input note"
                    defaultValue={u.note ?? ""}
                    key={`${u.id}-note-${u.note}`}
                    maxLength={500}
                    onBlur={(e) => {
                      const v = e.target.value.trim() || null;
                      if (v !== u.note) patch(u, { note: v });
                    }}
                  />
                </td>
                <td>
                  <input
                    className="cell-input pacto-key"
                    defaultValue={u.pactoKey ?? ""}
                    key={`${u.id}-pk-${u.pactoKey}`}
                    maxLength={32}
                    spellCheck={false}
                    aria-label={`${u.name}: chave da empresa no Pacto`}
                    onBlur={(e) => {
                      const v = e.target.value.trim().toLowerCase() || null;
                      if (v && !/^[0-9a-f]{32}$/.test(v)) {
                        toast("A chave da empresa no Pacto tem 32 letras e números.", "error");
                        e.target.value = u.pactoKey ?? "";
                        return;
                      }
                      if (v !== u.pactoKey) patch(u, { pactoKey: v });
                    }}
                  />
                </td>
                <td>
                  <input
                    className="cell-input"
                    inputMode="numeric"
                    defaultValue={u.pactoUnitId ?? ""}
                    key={`${u.id}-pu-${u.pactoUnitId}`}
                    aria-label={`${u.name}: código da unidade no Pacto`}
                    onBlur={(e) => {
                      const raw = e.target.value.trim();
                      const v = raw ? Number(raw) : null;
                      if (v !== null && (!Number.isInteger(v) || v < 1)) {
                        toast("Use o código numérico da unidade no Pacto.", "error");
                        e.target.value = String(u.pactoUnitId ?? "");
                        return;
                      }
                      if (v !== u.pactoUnitId) patch(u, { pactoUnitId: v });
                    }}
                  />
                </td>
                <td>
                  {canDelete && (
                    <button type="button" className="icon-btn" aria-label={`Excluir ${u.name}`} title="Excluir (só sem lançamentos)" onClick={() => remove(u)}>
                      <Icon name="trash" size={16} />
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="row-actions control-add">
        <button type="button" className="btn btn-secondary small" disabled={busy} onClick={() => add([{ name: "Nova unidade" }])}>
          <Icon name="plus" size={16} /> Nova unidade
        </button>
        {missingLinks.length > 0 && (
          <button type="button" className="btn btn-ghost small" onClick={() => missingLinks.forEach(({ u, link }) => patch(u, link))}>
            Vincular ao Pacto as unidades da rede Omega ({missingLinks.length})
          </button>
        )}
      </div>
      <AgentCard />
    </>
  );
}

/** Chave do agente do Pacto: a tarefa agendada do Claude usa esta chave para gravar no controle. */
function AgentCard() {
  const { toast } = useApp();
  const { data, reload } = useResource<ControlAgentStatus>("/api/control/agent");
  const [key, setKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function generate() {
    if (data?.hasKey && !confirm("Gerar uma chave nova? A atual para de funcionar e o agente precisa receber a nova.")) return;
    setBusy(true);
    try {
      const r = await api.post<{ key: string }>("/api/control/agent/key", {});
      setKey(r.key);
      reload();
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    if (!confirm("Desligar a chave? O agente deixa de conseguir gravar.")) return;
    try {
      await api.del("/api/control/agent/key");
      setKey(null);
      reload();
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }

  return (
    <section className="card control-agent">
      <h3>Agente do Pacto</h3>
      <p className="muted small">
        Todo dia de manhã o agente lê no Pacto o faturamento de planos, os check-ins de Wellhub e TotalPass, a inadimplência e o grupo de risco de cada
        unidade vinculada acima, e preenche este controle. Ele grava com a chave abaixo.
      </p>
      {key ? (
        <div className="agent-key">
          <p className="small">
            <strong>Copie agora:</strong> a chave aparece só desta vez. Cole na conversa com o Claude que cuida do agente.
          </p>
          <code className="agent-key-value">{key}</code>
          <button
            type="button"
            className="btn btn-secondary small"
            onClick={() => navigator.clipboard?.writeText(key).then(() => toast("Chave copiada."), () => toast("Não deu para copiar; selecione o texto.", "error"))}
          >
            Copiar
          </button>
        </div>
      ) : (
        data?.hasKey && <p className="small">Chave ativa terminando em …{data.keyHint}.</p>
      )}
      {data?.lastRunAt ? (
        <p className="small">
          Última execução: {new Date(data.lastRunAt).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })}
          {data.lastRunSummary ? ` · ${data.lastRunSummary}` : ""}
        </p>
      ) : (
        <p className="small muted">O agente ainda não rodou.</p>
      )}
      <div className="row-actions">
        <button type="button" className="btn btn-primary small" disabled={busy} onClick={generate}>
          {data?.hasKey ? "Gerar chave nova" : "Gerar chave do agente"}
        </button>
        {data?.hasKey && (
          <button type="button" className="btn btn-ghost small" onClick={revoke}>
            Desligar chave
          </button>
        )}
      </div>
    </section>
  );
}

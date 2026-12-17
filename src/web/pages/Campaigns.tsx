import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router";
import { api } from "../api";
import { Icon } from "../components/Icon";
import { Markdown } from "../components/Markdown";
import { Badge, Empty, ErrorNote, Field, Loading, Modal, PageHeader } from "../components/ui";
import { readAdsFile, type AdsFileRow } from "../../lib/ads-file";
import { useApp, useResource } from "../state";
import { formatDue } from "../time";

// Avaliador de campanhas: avaliações com orientações, relatórios, agenda de análise e contas da Meta.

type Kind = "diario" | "semanal" | "mensal" | "manual";
type Severity = "alta" | "media" | "baixa";
type EvalStatus = "pendente" | "em_teste" | "aplicada" | "descartada";
type Category = "resultado" | "alcance" | "publico" | "criativo" | "orcamento" | "alerta" | "outro";

interface Account {
  id: string;
  accountId: string;
  name: string;
  currency: string | null;
  accountStatus: number | null;
  client: string | null;
  monitored: boolean;
  costGoal: number | null;
  note: string | null;
  lastError: string | null;
}

interface Routine {
  id: string;
  kind: "diario" | "semanal" | "mensal";
  active: boolean;
  hour: number;
  lastRunDate: string | null;
  lastReportId: string | null;
}

interface Overview {
  connected: boolean;
  tokenHint: string | null;
  tokenOwner: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  encryption: boolean;
  today: string;
  timezone: string;
  accounts: Account[];
  routines: Routine[];
  open: { total: number; alta: number; emTeste: number };
}

interface Evaluation {
  id: string;
  reportId: string | null;
  accountId: string | null;
  accountName: string | null;
  campaignId: string | null;
  campaignName: string | null;
  category: Category;
  severity: Severity;
  title: string;
  diagnosis: string | null;
  recommendation: string | null;
  metrics: Record<string, number | string | null> | null;
  status: EvalStatus;
  source: "auto" | "manual";
  firstSeen: string;
  lastSeen: string;
  occurrences: number;
  reviewDate: string | null;
  note: string | null;
}

interface Report {
  id: string;
  kind: Kind;
  periodStart: string;
  periodEnd: string;
  status: "running" | "ready" | "failed";
  error: string | null;
  evaluations: number;
  summary?: string | null;
  createdAt: string;
}

const TABS = [
  { id: "avaliacoes", label: "Avaliações" },
  { id: "relatorios", label: "Relatórios" },
  { id: "agenda", label: "Agenda de análise" },
  { id: "contas", label: "Contas e conexão" },
] as const;
type Tab = (typeof TABS)[number]["id"];

const SEVERITY: Record<Severity, { label: string; tone: "danger" | "warn" | "neutral" }> = {
  alta: { label: "Alta", tone: "danger" },
  media: { label: "Média", tone: "warn" },
  baixa: { label: "Baixa", tone: "neutral" },
};
const CATEGORY: Record<Category, string> = {
  resultado: "Resultado",
  alcance: "Alcance",
  publico: "Público",
  criativo: "Criativo",
  orcamento: "Orçamento",
  alerta: "Alerta",
  outro: "Outro",
};
const STATUS: Record<EvalStatus, string> = { pendente: "Pendente", em_teste: "Em teste", aplicada: "Aplicada", descartada: "Descartada" };
const KIND: Record<Kind, string> = { diario: "Diário", semanal: "Semanal", mensal: "Mensal", manual: "Avulso" };
const ROUTINE: Record<Routine["kind"], { title: string; text: string }> = {
  diario: { title: "Relatório diário", text: "Todo dia: lê o dia anterior, compara com os 7 dias antes, aponta alertas e orientações." },
  semanal: { title: "Revisão semanal de públicos", text: "Toda segunda: últimos 7 dias contra a semana anterior, com idade e gênero, região e posicionamento." },
  mensal: { title: "Fechamento mensal", text: "Todo dia 1: o mês anterior inteiro contra o mês antes dele." },
};

const br = (d: string | null) => (d ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : "–");
const period = (r: { periodStart: string; periodEnd: string }) => (r.periodStart === r.periodEnd ? br(r.periodStart) : `${br(r.periodStart)} a ${br(r.periodEnd)}`);
const addDays = (d: string, n: number) => {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};

export function CampaignsPage() {
  const [params, setParams] = useSearchParams();
  const overview = useResource<Overview>("/api/ads");
  const reportParam = params.get("relatorio");
  const tab = (reportParam ? "relatorios" : (TABS.find((t) => t.id === params.get("aba"))?.id ?? null)) as Tab | null;
  const data = overview.data;
  const shown: Tab = tab ?? "avaliacoes";
  const setTab = (id: Tab) => setParams({ aba: id }, { replace: true });

  return (
    <>
      <PageHeader title="Campanhas" />
      <div className="tabs ads-tabs" role="tablist">
        {TABS.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={shown === t.id} className={`tab${shown === t.id ? " on" : ""}`} onClick={() => setTab(t.id)}>
            {t.label}
            {t.id === "avaliacoes" && data?.open.alta ? <span className="ads-count">{data.open.alta}</span> : null}
          </button>
        ))}
      </div>
      <ErrorNote message={overview.error} />
      {!data ? (
        !overview.error && <Loading />
      ) : shown === "avaliacoes" ? (
        <EvaluationsTab overview={data} onChange={overview.reload} />
      ) : shown === "relatorios" ? (
        <ReportsTab overview={data} reportId={reportParam} open={(id) => setParams(id ? { relatorio: id } : { aba: "relatorios" })} onChange={overview.reload} />
      ) : shown === "agenda" ? (
        <AgendaTab overview={data} onChange={overview.reload} openReport={(id) => setParams({ relatorio: id })} />
      ) : (
        <AccountsTab overview={data} onChange={overview.reload} />
      )}
    </>
  );
}

// ---------- Avaliações ----------

const FILTERS = [
  { id: "abertas", label: "Abertas" },
  { id: "em_teste", label: "Em teste" },
  { id: "aplicada", label: "Aplicadas" },
  { id: "descartada", label: "Descartadas" },
  { id: "", label: "Todas" },
];

function EvaluationsTab({ overview, onChange }: { overview: Overview; onChange: () => void }) {
  const [filter, setFilter] = useState("abertas");
  const [account, setAccount] = useState("");
  const [adding, setAdding] = useState(false);
  const query = new URLSearchParams({ ...(filter && { status: filter }), ...(account && { accountId: account }) }).toString();
  const list = useResource<Evaluation[]>(`/api/ads/evaluations?${query}`);
  const accounts = overview.accounts.filter((a) => a.monitored);
  const order = { alta: 0, media: 1, baixa: 2 };
  const items = useMemo(() => [...(list.data ?? [])].sort((a, b) => (b.lastSeen > a.lastSeen ? 1 : b.lastSeen < a.lastSeen ? -1 : order[a.severity] - order[b.severity])), [list.data]);

  const update = (e: Evaluation) => {
    list.setData((list.data ?? []).map((x) => (x.id === e.id ? e : x)));
    onChange();
  };

  return (
    <div className="ads-section">
      {!overview.connected && (
        <p className="card ads-hint">
          A Meta não está conectada. Você pode importar o relatório exportado do Gerenciador de Anúncios na aba <strong>Relatórios</strong> (grátis, sem conta de desenvolvedor), ou
          conectar o token na aba <strong>Contas e conexão</strong> para as avaliações chegarem sozinhas todo dia.
        </p>
      )}
      <div className="ads-toolbar">
        <div className="segmented small" role="group" aria-label="Situação">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" className={filter === f.id ? "active" : ""} onClick={() => setFilter(f.id)}>
              {f.label}
            </button>
          ))}
        </div>
        {accounts.length > 1 && (
          <select value={account} onChange={(e) => setAccount(e.target.value)} aria-label="Conta">
            <option value="">Todas as contas</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.accountId}>
                {a.client ? `${a.name} (${a.client})` : a.name}
              </option>
            ))}
          </select>
        )}
        <button type="button" className="btn btn-secondary" onClick={() => setAdding(true)}>
          <Icon name="plus" size={16} /> Avaliação manual
        </button>
      </div>
      <ErrorNote message={list.error} />
      {!list.data && !list.error && <Loading />}
      {list.data && !items.length && (
        <Empty title={filter === "abertas" ? "Nenhuma orientação aberta" : "Nada aqui"}>
          {filter === "abertas" ? "Quando o relatório encontrar algo para melhorar, a orientação aparece aqui." : "Troque o filtro para ver outras avaliações."}
        </Empty>
      )}
      <div className="ads-evals">
        {items.map((e) => (
          <EvaluationCard key={e.id} e={e} today={overview.today} onSaved={update} onDeleted={() => (list.reload(), onChange())} />
        ))}
      </div>
      {adding && (
        <EvaluationForm
          accounts={accounts}
          onClose={() => setAdding(false)}
          onCreated={() => {
            setAdding(false);
            list.reload();
            onChange();
          }}
        />
      )}
    </div>
  );
}

function EvaluationCard({ e, today, onSaved, onDeleted }: { e: Evaluation; today: string; onSaved: (e: Evaluation) => void; onDeleted: () => void }) {
  const { toast } = useApp();
  const [note, setNote] = useState(e.note ?? "");
  useEffect(() => setNote(e.note ?? ""), [e.note]);

  async function save(body: Partial<Evaluation>) {
    try {
      onSaved(await api.patch<Evaluation>(`/api/ads/evaluations/${e.id}`, body));
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }
  async function remove() {
    if (!confirm("Excluir esta avaliação?")) return;
    try {
      await api.del(`/api/ads/evaluations/${e.id}`);
      onDeleted();
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  const sev = SEVERITY[e.severity];
  const overdue = e.reviewDate && e.reviewDate <= today && (e.status === "pendente" || e.status === "em_teste");
  return (
    <article className={`card ads-eval sev-${e.severity} st-${e.status}`}>
      <header className="ads-eval-head">
        <Badge tone={sev.tone}>{sev.label}</Badge>
        <span className="chip">{CATEGORY[e.category]}</span>
        <span className="muted small ads-eval-where">{[e.accountName, e.campaignName].filter(Boolean).join(" · ") || "Geral"}</span>
        <span className="muted small ads-eval-seen">
          {e.firstSeen === e.lastSeen ? br(e.lastSeen) : `desde ${br(e.firstSeen)}, visto ${e.occurrences}×`}
        </span>
      </header>
      <h3 className="ads-eval-title">{e.title}</h3>
      {e.diagnosis && <p className="ads-eval-text">{e.diagnosis}</p>}
      {e.recommendation && (
        <p className="ads-eval-rec">
          <strong>O que fazer:</strong> {e.recommendation}
        </p>
      )}
      <div className="ads-eval-actions">
        <label className="ads-inline">
          <span className="muted small">Situação</span>
          <select value={e.status} onChange={(ev) => save({ status: ev.target.value as EvalStatus })}>
            {Object.entries(STATUS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label className="ads-inline">
          <span className={`small ${overdue ? "ads-overdue" : "muted"}`}>{overdue ? "Revisar (vencida)" : "Revisar em"}</span>
          <input type="date" value={e.reviewDate ?? ""} onChange={(ev) => save({ reviewDate: ev.target.value || null })} />
        </label>
        <input
          className="ads-note"
          type="text"
          placeholder="Anotação (o que foi feito, resultado do teste…)"
          value={note}
          maxLength={4000}
          onChange={(ev) => setNote(ev.target.value)}
          onBlur={() => note !== (e.note ?? "") && save({ note: note || null })}
        />
        <button type="button" className="icon-btn" onClick={remove} aria-label="Excluir avaliação" title="Excluir">
          <Icon name="trash" size={16} />
        </button>
      </div>
    </article>
  );
}

function EvaluationForm({ accounts, onClose, onCreated, review }: { accounts: Account[]; onClose: () => void; onCreated: () => void; review?: boolean }) {
  const [form, setForm] = useState({ title: "", category: (review ? "outro" : "publico") as Category, severity: "media" as Severity, accountId: "", campaignName: "", diagnosis: "", recommendation: "", reviewDate: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof form) => (ev: { target: { value: string } }) => setForm({ ...form, [k]: ev.target.value });

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post("/api/ads/evaluations", {
        title: form.title,
        category: form.category,
        severity: form.severity,
        accountId: form.accountId || null,
        campaignName: form.campaignName || null,
        diagnosis: form.diagnosis || null,
        recommendation: form.recommendation || null,
        reviewDate: form.reviewDate || null,
      });
      onCreated();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={review ? "Agendar análise" : "Nova avaliação"}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancelar
          </button>
          <button type="submit" form="ads-eval-form" className="btn btn-primary" disabled={busy}>
            {busy ? "Salvando…" : "Salvar"}
          </button>
        </>
      }
    >
      <form id="ads-eval-form" className="form" onSubmit={submit}>
        <Field label={review ? "O que analisar" : "Título"}>
          <input value={form.title} onChange={set("title")} maxLength={200} required placeholder={review ? "Ex.: conferir o teste de público 25–44 da Cidade Dutra" : "Ex.: testar criativo novo em Reels"} />
        </Field>
        <div className="grid-2">
          <Field label="Conta">
            <select value={form.accountId} onChange={set("accountId")}>
              <option value="">Geral</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.accountId}>
                  {a.client ? `${a.name} (${a.client})` : a.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Campanha (opcional)">
            <input value={form.campaignName} onChange={set("campaignName")} maxLength={300} />
          </Field>
        </div>
        <div className="grid-2">
          <Field label="Tipo">
            <select value={form.category} onChange={set("category")}>
              {Object.entries(CATEGORY).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Prioridade">
            <select value={form.severity} onChange={set("severity")}>
              <option value="alta">Alta</option>
              <option value="media">Média</option>
              <option value="baixa">Baixa</option>
            </select>
          </Field>
        </div>
        {!review && (
          <Field label="Diagnóstico">
            <textarea rows={3} value={form.diagnosis} onChange={set("diagnosis")} maxLength={4000} />
          </Field>
        )}
        <Field label={review ? "Detalhes (opcional)" : "Orientação"}>
          <textarea rows={3} value={form.recommendation} onChange={set("recommendation")} maxLength={4000} />
        </Field>
        <Field label="Data da análise" hint="Aparece na agenda de análise.">
          <input type="date" value={form.reviewDate} onChange={set("reviewDate")} required={review} />
        </Field>
        <ErrorNote message={error} />
      </form>
    </Modal>
  );
}

// ---------- Relatórios ----------

function ReportsTab({ overview, reportId, open, onChange }: { overview: Overview; reportId: string | null; open: (id: string | null) => void; onChange: () => void }) {
  const { toast } = useApp();
  const list = useResource<Report[]>("/api/ads/reports");
  const [kind, setKind] = useState<Kind>("diario");
  const [busy, setBusy] = useState(false);
  const selected = reportId ?? list.data?.find((r) => r.status !== "failed")?.id ?? list.data?.[0]?.id ?? null;

  async function generate() {
    setBusy(true);
    try {
      const r = await api.post<Report>("/api/ads/reports", { kind });
      toast("Relatório em preparo. Leva de alguns segundos a poucos minutos.");
      list.reload();
      open(r.id);
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="ads-reports">
      <aside className="card ads-report-list">
        <div className="ads-generate">
          <select value={kind} onChange={(e) => setKind(e.target.value as Kind)} aria-label="Tipo de relatório" disabled={!overview.connected}>
            <option value="diario">Diário (ontem)</option>
            <option value="semanal">Semanal (7 dias)</option>
            <option value="mensal">Mensal (mês anterior)</option>
          </select>
          <button type="button" className="btn btn-primary" onClick={generate} disabled={busy || !overview.connected}>
            <Icon name="sync" size={16} /> Gerar agora
          </button>
        </div>
        {!overview.connected && <p className="muted small">Sem conexão com a Meta: use a importação do arquivo abaixo.</p>}
        <ImportCard onImported={(id) => (list.reload(), onChange(), open(id))} />
        <ErrorNote message={list.error} />
        {list.data && !list.data.length && <p className="muted small">Nenhum relatório ainda.</p>}
        <ul className="ads-report-items">
          {list.data?.map((r) => (
            <li key={r.id}>
              <button type="button" className={r.id === selected ? "on" : ""} onClick={() => open(r.id)}>
                <span className="ads-report-name">
                  {KIND[r.kind]} · {period(r)}
                </span>
                <span className="muted small">
                  {r.status === "running" ? "gerando…" : r.status === "failed" ? "falhou" : `${r.evaluations} orientação(ões)`} · {formatDue(r.createdAt)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </aside>
      {selected ? (
        <ReportView key={selected} id={selected} onChange={() => (list.reload(), onChange())} onDeleted={() => (list.reload(), open(null))} />
      ) : (
        <Empty title="Sem relatório aberto">Gere um relatório ou espere a rotina diária.</Empty>
      )}
    </div>
  );
}

function ReportView({ id, onChange, onDeleted }: { id: string; onChange: () => void; onDeleted: () => void }) {
  const { data, error, setData } = useResource<Report>(`/api/ads/reports/${id}`);
  const { toast } = useApp();
  useEffect(() => {
    if (data?.status !== "running") return;
    const t = setTimeout(async () => {
      try {
        const next = await api.get<Report>(`/api/ads/reports/${id}`);
        setData(next);
        if (next.status !== "running") onChange();
      } catch {
        setData({ ...data });
      }
    }, 4000);
    return () => clearTimeout(t);
  }, [data, id, setData, onChange]);

  async function remove() {
    if (!confirm("Excluir este relatório? As avaliações que ele criou continuam.")) return;
    try {
      await api.del(`/api/ads/reports/${id}`);
      onDeleted();
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }
  function download() {
    if (!data?.summary) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([data.summary], { type: "text/markdown;charset=utf-8" }));
    a.download = `campanhas-${data.kind}-${data.periodEnd}.md`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  if (error) return <ErrorNote message={error} />;
  if (!data) return <Loading />;
  return (
    <section className="card ads-report">
      <div className="ads-report-head">
        <div>
          <h2 className="section-title">
            Relatório {KIND[data.kind].toLowerCase()} · {period(data)}
          </h2>
          <span className="muted small">Gerado em {formatDue(data.createdAt)}</span>
        </div>
        <div className="seo-actions">
          {data.summary && (
            <>
              <button type="button" className="btn btn-ghost" onClick={download}>
                <Icon name="download" size={16} /> Baixar
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => window.print()}>
                <Icon name="print" size={16} /> Imprimir
              </button>
            </>
          )}
          <button type="button" className="btn btn-danger-ghost" onClick={remove}>
            <Icon name="trash" size={16} /> Excluir
          </button>
        </div>
      </div>
      {data.status === "running" && (
        <div className="ads-running">
          <Loading /> <span className="muted">Lendo as contas na Meta e avaliando as campanhas…</span>
        </div>
      )}
      {data.status === "failed" && <ErrorNote message={`O relatório falhou: ${data.error ?? "erro desconhecido"}`} />}
      {data.summary && (
        <div className="ads-markdown">
          <Markdown source={data.summary} />
        </div>
      )}
    </section>
  );
}

function ImportCard({ onImported }: { onImported: (reportId: string) => void }) {
  const { toast } = useApp();
  const [files, setFiles] = useState<File[]>([]);
  const [kind, setKind] = useState<"diario" | "semanal" | "mensal">("diario");
  const [inputKey, setInputKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!files.length) return setError("Escolha o arquivo exportado.");
    setBusy(true);
    try {
      const rows: AdsFileRow[] = [];
      for (const f of files) {
        try {
          const r = await readAdsFile(f.name, new Uint8Array(await f.arrayBuffer()));
          rows.push(...r.rows);
        } catch (err) {
          throw new Error(`${f.name}: ${(err as Error).message}`);
        }
      }
      if (!rows.length) throw new Error("Nenhuma linha por dia no arquivo. No relatório, use Detalhamento → Tempo → Dia.");
      const r = await api.post<{ id: string; evaluations: number; firstDate: string; lastDate: string }>("/api/ads/imports", {
        kind,
        files: files.map((f) => f.name),
        rows,
      });
      toast(`Arquivo lido (${br(r.firstDate)} a ${br(r.lastDate)}): ${r.evaluations} orientação(ões).`);
      setFiles([]);
      setInputKey((k) => k + 1);
      onImported(r.id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="ads-import" onSubmit={submit}>
      <h3 className="ads-import-title">Importar do Gerenciador de Anúncios</h3>
      <p className="muted small">Sem conta de desenvolvedor: exporte o relatório em CSV ou Excel e envie aqui. Pode mandar mais de um arquivo (campanhas e públicos).</p>
      <input key={inputKey} type="file" multiple accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={(e) => setFiles([...(e.target.files ?? [])])} aria-label="Arquivos do Gerenciador" />
      <div className="ads-generate">
        <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)} aria-label="Tipo de análise do arquivo">
          <option value="diario">Diário (último dia do arquivo)</option>
          <option value="semanal">Semanal (últimos 7 dias)</option>
          <option value="mensal">Mensal (último mês)</option>
        </select>
        <button type="submit" className="btn btn-secondary" disabled={busy || !files.length}>
          <Icon name="upload" size={16} /> {busy ? "Lendo…" : "Importar"}
        </button>
      </div>
      <ErrorNote message={error} />
      <details className="ads-guide">
        <summary>Como exportar (e receber todo dia por e-mail)</summary>
        <ol>
          <li>
            No Gerenciador de Anúncios, abra <strong>Relatórios</strong> (Ads Reporting) → <strong>Criar</strong> → <strong>Tabela dinâmica</strong>.
          </li>
          <li>
            Período: <strong>últimos 14 dias</strong> (para o mensal, os últimos 2 meses). Linhas: <strong>Nome da conta</strong>, <strong>Nome da campanha</strong> e{" "}
            <strong>Dia</strong>.
          </li>
          <li>
            Métricas: Veiculação da campanha, Valor usado, Impressões, Alcance, Frequência, Cliques no link, Resultados e Indicador de resultado.
          </li>
          <li>
            Para as dicas de público, salve mais três cópias do relatório trocando a divisão: <strong>Idade e Gênero</strong>, <strong>Região</strong> e{" "}
            <strong>Plataforma e Posicionamento</strong> (mantenha Dia).
          </li>
          <li>
            <strong>Exportar</strong> → CSV ou Excel (.xlsx). Para receber sozinho, use <strong>Agendar</strong> no relatório salvo: a Meta manda o arquivo por e-mail todo dia, e é só
            enviá-lo aqui.
          </li>
        </ol>
      </details>
    </form>
  );
}

// ---------- Agenda de análise ----------

function nextRun(r: Routine, today: string) {
  const hour = `${String(r.hour).padStart(2, "0")}h`;
  if (!r.active) return "Desligada";
  if (r.kind === "diario") return r.lastRunDate === today ? `Amanhã às ${hour}` : `Hoje às ${hour}`;
  if (r.kind === "semanal") {
    const dow = new Date(`${today}T00:00:00Z`).getUTCDay();
    const monday = addDays(today, -((dow + 6) % 7));
    if (r.lastRunDate === monday) return `Segunda, ${br(addDays(monday, 7))}, às ${hour}`;
    return monday === today ? `Hoje às ${hour}` : "Na próxima hora";
  }
  const first = `${today.slice(0, 7)}-01`;
  if (r.lastRunDate === first) {
    const d = new Date(`${first}T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() + 1);
    return `${br(d.toISOString().slice(0, 10))} às ${hour}`;
  }
  return first === today ? `Hoje às ${hour}` : "Na próxima hora";
}

function AgendaTab({ overview, onChange, openReport }: { overview: Overview; onChange: () => void; openReport: (id: string) => void }) {
  const { toast } = useApp();
  const reviews = useResource<Evaluation[]>("/api/ads/evaluations?status=abertas");
  const [adding, setAdding] = useState(false);
  const upcoming = (reviews.data ?? []).filter((e) => e.reviewDate).sort((a, b) => a.reviewDate!.localeCompare(b.reviewDate!));

  async function patch(kind: Routine["kind"], body: Partial<Routine>) {
    try {
      await api.patch(`/api/ads/routines/${kind}`, body);
      onChange();
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }
  async function setStatus(e: Evaluation, status: EvalStatus) {
    try {
      await api.patch(`/api/ads/evaluations/${e.id}`, { status });
      reviews.reload();
      onChange();
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  return (
    <div className="ads-section">
      <section className="card ads-block">
        <h2 className="section-title">Rotinas automáticas</h2>
        <p className="muted small">
          Rodam sozinhas no servidor, no fuso {overview.timezone}. Cada uma gera um relatório, cria ou atualiza as avaliações e avisa no Telegram e no navegador (se estiverem ligados em
          Configurações).
        </p>
        {!overview.connected && <p className="ads-overdue small">Só começam a rodar depois que a Meta for conectada.</p>}
        <ul className="ads-routines">
          {(overview.routines.length ? overview.routines : (["diario", "semanal", "mensal"] as const).map((kind) => ({ id: kind, kind, active: true, hour: 7, lastRunDate: null, lastReportId: null }))).map((r) => (
            <li key={r.kind}>
              <label className="ads-switch">
                <input type="checkbox" checked={r.active} onChange={(e) => patch(r.kind, { active: e.target.checked })} />
                <span>
                  <strong>{ROUTINE[r.kind].title}</strong>
                  <span className="muted small">{ROUTINE[r.kind].text}</span>
                </span>
              </label>
              <label className="ads-inline">
                <span className="muted small">Horário</span>
                <select value={r.hour} onChange={(e) => patch(r.kind, { hour: Number(e.target.value) })}>
                  {Array.from({ length: 24 }, (_, h) => (
                    <option key={h} value={h}>
                      {String(h).padStart(2, "0")}h
                    </option>
                  ))}
                </select>
              </label>
              <span className="small ads-routine-next">
                <span className="muted">Próxima:</span> {nextRun(r, overview.today)}
                {r.lastReportId && (
                  <button type="button" className="link-btn" onClick={() => openReport(r.lastReportId!)}>
                    último relatório
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section className="card ads-block">
        <div className="ads-block-head">
          <h2 className="section-title">Análises agendadas</h2>
          <button type="button" className="btn btn-secondary" onClick={() => setAdding(true)}>
            <Icon name="plus" size={16} /> Agendar análise
          </button>
        </div>
        <p className="muted small">Orientações em teste ganham revisão em 3 dias (o tempo para a Meta reaprender). Você também pode marcar uma data em qualquer avaliação.</p>
        <ErrorNote message={reviews.error} />
        {reviews.data && !upcoming.length && <p className="muted small">Nenhuma análise com data marcada.</p>}
        <ul className="ads-agenda">
          {upcoming.map((e) => {
            const late = e.reviewDate! < overview.today;
            const today = e.reviewDate === overview.today;
            return (
              <li key={e.id} className={late ? "late" : today ? "today" : ""}>
                <span className="ads-agenda-date">{today ? "Hoje" : br(e.reviewDate)}</span>
                <span className="ads-agenda-main">
                  <strong>{e.title}</strong>
                  <span className="muted small">
                    {[e.accountName, e.campaignName].filter(Boolean).join(" · ") || "Geral"} · {STATUS[e.status]}
                    {late && " · atrasada"}
                  </span>
                </span>
                <span className="ads-agenda-actions">
                  <button type="button" className="btn btn-ghost" onClick={() => setStatus(e, "aplicada")}>
                    Concluir
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
      </section>
      {adding && (
        <EvaluationForm
          review
          accounts={overview.accounts.filter((a) => a.monitored)}
          onClose={() => setAdding(false)}
          onCreated={() => {
            setAdding(false);
            reviews.reload();
            onChange();
          }}
        />
      )}
    </div>
  );
}

// ---------- Contas e conexão ----------

const ACCOUNT_STATUS: Record<number, string> = { 1: "Ativa", 2: "Desativada", 3: "Pagamento pendente", 7: "Em análise", 9: "Em período de carência", 100: "Encerramento pendente", 101: "Encerrada" };

function AccountsTab({ overview, onChange }: { overview: Overview; onChange: () => void }) {
  const { toast, me } = useApp();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [replace, setReplace] = useState(false);
  const canEdit = me.workspace.role === "owner" || me.workspace.role === "admin";

  async function connect(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.put<{ owner: string }>("/api/ads/token", { token });
      toast(`Meta conectada (${r.owner}).`);
      setToken("");
      setReplace(false);
      onChange();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function disconnect() {
    if (!confirm("Desconectar a Meta? As rotinas param até você colar um token de novo. Avaliações e relatórios continuam.")) return;
    try {
      await api.del("/api/ads/token");
      onChange();
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }
  async function refresh() {
    setBusy(true);
    try {
      const r = await api.post<{ accounts: number }>("/api/ads/accounts/refresh", {});
      toast(`${r.accounts} conta(s) encontradas.`);
      onChange();
    } catch (err) {
      toast((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="ads-section">
      <section className="card ads-block">
        <h2 className="section-title">Conexão com a Meta</h2>
        {overview.connected ? (
          <p>
            <Badge tone={overview.lastError ? "danger" : "ok"}>{overview.lastError ? "Com erro" : "Conectada"}</Badge>{" "}
            {overview.tokenOwner && <>Token de <strong>{overview.tokenOwner}</strong> (termina em …{overview.tokenHint}). </>}
            {overview.lastSyncAt && <span className="muted small">Contas atualizadas em {formatDue(overview.lastSyncAt)}.</span>}
          </p>
        ) : (
          <p className="muted">Ainda não conectada. A Central lê as campanhas pela API de Marketing da Meta, que é gratuita, e só com permissão de leitura: nada é alterado nos anúncios.</p>
        )}
        {!overview.connected && (
          <p className="ads-hint">
            Sem conta de desenvolvedor da Meta (ou com ela suspensa)? Não precisa do token: na aba <strong>Relatórios</strong>, importe o relatório exportado do Gerenciador de
            Anúncios em CSV ou Excel. As avaliações e a agenda funcionam igual.
          </p>
        )}
        {overview.lastError && <ErrorNote message={overview.lastError} />}
        {!overview.encryption && <ErrorNote message="Falta a variável TOKEN_ENCRYPTION_KEY no servidor para guardar o token com segurança." />}
        {canEdit && (!overview.connected || replace) && (
          <form className="form ads-token" onSubmit={connect}>
            <Field label="Token de acesso da Meta (somente leitura, ads_read)" hint="Gerado em Configurações do negócio → Usuários do sistema. O passo a passo está logo abaixo.">
              <input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} placeholder="EAAG…" disabled={busy} />
            </Field>
            <ErrorNote message={error} />
            <div className="seo-actions">
              <button type="submit" className="btn btn-primary" disabled={busy || token.trim().length < 20}>
                {busy ? "Conferindo…" : "Conectar"}
              </button>
              {replace && (
                <button type="button" className="btn btn-ghost" onClick={() => setReplace(false)}>
                  Cancelar
                </button>
              )}
            </div>
          </form>
        )}
        {canEdit && overview.connected && !replace && (
          <div className="seo-actions">
            <button type="button" className="btn btn-secondary" onClick={refresh} disabled={busy}>
              <Icon name="sync" size={16} /> Atualizar contas
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setReplace(true)}>
              Trocar token
            </button>
            <button type="button" className="btn btn-danger-ghost" onClick={disconnect}>
              Desconectar
            </button>
          </div>
        )}
        <details className="ads-guide" open={!overview.connected}>
          <summary>Como gerar o token (grátis, uma vez só)</summary>
          <ol>
            <li>
              Em <strong>developers.facebook.com</strong> → Meus apps → Criar app. Tipo <em>Empresa</em> (Business), ligado ao Business Manager da Omega. Não precisa publicar o app.
            </li>
            <li>No app, adicione o produto <strong>API de Marketing</strong> (Marketing API).</li>
            <li>
              Em <strong>business.facebook.com</strong> → Configurações do negócio → Usuários → <strong>Usuários do sistema</strong> → Adicionar. Nome: “Central”, função{" "}
              <em>Funcionário</em> (Employee).
            </li>
            <li>
              Ainda no usuário do sistema: <strong>Atribuir ativos</strong> → Contas de anúncios → marque as contas a acompanhar com a permissão <em>Ver desempenho</em> (somente
              leitura).
            </li>
            <li>
              Clique em <strong>Gerar novo token</strong>, escolha o app criado, validade <em>Nunca</em>, e marque só a permissão <strong>ads_read</strong>. Copie o token.
            </li>
            <li>Cole o token aqui em cima e clique em Conectar. A Central confere o token, lista as contas e já liga as rotinas.</li>
          </ol>
          <p className="muted small">
            O token fica guardado cifrado no banco da Central. Com só ads_read, ele não consegue criar, pausar ou alterar anúncios, mesmo que alguém tente.
          </p>
        </details>
      </section>

      {overview.accounts.length > 0 && (
        <section className="card ads-block">
          <h2 className="section-title">Contas de anúncios</h2>
          <p className="muted small">
            Marque as contas que entram nos relatórios. “Cliente ou unidade” e “Meta de custo” deixam as orientações mais precisas: com meta, o avaliador avisa quando o custo por
            resultado passar dela e sugere escalar quando estiver bem abaixo.
          </p>
          <div className="table-wrap">
            <table className="ads-accounts">
              <thead>
                <tr>
                  <th>Monitorar</th>
                  <th>Conta</th>
                  <th>Cliente ou unidade</th>
                  <th>Meta de custo por resultado (R$)</th>
                  <th>Situação</th>
                </tr>
              </thead>
              <tbody>
                {overview.accounts.map((a) => (
                  <AccountRow key={a.id} a={a} onChange={onChange} />
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}

function AccountRow({ a, onChange }: { a: Account; onChange: () => void }) {
  const { toast } = useApp();
  const [client, setClient] = useState(a.client ?? "");
  const [goal, setGoal] = useState(a.costGoal != null ? String(a.costGoal).replace(".", ",") : "");
  async function save(body: Partial<Account>) {
    try {
      await api.patch(`/api/ads/accounts/${a.id}`, body);
      onChange();
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }
  const saveGoal = () => {
    const n = goal.trim() ? Number(goal.replace(/\./g, "").replace(",", ".")) : null;
    if (n !== null && !(n > 0)) return toast("Meta de custo inválida.", "error");
    if (n !== a.costGoal) save({ costGoal: n });
  };
  return (
    <tr className={a.monitored ? "" : "muted"}>
      <td>
        <input type="checkbox" checked={a.monitored} onChange={(e) => save({ monitored: e.target.checked })} aria-label={`Monitorar ${a.name}`} />
      </td>
      <td>
        <strong>{a.name}</strong>
        <div className="muted small">act_{a.accountId}</div>
        {a.lastError && <div className="ads-overdue small">{a.lastError}</div>}
      </td>
      <td>
        <input value={client} maxLength={120} onChange={(e) => setClient(e.target.value)} onBlur={() => client !== (a.client ?? "") && save({ client: client || null })} placeholder="Ex.: Omega Cidade Dutra" />
      </td>
      <td>
        <input value={goal} inputMode="decimal" onChange={(e) => setGoal(e.target.value)} onBlur={saveGoal} placeholder="Ex.: 5,00" className="ads-goal" />
      </td>
      <td>{ACCOUNT_STATUS[a.accountStatus ?? 0] ?? "–"}</td>
    </tr>
  );
}

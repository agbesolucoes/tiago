import { useEffect, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router";
import { api } from "../api";
import { Icon } from "../components/Icon";
import { Markdown, parseMarkdown, slug } from "../components/Markdown";
import { Badge, ErrorNote, Loading, PageHeader } from "../components/ui";
import { useApp, useResource } from "../state";
import { formatDue } from "../time";

type Status = "collecting" | "analyzing" | "ready" | "failed";

interface Scores {
  total: number | null;
  classification: string | null;
  company: string | null;
  categories: { name: string; score: number | null; max: number; justification: string }[];
  coverage: string | null;
}

interface Audit {
  id: string;
  url: string;
  title: string | null;
  status: Status;
  error: string | null;
  score: number | null;
  classification: string | null;
  report?: string | null;
  scores?: Scores | null;
  evidence?: { outrasPaginas?: { url: string }[]; urlFinal?: string; pageSpeed?: Record<string, { error?: string }> } | null;
  createdAt: string;
  updatedAt: string;
}

interface Overview {
  enabled: boolean;
  pageSpeedKey: boolean;
  audits: Audit[];
}

const statusInfo: Record<Status, { label: string; tone: "neutral" | "accent" | "warn" | "danger" | "ok" }> = {
  collecting: { label: "Lendo o site", tone: "accent" },
  analyzing: { label: "Analisando", tone: "accent" },
  ready: { label: "Pronto", tone: "ok" },
  failed: { label: "Falhou", tone: "danger" },
};

/** Faixas do prompt: 0–39 crítico, 40–59 insatisfatório, 60–74 regular, 75–89 bom, 90–100 excelente. */
function band(score: number | null) {
  if (score === null) return { label: "Sem nota", tone: "neutral" as const };
  if (score < 40) return { label: "Crítico", tone: "danger" as const };
  if (score < 60) return { label: "Insatisfatório", tone: "warn" as const };
  if (score < 75) return { label: "Regular", tone: "warn" as const };
  if (score < 90) return { label: "Bom", tone: "ok" as const };
  return { label: "Excelente", tone: "ok" as const };
}

export function SeoPage() {
  const [params, setParams] = useSearchParams();
  const auditId = params.get("auditoria");
  const overview = useResource<Overview>("/api/seo");
  const open = (id: string | null) => setParams(id ? { auditoria: id } : {});

  return (
    <>
      <PageHeader title="Avaliador de SEO">
        {auditId && (
          <button type="button" className="btn btn-secondary" onClick={() => open(null)}>
            <Icon name="plus" size={16} /> Nova auditoria
          </button>
        )}
      </PageHeader>
      <ErrorNote message={overview.error} />
      {!overview.data && !overview.error && <Loading />}
      {overview.data && (
        <div className="seo">
          {!overview.data.enabled && (
            <div className="card secretary-off">
              <Icon name="alert" size={18} />
              <div>
                <strong>O avaliador de SEO ainda não está ligado.</strong>
                <p className="muted small">Falta a chave da API do Claude (ANTHROPIC_API_KEY) nas variáveis do servidor. Depois de salvar a chave, reimplante o app.</p>
              </div>
            </div>
          )}
          {auditId ? (
            <AuditView key={auditId} id={auditId} onChange={overview.reload} onDeleted={() => (overview.reload(), open(null))} />
          ) : (
            overview.data.enabled && <NewAudit onCreated={(a) => (overview.reload(), open(a.id))} />
          )}
          <History audits={overview.data.audits} current={auditId} onOpen={open} />
        </div>
      )}
    </>
  );
}

function NewAudit({ onCreated }: { onCreated: (a: Audit) => void }) {
  const { toast } = useApp();
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!url.trim()) return setError("Cole o link do site.");
    setBusy(true);
    try {
      const audit = await api.post<Audit>("/api/seo/audits", { url });
      toast("Auditoria iniciada.");
      onCreated(audit);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card seo-new form" onSubmit={submit}>
      <div>
        <h2 className="section-title">Auditar um site</h2>
        <p className="muted small">
          Envie o link do site que deseja analisar. Será feita uma auditoria completa de SEO, performance, concorrência, experiência do usuário e conversões, com um diagnóstico
          estratégico e um plano de melhorias priorizado.
        </p>
      </div>
      <div className="seo-url">
        <input type="text" inputMode="url" autoComplete="url" placeholder="https://www.exemplo.com.br" value={url} onChange={(e) => setUrl(e.target.value)} disabled={busy} aria-label="Link do site" maxLength={2000} />
        <button type="submit" className="btn btn-primary" disabled={busy}>
          <Icon name="search" size={16} /> {busy ? "Iniciando…" : "Auditar site"}
        </button>
      </div>
      <ErrorNote message={error} />
    </form>
  );
}

function AuditView({ id, onChange, onDeleted }: { id: string; onChange: () => void; onDeleted: () => void }) {
  const { data, error, setData } = useResource<Audit>(`/api/seo/audits/${id}`);
  const { toast } = useApp();

  // Enquanto trabalha, consulta de novo a cada poucos segundos.
  useEffect(() => {
    if (data?.status !== "collecting" && data?.status !== "analyzing") return;
    const t = setTimeout(async () => {
      try {
        const next = await api.get<Audit>(`/api/seo/audits/${id}`);
        setData(next);
        if (next.status !== data.status) onChange();
      } catch {
        setData({ ...data });
      }
    }, 5000);
    return () => clearTimeout(t);
  }, [data, id, setData, onChange]);

  async function retry() {
    try {
      setData(await api.post<Audit>(`/api/seo/audits/${id}/retry`, {}));
      onChange();
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }

  async function remove() {
    if (!confirm("Excluir esta auditoria?")) return;
    try {
      await api.del(`/api/seo/audits/${id}`);
      toast("Auditoria excluída.");
      onDeleted();
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }

  function download() {
    if (!data?.report) return;
    const blob = new Blob([`# Auditoria de SEO: ${data.title ?? data.url}\n\n${data.url} · ${formatDue(data.createdAt)}\n\n${data.report}\n`], { type: "text/markdown;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `auditoria-seo-${slug(data.title ?? new URL(data.url).hostname)}.md`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  if (error) return <ErrorNote message={error} />;
  if (!data) return <Loading />;
  const pages = data.evidence ? [data.evidence.urlFinal, ...(data.evidence.outrasPaginas ?? []).map((p) => p.url)].filter(Boolean) : [];
  const toc = data.report ? parseMarkdown(data.report).filter((b) => b.kind === "heading" && b.level <= 2) : [];

  return (
    <section className="card seo-audit">
      <header className="secretary-draft-head">
        <div>
          <h2 className="section-title">{data.title ?? data.url}</h2>
          <p className="muted small">
            <a href={data.url} target="_blank" rel="noopener noreferrer">
              {data.url}
            </a>{" "}
            · {formatDue(data.createdAt)}
          </p>
        </div>
        <Badge tone={statusInfo[data.status].tone}>{statusInfo[data.status].label}</Badge>
      </header>

      {data.status === "collecting" && (
        <div className="loading" role="status">
          <span className="spinner" /> Lendo o site: páginas principais, robots.txt, sitemap, links quebrados e Google PageSpeed (celular e computador). Costuma levar de 1 a 3 minutos.
        </div>
      )}
      {data.status === "analyzing" && (
        <div className="loading" role="status">
          <span className="spinner" /> O analista está pesquisando concorrentes, presença no Google e palavras-chave e escrevendo o relatório. Costuma levar de 5 a 15 minutos; pode sair desta
          tela, o relatório fica guardado aqui.
        </div>
      )}
      {data.status === "failed" && (
        <>
          <ErrorNote message={`Não deu certo: ${data.error ?? "erro desconhecido"}.`} />
          <div className="seo-actions">
            <button type="button" className="btn btn-secondary" onClick={retry}>
              <Icon name="sync" size={16} /> Tentar de novo
            </button>
            <button type="button" className="btn btn-danger-ghost" onClick={remove}>
              <Icon name="trash" size={16} /> Excluir
            </button>
          </div>
        </>
      )}

      {data.status === "ready" && (
        <>
          <div className="seo-actions no-print">
            <button type="button" className="btn btn-secondary" onClick={download}>
              <Icon name="download" size={16} /> Baixar (.md)
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => window.print()}>
              <Icon name="print" size={16} /> Imprimir ou salvar PDF
            </button>
            <button type="button" className="btn btn-danger-ghost" onClick={remove}>
              <Icon name="trash" size={16} /> Excluir
            </button>
          </div>
          {data.scores && <ScoreBoard scores={data.scores} />}
          {toc.length > 2 && (
            <nav className="seo-toc no-print" aria-label="Seções do relatório">
              {toc.map((b, i) =>
                b.kind === "heading" ? (
                  <a key={i} href={`#${slug(b.text.replace(/[*_`]/g, ""))}`}>
                    {b.text.replace(/[*_`]/g, "")}
                  </a>
                ) : null,
              )}
            </nav>
          )}
          {data.report && <Markdown source={data.report} />}
          {pages.length > 0 && (
            <details className="seo-pages small muted">
              <summary>Páginas lidas diretamente pela Central ({pages.length})</summary>
              <ul>
                {pages.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </section>
  );
}

function ScoreBoard({ scores }: { scores: Scores }) {
  const b = band(scores.total);
  return (
    <div className="seo-score">
      <div className={`seo-total tone-${b.tone}`}>
        <span className="seo-total-num">{scores.total ?? "–"}</span>
        <span className="seo-total-of">de 100</span>
        <strong>{scores.classification ?? b.label}</strong>
      </div>
      <ul className="seo-cats">
        {scores.categories.map((c) => {
          const pct = c.score !== null && c.max ? Math.max(0, Math.min(100, (c.score / c.max) * 100)) : 0;
          const tone = c.score === null ? "neutral" : pct < 40 ? "danger" : pct < 75 ? "warn" : "ok";
          return (
            <li key={c.name} title={c.justification}>
              <div className="seo-cat-head">
                <span>{c.name}</span>
                <span className="muted">{c.score === null ? "não verificável" : `${c.score} / ${c.max}`}</span>
              </div>
              <div className="seo-bar">
                <span className={`seo-bar-fill fill-${tone}`} style={{ width: `${pct}%` }} />
              </div>
              <p className="small muted">{c.justification}</p>
            </li>
          );
        })}
      </ul>
      {scores.coverage && <p className="small muted seo-coverage">Cobertura: {scores.coverage}</p>}
    </div>
  );
}

function History({ audits, current, onOpen }: { audits: Audit[]; current: string | null; onOpen: (id: string) => void }) {
  if (!audits.length) return null;
  return (
    <section className="card secretary-recent no-print">
      <h2 className="section-title">Auditorias anteriores</h2>
      <ul>
        {audits.map((a) => {
          const b = band(a.score);
          return (
            <li key={a.id}>
              <button type="button" className={`secretary-recent-item${a.id === current ? " current" : ""}`} onClick={() => onOpen(a.id)}>
                <span className="seo-recent-main">
                  <strong>{a.title ?? a.url}</strong>
                  <span className="muted small">
                    {a.url} · {formatDue(a.createdAt)}
                  </span>
                </span>
                {a.status === "ready" ? <Badge tone={b.tone}>{a.score !== null ? `${a.score} · ${a.classification ?? b.label}` : "Pronto"}</Badge> : <Badge tone={statusInfo[a.status].tone}>{statusInfo[a.status].label}</Badge>}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

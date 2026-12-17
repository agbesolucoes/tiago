import { useMemo, useRef, useState, type DragEvent, type FormEvent } from "react";
import { useSearchParams } from "react-router";
import { api, qs } from "../api";
import { Attachments, formatSize, uploadFile, useDriveReady } from "../components/Attachments";
import { Icon } from "../components/Icon";
import { Empty, ErrorNote, Field, Loading, Modal, PageHeader } from "../components/ui";
import { useApp, useResource } from "../state";
import { addDays, formatDue, today } from "../time";
import { noteColorLabel, type BoardNote, type CalendarEvent, type NoteBoard, type NoteColor, type NoteColumn } from "../types";

/** Posição entre dois vizinhos (ou antes/depois de um só), para inserir sem renumerar tudo. */
function between(prev: number | undefined, next: number | undefined) {
  if (prev === undefined && next === undefined) return 1;
  if (prev === undefined) return next! - 1;
  if (next === undefined) return prev + 1;
  return (prev + next) / 2;
}

/** Compromissos de 6 meses para trás e 3 para frente, um por id, para ligar anotações a reuniões. */
function useMeetings() {
  const from = addDays(today(), -180);
  const to = addDays(today(), 90);
  const { data } = useResource<CalendarEvent[]>(`/api/events${qs({ from, to })}`);
  return useMemo(() => {
    const byId = new Map<string, CalendarEvent>();
    for (const ev of data ?? []) if (!byId.has(ev.id)) byId.set(ev.id, ev);
    return byId;
  }, [data]);
}

function meetingLabel(ev: CalendarEvent) {
  return `${formatDue(ev.startAt)} · ${ev.title}`;
}

export function NotesPage() {
  const { projects, projectName, toast } = useApp();
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "";
  const projectId = params.get("projeto") ?? "";
  const { data: board, error, reload, setData } = useResource<NoteBoard>(`/api/note-board${qs({ q, projectId })}`);
  const meetings = useMeetings();
  const [editing, setEditing] = useState<BoardNote | { columnId: string } | null>(null);
  const [dragOver, setDragOver] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);

  const set = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };

  const columns = board?.columns ?? [];
  const notesIn = (columnId: string) => (board?.notes ?? []).filter((n) => n.columnId === columnId);

  /** Move a anotação para a coluna, antes do cartão `beforeId` (ou para o fim). */
  async function move(note: BoardNote, columnId: string, beforeId?: string) {
    if (beforeId === note.id) return;
    const others = notesIn(columnId).filter((n) => n.id !== note.id);
    const idx = beforeId ? others.findIndex((n) => n.id === beforeId) : -1;
    const position = idx >= 0 ? between(others[idx - 1]?.position, others[idx].position) : between(others.at(-1)?.position, undefined);
    if (note.columnId === columnId && note.position === position) return;
    setData((b) => b && { ...b, notes: b.notes.map((n) => (n.id === note.id ? { ...n, columnId, position } : n)).sort((x, y) => x.position - y.position) });
    try {
      await api.patch(`/api/board-notes/${note.id}`, { columnId, position });
    } catch (e) {
      toast((e as Error).message, "error");
      reload();
    }
  }

  async function addColumn() {
    try {
      await api.post("/api/note-columns", { title: "Nova coluna" });
      reload();
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }

  async function renameColumn(col: NoteColumn, title: string) {
    setRenaming(null);
    if (!title.trim() || title.trim() === col.title) return;
    setData((b) => b && { ...b, columns: b.columns.map((c) => (c.id === col.id ? { ...c, title: title.trim() } : c)) });
    try {
      await api.patch(`/api/note-columns/${col.id}`, { title });
    } catch (e) {
      toast((e as Error).message, "error");
      reload();
    }
  }

  async function shiftColumn(col: NoteColumn, dir: -1 | 1) {
    const i = columns.findIndex((c) => c.id === col.id);
    const j = i + dir;
    if (j < 0 || j >= columns.length) return;
    // Troca de lugar com o vizinho: fica entre o vizinho e o próximo depois dele.
    const position = dir < 0 ? between(columns[j - 1]?.position, columns[j].position) : between(columns[j].position, columns[j + 1]?.position);
    setData((b) => b && { ...b, columns: b.columns.map((c) => (c.id === col.id ? { ...c, position } : c)).sort((x, y) => x.position - y.position) });
    try {
      await api.patch(`/api/note-columns/${col.id}`, { position });
    } catch (e) {
      toast((e as Error).message, "error");
      reload();
    }
  }

  async function deleteColumn(col: NoteColumn) {
    if (notesIn(col.id).length > 0 && !q && !projectId) {
      toast("Mova ou apague as anotações desta coluna antes de excluí-la.", "error");
      return;
    }
    if (!confirm(`Excluir a coluna “${col.title}”?`)) return;
    try {
      await api.del(`/api/note-columns/${col.id}`);
      reload();
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }

  const dropped = (e: DragEvent, columnId: string, beforeId?: string) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(null);
    const note = board?.notes.find((n) => n.id === e.dataTransfer.getData("text/note-id"));
    if (note) move(note, columnId, beforeId);
  };

  const filtered = !!(q || projectId);

  return (
    <>
      <PageHeader title="Anotações">
        <button type="button" className="btn btn-secondary" onClick={addColumn}>
          <Icon name="columns" size={16} /> Nova coluna
        </button>
        <button type="button" className="btn btn-primary" disabled={!columns.length} onClick={() => setEditing({ columnId: columns[0].id })}>
          <Icon name="plus" size={16} /> Nova anotação
        </button>
      </PageHeader>

      <div className="filters">
        <input type="search" placeholder="Buscar nas anotações" value={q} onChange={(e) => set("q", e.target.value)} aria-label="Buscar nas anotações" />
        <select value={projectId} onChange={(e) => set("projeto", e.target.value)} aria-label="Projeto">
          <option value="">Todos os projetos</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>{p.title}</option>
          ))}
        </select>
        {filtered && (
          <button type="button" className="btn btn-ghost small" onClick={() => setParams({}, { replace: true })}>
            Limpar filtros
          </button>
        )}
      </div>

      <ErrorNote message={error} />
      {!board && !error && <Loading />}
      {board && columns.length === 0 && (
        <Empty title="Nenhuma coluna no quadro.">
          <button type="button" className="btn btn-primary" onClick={addColumn}>Criar coluna</button>
        </Empty>
      )}
      {board && columns.length > 0 && (
        <div className="kanban notes-board">
          {columns.map((col, i) => {
            const list = notesIn(col.id);
            return (
              <section
                key={col.id}
                className={`kanban-col${dragOver === col.id ? " drag-over" : ""}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(col.id);
                }}
                onDragLeave={() => setDragOver(null)}
                onDrop={(e) => dropped(e, col.id)}
              >
                <header className="kanban-head notes-col-head">
                  {renaming === col.id ? (
                    <input
                      className="notes-col-rename"
                      defaultValue={col.title}
                      maxLength={60}
                      autoFocus
                      aria-label="Nome da coluna"
                      onBlur={(e) => renameColumn(col, e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") e.currentTarget.blur();
                        if (e.key === "Escape") setRenaming(null);
                      }}
                    />
                  ) : (
                    <button type="button" className="notes-col-title" onClick={() => setRenaming(col.id)} title="Renomear coluna">
                      {col.title} <span className="count">{list.length}</span>
                    </button>
                  )}
                  <span className="notes-col-actions">
                    <button type="button" className="icon-btn small" onClick={() => shiftColumn(col, -1)} disabled={i === 0} aria-label={`Mover ${col.title} para a esquerda`} title="Mover para a esquerda">
                      <Icon name="left" size={15} />
                    </button>
                    <button type="button" className="icon-btn small" onClick={() => shiftColumn(col, 1)} disabled={i === columns.length - 1} aria-label={`Mover ${col.title} para a direita`} title="Mover para a direita">
                      <Icon name="right" size={15} />
                    </button>
                    <button type="button" className="icon-btn small" onClick={() => deleteColumn(col)} aria-label={`Excluir ${col.title}`} title="Excluir coluna">
                      <Icon name="trash" size={15} />
                    </button>
                  </span>
                </header>
                <div className="kanban-cards">
                  {list.map((n) => (
                    <article
                      key={n.id}
                      className={`kanban-card note-card note-${n.color}`}
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData("text/note-id", n.id);
                        e.dataTransfer.effectAllowed = "move";
                      }}
                      onDragOver={(e) => {
                        e.preventDefault();
                        setDragOver(col.id);
                      }}
                      onDrop={(e) => dropped(e, col.id, n.id)}
                    >
                      <button type="button" className="kanban-open" onClick={() => setEditing(n)}>
                        <span className="task-title">{n.title}</span>
                        {n.body && <span className="note-body clamp-4">{n.body}</span>}
                      </button>
                      {(n.projectId || n.eventId || !!n.attachmentCount) && (
                        <div className="kanban-meta">
                          {!!n.attachmentCount && (
                            <span className="chip" title={`${n.attachmentCount} anexo(s)`}><Icon name="paperclip" size={12} /> {n.attachmentCount}</span>
                          )}
                          {n.projectId && <span className="chip"><Icon name="folder" size={12} /> {projectName(n.projectId)}</span>}
                          {n.eventId && meetings.get(n.eventId) && (
                            <span className="chip"><Icon name="calendar" size={12} /> {meetingLabel(meetings.get(n.eventId)!)}</span>
                          )}
                        </div>
                      )}
                      {/* No celular não há arrastar: o seletor move o cartão. */}
                      <select className="kanban-move" value={n.columnId} onChange={(e) => move(n, e.target.value)} aria-label={`Mover ${n.title}`}>
                        {columns.map((c) => (
                          <option key={c.id} value={c.id}>{c.title}</option>
                        ))}
                      </select>
                    </article>
                  ))}
                  {list.length === 0 && <p className="kanban-empty">{filtered ? "Nada com esses filtros" : "Arraste anotações para cá"}</p>}
                  <button type="button" className="btn btn-ghost small notes-add" onClick={() => setEditing({ columnId: col.id })}>
                    <Icon name="plus" size={14} /> Adicionar
                  </button>
                </div>
              </section>
            );
          })}
        </div>
      )}

      {editing && (
        <NoteForm
          note={"id" in editing ? editing : undefined}
          columnId={editing.columnId}
          columns={columns}
          meetings={meetings}
          defaultProjectId={projectId}
          onClose={() => setEditing(null)}
          onSaved={reload}
        />
      )}
    </>
  );
}

function NoteForm({
  note,
  columnId,
  columns,
  meetings,
  defaultProjectId,
  onClose,
  onSaved,
}: {
  note?: BoardNote;
  columnId: string;
  columns: NoteColumn[];
  meetings: Map<string, CalendarEvent>;
  defaultProjectId: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { projects, toast } = useApp();
  const [title, setTitle] = useState(note?.title ?? "");
  const [body, setBody] = useState(note?.body ?? "");
  const [column, setColumn] = useState(columnId);
  const [color, setColor] = useState<NoteColor>(note?.color ?? "none");
  const [projectId, setProjectId] = useState(note?.projectId ?? defaultProjectId);
  const [eventId, setEventId] = useState(note?.eventId ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Anotação nova ainda não existe: os arquivos ficam na fila e sobem logo depois de criar.
  const [pending, setPending] = useState<File[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const lastCount = useRef(note?.attachmentCount ?? 0);
  const { drive, ready: driveReady } = useDriveReady();

  const meetingList = useMemo(() => [...meetings.values()].sort((a, b) => b.startAt.localeCompare(a.startAt)), [meetings]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const data = { title, body: body || null, color, projectId: projectId || null, eventId: eventId || null };
      if (note) await api.patch(`/api/board-notes/${note.id}`, { ...data, ...(column !== note.columnId && { columnId: column }) });
      else {
        const created = await api.post<BoardNote>("/api/board-notes", { ...data, columnId: column });
        let failed = 0;
        for (const file of pending) {
          try {
            await uploadFile("note", created.id, file);
          } catch (err) {
            failed++;
            toast(`${file.name}: ${(err as Error).message}`, "error");
          }
        }
        if (failed) {
          onSaved();
          onClose();
          return;
        }
      }
      toast(note ? "Anotação salva." : pending.length ? "Anotação criada com os anexos." : "Anotação criada.");
      onSaved();
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!note || !confirm(`Excluir a anotação “${note.title}”?`)) return;
    try {
      await api.del(`/api/board-notes/${note.id}`);
      toast("Anotação excluída.");
      onSaved();
      onClose();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <Modal
      title={note ? "Editar anotação" : "Nova anotação"}
      onClose={onClose}
      footer={
        <>
          {note && (
            <button type="button" className="btn btn-danger-ghost" onClick={remove}>
              Excluir
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancelar
          </button>
          <button type="submit" form="note-form" className="btn btn-primary" disabled={saving}>
            {saving ? (pending.length ? "Enviando anexos…" : "Salvando…") : "Salvar"}
          </button>
        </>
      }
    >
      <form id="note-form" onSubmit={submit} className="form">
        <ErrorNote message={error} />
        <Field label="Título">
          <input value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={200} placeholder="Ex.: Reunião com fornecedor" />
        </Field>
        <Field label="Anotação">
          <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={10} placeholder="Escreva aqui o que foi falado, ideias, próximos passos…" />
        </Field>
        <div className="grid-2">
          <Field label="Coluna">
            <select value={column} onChange={(e) => setColumn(e.target.value)}>
              {columns.map((c) => (
                <option key={c.id} value={c.id}>{c.title}</option>
              ))}
            </select>
          </Field>
          <Field label="Cor">
            <select value={color} onChange={(e) => setColor(e.target.value as NoteColor)}>
              {Object.entries(noteColorLabel).map(([v, l]) => (
                <option key={v} value={v}>{l}</option>
              ))}
            </select>
          </Field>
          <Field label="Projeto" hint="Opcional">
            <select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
              <option value="">Nenhum</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>{p.title}</option>
              ))}
            </select>
          </Field>
          <Field label="Reunião" hint="Opcional: um compromisso da agenda">
            <select value={eventId} onChange={(e) => setEventId(e.target.value)}>
              <option value="">Nenhuma</option>
              {eventId && !meetings.has(eventId) && <option value={eventId}>Compromisso ligado</option>}
              {meetingList.map((ev) => (
                <option key={ev.id} value={ev.id}>{meetingLabel(ev)}</option>
              ))}
            </select>
          </Field>
        </div>
        {note ? (
          <Attachments kind="note" parentId={note.id} onChange={(n) => {
            // Atualiza o clipe do cartão quando a quantidade de anexos muda.
            if (n !== lastCount.current) onSaved();
            lastCount.current = n;
          }} />
        ) : (
          <div className="attachments">
            <div className="attachments-head">
              <span className="field-label">Anexos</span>
              {driveReady && (
                <div className="attachments-actions">
                  <button type="button" className="btn btn-ghost small" onClick={() => fileInput.current?.click()}>
                    <Icon name="paperclip" size={14} /> Anexar arquivos
                  </button>
                  <input
                    ref={fileInput}
                    type="file"
                    multiple
                    hidden
                    onChange={(e) => {
                      const files = Array.from(e.target.files ?? []);
                      setPending((p) => [...p, ...files]);
                      e.target.value = "";
                    }}
                  />
                </div>
              )}
            </div>
            {pending.length > 0 && (
              <ul className="attachment-list attachment-pending">
                {pending.map((f, i) => (
                  <li key={`${f.name}-${i}`}>
                    <Icon name="file" size={16} />
                    <span className="grow">{f.name}</span>
                    <span className="muted small">{formatSize(f.size)}</span>
                    <button type="button" className="icon-btn small" onClick={() => setPending((p) => p.filter((_, j) => j !== i))} aria-label={`Tirar ${f.name}`}>
                      <Icon name="x" size={14} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {driveReady && pending.length === 0 && <p className="muted small">Os arquivos são enviados ao salvar e ficam na pasta Anotações da Central no seu Drive.</p>}
            {drive && !driveReady && (
              <p className="muted small">
                {drive.connected ? "Conecte o Google de novo em Configurações e autorize o Drive para anexar arquivos." : "Conecte o Google em Configurações para anexar arquivos do Drive."}
              </p>
            )}
          </div>
        )}
      </form>
    </Modal>
  );
}

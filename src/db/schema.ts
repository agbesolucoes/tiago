import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

// Datas são inteiros em milissegundos UTC. A apresentação usa o fuso do workspace.
const now = () => integer({ mode: "number" }).notNull().default(sql`(unixepoch() * 1000)`);

const timestamps = {
  createdAt: now().$type<number>(),
  updatedAt: now().$type<number>(),
};

export const users = sqliteTable("users", {
  id: text().primaryKey(),
  email: text().notNull().unique(),
  name: text(),
  googleSub: text().unique(),
  ...timestamps,
});

export const sessions = sqliteTable(
  "sessions",
  {
    // Guardamos só o hash SHA-256 do token do cookie.
    idHash: text().primaryKey(),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: integer().notNull(),
    createdAt: now(),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

export const workspaces = sqliteTable("workspaces", {
  id: text().primaryKey(),
  name: text().notNull(),
  timezone: text().notNull().default("America/Sao_Paulo"),
  /** Instruções extras da secretária (estilo, regras da casa), escritas pelo dono. */
  secretaryInstructions: text(),
  ...timestamps,
});

export const roles = ["owner", "admin", "member"] as const;
export type Role = (typeof roles)[number];

export const memberships = sqliteTable(
  "memberships",
  {
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text({ enum: roles }).notNull(),
    createdAt: now(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId] }),
    index("memberships_user_idx").on(t.userId),
  ],
);

export const priorities = ["low", "medium", "high", "urgent"] as const;
export const projectStatuses = ["active", "paused", "done", "archived"] as const;
export const taskStatuses = ["todo", "doing", "blocked", "done"] as const;
export const ideaStatuses = ["new", "evaluating", "approved", "discarded", "converted"] as const;
export const syncStatuses = ["local", "pending", "synced", "error"] as const;

export const projects = sqliteTable(
  "projects",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    title: text().notNull(),
    description: text(),
    status: text({ enum: projectStatuses }).notNull().default("active"),
    priority: text({ enum: priorities }).notNull().default("medium"),
    sourceIdeaId: text(),
    createdBy: text().references(() => users.id),
    ...timestamps,
  },
  (t) => [index("projects_ws_idx").on(t.workspaceId, t.status)],
);

export const events = sqliteTable(
  "events",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: text().references(() => projects.id, { onDelete: "set null" }),
    title: text().notNull(),
    description: text(),
    startAt: integer().notNull(),
    endAt: integer().notNull(),
    timezone: text().notNull().default("America/Sao_Paulo"),
    allDay: integer({ mode: "boolean" }).notNull().default(false),
    remoteId: text(),
    calendarId: text(),
    syncStatus: text({ enum: syncStatuses }).notNull().default("local"),
    // Série: RRULE sem o prefixo, datas excluídas (início original em ms) e fim da última ocorrência (null = sem fim).
    recurrence: text(),
    exdates: text({ mode: "json" }).$type<number[]>(),
    recurrenceEndsAt: integer(),
    // Exceção: ocorrência de uma série alterada só naquele dia.
    seriesId: text().references((): AnySQLiteColumn => events.id, { onDelete: "cascade" }),
    originalStartAt: integer(),
    /** Minutos de antecedência do lembrete; null = sem lembrete. */
    reminderMinutes: integer(),
    createdBy: text().references(() => users.id),
    ...timestamps,
  },
  (t) => [
    index("events_ws_start_idx").on(t.workspaceId, t.startAt),
    index("events_series_idx").on(t.seriesId),
    uniqueIndex("events_remote_idx").on(t.workspaceId, t.calendarId, t.remoteId),
  ],
);

export const tasks = sqliteTable(
  "tasks",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: text().references(() => projects.id, { onDelete: "set null" }),
    title: text().notNull(),
    description: text(),
    status: text({ enum: taskStatuses }).notNull().default("todo"),
    priority: text({ enum: priorities }).notNull().default("medium"),
    assigneeId: text().references(() => users.id, { onDelete: "set null" }),
    dueAt: integer(),
    /** Minutos antes do prazo para avisar (0 = no prazo; tarefa sem horário usa 9h do dia). null = sem aviso. */
    reminderMinutes: integer().default(0),
    sourceEventId: text().references(() => events.id, { onDelete: "set null" }),
    sourceIdeaId: text(),
    createdBy: text().references(() => users.id),
    ...timestamps,
  },
  (t) => [
    index("tasks_ws_status_idx").on(t.workspaceId, t.status),
    index("tasks_ws_project_idx").on(t.workspaceId, t.projectId),
    index("tasks_ws_due_idx").on(t.workspaceId, t.dueAt),
  ],
);

/** Itens de checklist de uma tarefa, em ordem de `position`. */
export const taskItems = sqliteTable(
  "task_items",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    taskId: text()
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    text: text().notNull(),
    done: integer({ mode: "boolean" }).notNull().default(false),
    position: integer().notNull(),
    ...timestamps,
  },
  (t) => [index("task_items_task_idx").on(t.taskId, t.position)],
);

export const taskComments = sqliteTable(
  "task_comments",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    taskId: text()
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    userId: text().references(() => users.id, { onDelete: "set null" }),
    body: text().notNull(),
    ...timestamps,
  },
  (t) => [index("task_comments_task_idx").on(t.taskId, t.createdAt)],
);

export const ideas = sqliteTable(
  "ideas",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    title: text().notNull(),
    description: text(),
    category: text(),
    status: text({ enum: ideaStatuses }).notNull().default("new"),
    origin: text(),
    convertedToKind: text({ enum: ["task", "project"] }),
    convertedToId: text(),
    createdBy: text().references(() => users.id),
    ...timestamps,
  },
  (t) => [index("ideas_ws_status_idx").on(t.workspaceId, t.status)],
);

/** Estudos do analista de mercado Omega: resumo para a lista e o estado completo (gzip + base64) para reabrir o relatório. */
export const marketStudies = sqliteTable(
  "market_studies",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    address: text().notNull(),
    city: text(),
    lat: real(),
    lon: real(),
    verdict: text(),
    score: real(),
    coverage: real(),
    analyzedAt: integer({ mode: "number" }).notNull(),
    stateGz: text(),
    projectId: text().references(() => projects.id, { onDelete: "set null" }),
    createdBy: text().references(() => users.id),
    ...timestamps,
  },
  (t) => [index("market_studies_ws_idx").on(t.workspaceId, t.analyzedAt)],
);

export const tags = sqliteTable(
  "tags",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text().notNull(),
  },
  (t) => [uniqueIndex("tags_ws_name_idx").on(t.workspaceId, t.name)],
);

export const ideaTags = sqliteTable(
  "idea_tags",
  {
    ideaId: text()
      .notNull()
      .references(() => ideas.id, { onDelete: "cascade" }),
    tagId: text()
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.ideaId, t.tagId] })],
);

export const auditLog = sqliteTable(
  "audit_log",
  {
    id: text().primaryKey(),
    workspaceId: text().notNull(),
    userId: text(),
    entity: text().notNull(),
    entityId: text().notNull(),
    action: text({ enum: ["create", "update", "delete", "convert"] }).notNull(),
    before: text({ mode: "json" }),
    after: text({ mode: "json" }),
    createdAt: now(),
  },
  (t) => [index("audit_ws_entity_idx").on(t.workspaceId, t.entity, t.entityId)],
);

// ---------- Integrações (Google) ----------

export const integrationStatuses = ["active", "revoked", "error"] as const;

/** Conta Google autorizada para Calendar/Drive. Tokens sempre cifrados (AES-GCM). */
export const integrationAccounts = sqliteTable(
  "integration_accounts",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text({ enum: ["google"] }).notNull(),
    externalSub: text().notNull(),
    email: text().notNull(),
    scopes: text().notNull(),
    refreshTokenEnc: text().notNull(),
    accessTokenEnc: text(),
    accessTokenExpiresAt: integer(),
    /** Agenda que recebe os compromissos criados na Central. */
    defaultCalendarId: text(),
    /** Pastas da Central no Drive: { root, project, event, idea, general } → id da pasta. */
    driveFolders: text({ mode: "json" }).$type<Record<string, string>>(),
    status: text({ enum: integrationStatuses }).notNull().default("active"),
    lastError: text(),
    lastSyncAt: integer(),
    ...timestamps,
  },
  (t) => [uniqueIndex("integration_ws_provider_idx").on(t.workspaceId, t.provider)],
);

export const calendars = sqliteTable(
  "calendars",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    accountId: text()
      .notNull()
      .references(() => integrationAccounts.id, { onDelete: "cascade" }),
    googleCalendarId: text().notNull(),
    summary: text().notNull(),
    primary: integer({ mode: "boolean" }).notNull().default(false),
    writable: integer({ mode: "boolean" }).notNull().default(false),
    selected: integer({ mode: "boolean" }).notNull().default(false),
    syncToken: text(),
    /** Lembrete padrão da agenda no Google (minutos), usado nos eventos com "lembrete padrão". */
    defaultReminderMinutes: integer(),
    ...timestamps,
  },
  (t) => [uniqueIndex("calendars_account_gid_idx").on(t.accountId, t.googleCalendarId)],
);

export const syncJobStatuses = ["pending", "done", "failed"] as const;

/** Fila de envio ao Google, com idempotência e repetição com backoff. */
export const syncJobs = sqliteTable(
  "sync_jobs",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    kind: text({ enum: ["event.upsert", "event.delete"] }).notNull(),
    eventId: text().notNull(),
    /** Para exclusões o evento local já não existe: guardamos onde ele está no Google. */
    payload: text({ mode: "json" }).$type<{ calendarId?: string; remoteId?: string }>(),
    idempotencyKey: text().notNull().unique(),
    status: text({ enum: syncJobStatuses }).notNull().default("pending"),
    attempts: integer().notNull().default(0),
    nextAttemptAt: integer().notNull(),
    error: text(),
    ...timestamps,
  },
  (t) => [index("sync_jobs_due_idx").on(t.status, t.nextAttemptAt)],
);

// ---------- Drive e reuniões ----------

export const attachmentParents = ["project", "task", "event", "idea", "general"] as const;

/** Arquivo no Drive vinculado a um registro. A Central nunca altera o compartilhamento (ACL). */
export const attachments = sqliteTable(
  "attachments",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    parentKind: text({ enum: attachmentParents }).notNull(),
    parentId: text(),
    driveFileId: text().notNull(),
    name: text().notNull(),
    mimeType: text(),
    size: integer(),
    webViewLink: text(),
    /** uploaded: enviado pela Central; linked: escolhido no Picker. */
    origin: text({ enum: ["uploaded", "linked"] }).notNull(),
    createdBy: text().references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [
    index("attachments_parent_idx").on(t.workspaceId, t.parentKind, t.parentId),
    uniqueIndex("attachments_file_parent_idx").on(t.workspaceId, t.driveFileId, t.parentKind, t.parentId),
  ],
);

export interface Decision {
  id: string;
  text: string;
  taskId?: string | null;
}

/** Registro de reunião ligado a um compromisso: pauta, resumo e decisões. */
export const meetingNotes = sqliteTable("meeting_notes", {
  eventId: text()
    .primaryKey()
    .references(() => events.id, { onDelete: "cascade" }),
  workspaceId: text()
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  agenda: text(),
  summary: text(),
  decisions: text({ mode: "json" }).$type<Decision[]>().notNull().default(sql`'[]'`),
  updatedBy: text().references(() => users.id, { onDelete: "set null" }),
  ...timestamps,
});

// ---------- Telegram ----------

/** Conta do Telegram ligada a uma pessoa. O vínculo usa o user_id do Telegram, nunca o nome. */
export const telegramLinks = sqliteTable(
  "telegram_links",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    telegramUserId: text().notNull().unique(),
    chatId: text().notNull(),
    username: text(),
    dailySummary: integer({ mode: "boolean" }).notNull().default(true),
    reminders: integer({ mode: "boolean" }).notNull().default(true),
    ...timestamps,
  },
  (t) => [uniqueIndex("telegram_links_user_idx").on(t.workspaceId, t.userId)],
);

/** Código curto de vínculo, gerado na Central e enviado ao bot. Guardamos só o hash. */
export const telegramLinkCodes = sqliteTable("telegram_link_codes", {
  codeHash: text().primaryKey(),
  workspaceId: text()
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  userId: text()
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  expiresAt: integer().notNull(),
  createdAt: now(),
});

export const confirmationKinds = ["event.create", "event.delete", "task.complete", "secretary.apply"] as const;

/** Ação pedida pelo bot que só é gravada depois do "Confirmar". */
export const pendingConfirmations = sqliteTable(
  "pending_confirmations",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text({ enum: confirmationKinds }).notNull(),
    payload: text({ mode: "json" }).$type<Record<string, unknown>>().notNull(),
    status: text({ enum: ["pending", "confirmed", "cancelled"] }).notNull().default("pending"),
    expiresAt: integer().notNull(),
    ...timestamps,
  },
  (t) => [index("pending_confirmations_user_idx").on(t.userId, t.status)],
);

/** Updates do Telegram já tratados: o índice único impede processar uma retransmissão duas vezes. */
export const processedUpdates = sqliteTable("processed_updates", {
  updateId: integer().primaryKey(),
  processedAt: now(),
});

// ---------- Operação ----------

/** Cada execução do backup: quando, onde ficou o arquivo cifrado e quantas linhas por tabela. */
export const backupRuns = sqliteTable(
  "backup_runs",
  {
    id: text().primaryKey(),
    trigger: text({ enum: ["cron", "manual"] }).notNull(),
    status: text({ enum: ["running", "ok", "failed"] }).notNull().default("running"),
    objectKey: text(),
    size: integer(),
    tables: text({ mode: "json" }).$type<Record<string, number>>(),
    error: text(),
    startedAt: integer().notNull(),
    finishedAt: integer(),
  },
  (t) => [index("backup_runs_started_idx").on(t.startedAt)],
);

/** Erros do servidor e das rotinas em segundo plano, para a tela "Saúde do sistema". Guardados por 30 dias. */
export const appErrors = sqliteTable(
  "app_errors",
  {
    id: text().primaryKey(),
    source: text().notNull(),
    message: text().notNull(),
    requestId: text(),
    createdAt: now(),
  },
  (t) => [index("app_errors_created_idx").on(t.createdAt)],
);

/** Lembretes já enviados: a chave (evento + início da ocorrência + pessoa) impede aviso repetido. */
export const reminderLog = sqliteTable("reminder_log", {
  key: text().primaryKey(),
  sentAt: now(),
});

// ---------- Secretária ----------

export const secretaryStatuses = ["transcribing", "analyzing", "ready", "failed", "applied", "discarded"] as const;

/** Proposta da secretária: o que ela leu na ata e sugere criar. Nada vira tarefa sem confirmação. */
export interface SecretaryProposal {
  summary: string;
  projects: { ref: string; title: string; description: string | null; priority: (typeof priorities)[number] }[];
  tasks: {
    title: string;
    description: string | null;
    priority: (typeof priorities)[number];
    assigneeId: string | null;
    assigneeName: string | null;
    /** AAAA-MM-DD, no fuso do workspace. */
    dueDate: string | null;
    projectId: string | null;
    projectRef: string | null;
    checklist: string[];
  }[];
  notes: string[];
  /** Ata escrita pela secretária. Propostas antigas não têm. */
  minutes?: string;
  decisions?: string[];
}

export const secretaryDrafts = sqliteTable(
  "secretary_drafts",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    source: text({ enum: ["web", "telegram"] }).notNull(),
    /** Nome do arquivo ou "Texto colado". */
    sourceName: text().notNull(),
    /** Reunião de origem: as tarefas criadas ficam ligadas a ela. */
    eventId: text().references(() => events.id, { onDelete: "set null" }),
    /** Texto lido da ata ou transcrição da gravação (vazio para PDF, que vai direto para a análise). */
    inputText: text(),
    /** O que é inputText: ata em texto ou transcrição de gravação. */
    inputKind: text({ enum: ["text", "transcript", "pdf"] }),
    /** Transcrição em andamento no serviço de transcrição (AssemblyAI). */
    transcriptId: text(),
    status: text({ enum: secretaryStatuses }).notNull().default("analyzing"),
    proposal: text({ mode: "json" }).$type<SecretaryProposal>(),
    error: text(),
    result: text({ mode: "json" }).$type<{ projectIds: string[]; taskIds: string[] }>(),
    ...timestamps,
  },
  (t) => [index("secretary_drafts_ws_idx").on(t.workspaceId, t.createdAt)],
);

/** Aparelhos que recebem alertas pelo navegador (Web Push). Um por navegador; o endpoint identifica o aparelho. */
export const pushSubscriptions = sqliteTable(
  "push_subscriptions",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    endpoint: text().notNull().unique(),
    p256dh: text().notNull(),
    auth: text().notNull(),
    label: text(),
    lastSuccessAt: integer({ mode: "number" }),
    ...timestamps,
  },
  (t) => [index("push_subscriptions_user_idx").on(t.workspaceId, t.userId)],
);

/** Segredos gerados pelo próprio app (ex.: chaves VAPID do Web Push), cifrados com TOKEN_ENCRYPTION_KEY. */
export const appSecrets = sqliteTable("app_secrets", {
  key: text().primaryKey(),
  value: text().notNull(),
  createdAt: now(),
});

// ---------- Anotações (quadro Kanban) ----------

/** Coluna do quadro de anotações. A ordem segue `position` (número com casas decimais, para inserir entre duas). */
export const noteColumns = sqliteTable(
  "note_columns",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    title: text().notNull(),
    position: real().notNull().default(0),
    ...timestamps,
  },
  (t) => [index("note_columns_ws_idx").on(t.workspaceId, t.position)],
);

export const noteColors = ["none", "yellow", "green", "blue", "pink", "purple"] as const;

/** Cartão de anotação: texto livre, opcionalmente ligado a um projeto ou a um compromisso (reunião). */
export const boardNotes = sqliteTable(
  "board_notes",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    columnId: text()
      .notNull()
      .references(() => noteColumns.id, { onDelete: "cascade" }),
    title: text().notNull(),
    body: text(),
    color: text({ enum: noteColors }).notNull().default("none"),
    projectId: text().references(() => projects.id, { onDelete: "set null" }),
    eventId: text().references(() => events.id, { onDelete: "set null" }),
    position: real().notNull().default(0),
    createdBy: text().references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [index("board_notes_col_idx").on(t.workspaceId, t.columnId, t.position), index("board_notes_project_idx").on(t.projectId)],
);

export const seoAuditStatuses = ["collecting", "analyzing", "ready", "failed"] as const;
export const seoAiStatuses = ["analyzing", "ready", "failed"] as const;

/** Notas por critério da auditoria de SEO (pesos do prompt: técnico 20, on-page 15...). */
export interface SeoScore {
  total: number | null;
  classification: string | null;
  company: string | null;
  categories: { name: string; score: number | null; max: number; justification: string }[];
  coverage: string | null;
}

/** Auditoria de SEO de um site: coleta feita pelo servidor + relatório escrito pelo Claude. */
export const seoAudits = sqliteTable(
  "seo_audits",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text().references(() => users.id, { onDelete: "set null" }),
    url: text().notNull(),
    /** Domínio ou nome da empresa, para a lista. */
    title: text(),
    status: text({ enum: seoAuditStatuses }).notNull().default("collecting"),
    /** Dados coletados direto do site (HTML, robots, sitemap, PageSpeed), em JSON. */
    evidence: text({ mode: "json" }).$type<Record<string, unknown>>(),
    /** Relatório final em Markdown. */
    report: text(),
    score: real(),
    scores: text({ mode: "json" }).$type<SeoScore>(),
    error: text(),
    /** Relatório completo pela IA, pedido à parte (o automático, em report, é grátis). */
    aiStatus: text({ enum: ["analyzing", "ready", "failed"] }),
    aiReport: text(),
    aiScores: text({ mode: "json" }).$type<SeoScore>(),
    aiError: text(),
    ...timestamps,
  },
  (t) => [index("seo_audits_ws_idx").on(t.workspaceId, t.createdAt)],
);

// ---------- Controle anual (lançamentos diários por unidade) ----------

/** Unidade controlada (ex.: academia da rede). Desativar em vez de apagar mantém o histórico. */
export const controlUnits = sqliteTable(
  "control_units",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text().notNull(),
    active: integer({ mode: "boolean" }).notNull().default(true),
    /** Trabalha com TotalPass e Wellhub? Sem eles, essas colunas não contam para o dia ficar completo. */
    partners: integer({ mode: "boolean" }).notNull().default(true),
    revenueGoal: real(),
    enrollmentGoal: integer(),
    studentsGoal: integer(),
    note: text(),
    position: real().notNull().default(0),
    ...timestamps,
  },
  (t) => [index("control_units_ws_idx").on(t.workspaceId, t.position)],
);

/** Campos numéricos lançados por dia (e, opcionalmente, no fechamento do mês). Vazio = ainda não apurado. */
const controlMetrics = {
  students: integer(),
  enrollAnnual: integer(),
  enrollRecurring: integer(),
  enrollMonthly: integer(),
  cancellations: integer(),
  plansRevenue: real(),
  totalpassVisits: integer(),
  totalpassValue: real(),
  wellhubVisits: integer(),
  wellhubValue: real(),
  otherRevenue: real(),
  expenses: real(),
};

/** Lançamento diário: uma linha por unidade e por dia. */
export const controlDaily = sqliteTable(
  "control_daily",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    unitId: text()
      .notNull()
      .references(() => controlUnits.id, { onDelete: "cascade" }),
    /** Data local, AAAA-MM-DD. */
    date: text().notNull(),
    ...controlMetrics,
    note: text(),
    updatedBy: text().references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [uniqueIndex("control_daily_unit_date_idx").on(t.workspaceId, t.unitId, t.date), index("control_daily_ws_date_idx").on(t.workspaceId, t.date)],
);

/** Fechamento mensal opcional: o campo preenchido aqui substitui a soma dos dias daquele mês. */
export const controlMonthly = sqliteTable(
  "control_monthly",
  {
    id: text().primaryKey(),
    workspaceId: text()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    unitId: text()
      .notNull()
      .references(() => controlUnits.id, { onDelete: "cascade" }),
    /** AAAA-MM. */
    month: text().notNull(),
    ...controlMetrics,
    note: text(),
    updatedBy: text().references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [uniqueIndex("control_monthly_unit_month_idx").on(t.workspaceId, t.unitId, t.month)],
);

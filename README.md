# tiago — Central de Organização

Central de Organização: tarefas, projetos, ideias e agenda num só lugar, com login Google. Telas em React (Vite) e backend em Cloudflare Workers com D1 e Drizzle, publicados juntos num único Worker. A especificação está em [docs/PROJETO.md](docs/PROJETO.md) e o plano desta etapa em [docs/etapa-2-banco-e-login.md](docs/etapa-2-banco-e-login.md).

## Rodar

```bash
npm install
cp .dev.vars.example .dev.vars   # preencha as credenciais do Google (ou use DEV_LOGIN, abaixo)
npm run db:migrate:local
npm run dev                      # telas e API em http://localhost:5173
npm test                         # testes da API no runtime do Workers com D1 local
npm run typecheck
npm run build
```

Para desenvolver sem configurar o Google, coloque `DEV_LOGIN=true` no `.dev.vars` e abra `http://localhost:5173/auth/dev-login`. A rota só responde com essa variável ligada e em localhost; nunca configure `DEV_LOGIN` em produção.

## Telas

Painel (indicadores, próximas tarefas, agenda do dia e tarefas por status), tarefas em lista e Kanban (arrastar no computador, seletor de status no celular) com filtros por projeto, prioridade, status, responsável e prazo, projetos com progresso, ideias com etiquetas e conversão em tarefa ou projeto, agenda semanal com aviso de conflito, e busca geral. O layout é responsivo, com navegação inferior no celular, e segue o tema claro ou escuro do sistema. Se a gravação falhar, o formulário continua aberto com os dados.

## Login

`GET /auth/login` redireciona ao Google (Authorization Code + PKCE + state + nonce, escopos `openid email profile`). O `id_token` recebido em `/auth/callback` tem `iss`, `aud`, `exp`, `nonce` e `email_verified` validados. Só entram os e-mails de `ALLOWED_EMAILS`: o primeiro vira owner do workspace inicial e os demais entram como membros. A sessão é um cookie `HttpOnly; Secure; SameSite=Lax`, e o banco guarda apenas o hash do token. `POST /auth/logout` encerra a sessão.

No Google Cloud, cadastre o redirect URI `<APP_URL>/auth/callback`. Os escopos de Calendar e Drive ficam para a etapa 3, numa autorização separada.

## API

Todas as rotas exigem sessão. O workspace é o do usuário, ou o informado em `X-Workspace-Id` se ele for membro. Mutações exigem JSON e recusam `Origin` de outro site.

| Rota | O que faz |
|---|---|
| `GET /api/me` | usuário, workspace, papel e fuso |
| `GET /api/members` | membros do workspace |
| `GET/PATCH/DELETE /api/integrations/google` | status do Google Agenda, agendas sincronizadas e de destino, desconectar |
| `POST /api/integrations/google/sync` | envia a fila e importa agora |
| `GET/POST /api/projects`, `GET/PATCH/DELETE /api/projects/:id` | projetos (`?status=&q=`) |
| `GET/POST /api/tasks`, `GET/PATCH/DELETE /api/tasks/:id` | tarefas (`?status=&priority=&projectId=&assigneeId=&dueFrom=&dueTo=&q=`) |
| `GET/POST /api/tasks/:id/checklist`, `PATCH/DELETE /api/tasks/:id/checklist/:itemId`, `PUT /api/tasks/:id/checklist/order` | checklist da tarefa (até 200 itens); a listagem de tarefas traz `checklistTotal`, `checklistDone` e `commentCount` |
| `GET/POST /api/tasks/:id/comments`, `PATCH/DELETE /api/tasks/:id/comments/:commentId` | comentários; só quem escreveu edita; quem escreveu, o dono ou um administrador apaga |
| `GET /api/tasks/:id/history` | histórico da tarefa, da checklist e dos comentários, do mais novo para o mais antigo (vem do `audit_log`) |
| `GET/POST /api/ideas`, `GET/PATCH/DELETE /api/ideas/:id` | ideias com etiquetas (`?status=&category=&q=`) |
| `POST /api/ideas/:id/convert` | `{ "to": "task" \| "project" }` cria o registro com `sourceIdeaId` e marca a ideia como convertida |
| `GET/POST /api/events`, `GET/PATCH/DELETE /api/events/:id` | compromissos (`?from=&to=&q=`, até 2 anos por consulta); séries voltam expandidas, uma linha por ocorrência; criar ou editar devolve `conflicts` |
| `POST /api/events/:id/occurrences/skip` | tira um dia da série (`{ "occurrenceStart" }`) |
| `POST /api/events/:id/occurrences/detach` | altera só um dia da série; vira um compromisso próprio ligado a ela |
| `GET /api/dashboard` | contagens do painel e compromissos de hoje |
| `GET /api/search?q=` | busca em tudo |

Datas: aceita ISO com offset (`2026-10-01T09:00:00-03:00`) ou hora local (`2026-10-01T09:00`), interpretada no fuso do workspace (America/Sao_Paulo). O banco grava ms UTC e as respostas saem em ISO UTC.

Excluir exige papel owner ou admin. Cada gravação e sua linha em `audit_log` (com valores anteriores e novos) vão num mesmo `batch` atômico do D1.

## Google Agenda

Em **Configurações**, o dono ou um administrador conecta a conta Google (autorização separada do login, com acesso offline e só os escopos `calendar.calendarlist.readonly` e `calendar.events`). Os tokens ficam cifrados com AES-GCM (`TOKEN_ENCRYPTION_KEY`).

- **Google → Central:** sync inicial paginado (a partir de 30 dias atrás) e depois incremental com `syncToken`; um 410 refaz o sync completo. Roda a cada 5 minutos (cron) e no botão **Sincronizar agora**. Eventos cancelados no Google são removidos aqui.
- **Central → Google:** criar, editar ou excluir um compromisso grava, no mesmo batch, uma tarefa na fila `sync_jobs` (uma por evento; edições seguidas se juntam). A fila é enviada logo após a gravação e pelo cron. O id do evento no Google deriva do id local, então um reenvio nunca duplica. Falhas transitórias voltam com backoff (1 min, 2 min, 4 min… até 6 h, 8 tentativas); as permanentes marcam o compromisso com erro. Token revogado marca a conta e a fila espera a reconexão.
- O compromisso só aparece como sincronizado depois da resposta do Google e do vínculo gravado. Convites nunca são enviados (`sendUpdates=none`).
- Uma alteração local que ainda está na fila vence a versão do Google na próxima importação.
- Desconectar revoga o token no Google, apaga a conta e a fila; os compromissos continuam na Central.

O passo a passo das credenciais está em [docs/configurar-google-cloud.md](docs/configurar-google-cloud.md).

## Repetição e lembretes

- **Séries:** um compromisso pode repetir todo dia, semana (com dias escolhidos), mês ou ano, a cada N, sem fim, até uma data ou por N vezes (`repeat` no POST/PATCH). A regra é gravada como RRULE e expandida no fuso do workspace, então 10h continua 10h depois da mudança de horário. Conflitos e o painel consideram cada ocorrência.
- **Um dia só:** editar só uma ocorrência cria uma exceção (`series_id` + `original_start_at`) e acrescenta a data em `exdates` da série; excluir só uma ocorrência acrescenta a data em `exdates`. Excluir a série apaga as exceções junto.
- **Google Agenda:** a série vai com as linhas `RRULE` e `EXDATE`; a exceção criada aqui vai como compromisso avulso. Na importação (`singleEvents=false`), séries do Google viram séries aqui, exceções do Google viram exceções e ocorrências canceladas viram `exdates`. Regras que a tela não sabe editar aparecem como "repetição personalizada" e continuam valendo.
- **Lembretes:** `reminderMinutes` (na hora, 10 min, 30 min, 1 h, 1 dia…) vai para o Google como aviso de pop-up. No Telegram, o cron de 5 minutos manda "Lembrete: … às HH:MM" para quem ligou o Telegram e deixou os lembretes ativos. Cada ocorrência é avisada uma vez por pessoa (`reminder_log`); lembrete com mais de 1 hora de atraso é descartado.

## Google Drive e registros de reunião

A mesma conexão Google pede também `drive.file`: a Central só enxerga arquivos que ela criou ou que alguém escolheu no seletor do Google, e nunca altera o compartilhamento deles. Contas conectadas antes desta etapa aparecem em Configurações com "Falta autorizar" até conectar de novo.

- **Pastas:** na primeira vez, a Central cria no Drive `Central de Organização/` com `Projetos`, `Compromissos`, `Ideias` e `Documentos gerais`. Se alguém apagar uma pasta, ela é recriada no próximo envio.
- **Anexos** em tarefas, projetos, compromissos, ideias e em Configurações (documentos gerais): `POST /api/attachments/upload?parentKind=&parentId=&name=` recebe o arquivo cru (até 100 MB) e repassa em streaming para um upload resumível do Drive, sem guardar nada no Worker. Exige o cabeçalho `x-central-upload: 1`. `POST /api/attachments/link` vincula um arquivo escolhido no seletor. Tirar um anexo desfaz só o vínculo; o arquivo fica no Drive.
- **Seletor do Google (Picker):** aparece quando os segredos `GOOGLE_PICKER_API_KEY` e `GOOGLE_PROJECT_NUMBER` existem. O token de acesso vai para o navegador só na hora de abrir o seletor e não é guardado.
- **Registro da reunião:** em cada compromisso, pauta, resumo e decisões (`GET/PUT /api/events/:id/notes`). `POST /api/events/:id/notes/decisions/:decisionId/task` transforma uma decisão em tarefa com o projeto do compromisso e `source_event_id`; cada decisão vira tarefa uma vez só.

## Telegram

Cada pessoa liga o próprio Telegram em **Configurações → Telegram**: a Central gera um código de 8 caracteres (vale 15 minutos, uso único, guardado só como hash) e o bot associa o `user_id` do Telegram, nunca o nome. O bot só aceita conversa privada e contas ligadas.

- **Webhook** em `POST /integrations/telegram/webhook`, validando `X-Telegram-Bot-Api-Secret-Token` em tempo constante. Cada `update_id` entra em `processed_updates` (chave primária), então uma retransmissão não repete nada; se o processamento falhar antes de gravar, o registro é desfeito para o Telegram tentar de novo.
- **Comandos:** `/hoje`, `/tarefa`, `/ideia`, `/evento`, `/concluir`, `/cancelar`, `/ajuda`. Datas relativas em português (hoje, amanhã, sexta, 12/10, dia 15, 14h, 9h às 10h30) são lidas no fuso do workspace por `src/lib/nl-date.ts`.
- **Confirmações:** compromissos, cancelamentos e conclusões ambíguas viram `pending_confirmations` (vencem em 30 min) com botões. A troca para confirmado é atômica e o compromisso usa o id da confirmação, então tocar duas vezes não duplica nada, nem no Google. Depois de gravar, o bot envia ao Google na hora e só diz "agendado" com a resposta dele; se o Google não confirmar, diz que ficou pendente.
- **Resumo diário:** cron `0 11 * * *` (8h em São Paulo) manda o dia para quem ligou o Telegram e deixou o resumo ativo, só quando há algo. A mesma rodada limpa updates antigos e códigos vencidos.

Passo a passo do bot em [docs/configurar-telegram.md](docs/configurar-telegram.md).

## Secretária

A tela **Secretária** (`/secretaria`) recebe a ata de uma reunião (texto colado, PDF, Word `.docx` ou texto, até 10 MB) e pede à API do Claude uma proposta de projetos e tarefas, com responsável, prazo, prioridade, projeto e checklist. Nada é gravado antes da revisão: a pessoa marca o que quer, ajusta e confirma.

- **Ligar:** variável `ANTHROPIC_API_KEY`. `SECRETARY_MODEL` troca o modelo (padrão em `src/integrations/secretary.ts`). Sem a chave, a tela avisa e o bot não aceita arquivos.
- **Como roda:** `POST /api/secretary/analyze` grava um rascunho (`secretary_drafts`, status `analyzing`) e a análise segue em segundo plano; a tela consulta `GET /api/secretary/drafts/:id` até virar `ready` ou `failed`. A resposta usa saída estruturada e é conferida no servidor: ids de pessoas e projetos que não existem, datas inválidas e prioridades fora da lista são descartados.
- **Confirmar:** `POST /api/secretary/drafts/:id/apply` cria projetos, tarefas e itens de checklist num lote só. A troca `ready → applied` é atômica, então dois cliques não duplicam. Responsável citado que não é membro vai para a descrição da tarefa.
- **Reunião:** em Agenda → Registro da reunião, "Analisar com a secretária" leva pauta, resumo e decisões; as tarefas ficam ligadas ao compromisso.
- **Telegram:** mandar o arquivo da ata para o bot (ou `/ata texto`) gera a mesma análise; o bot responde com a proposta, os botões "Criar tudo" e "Descartar" e um link para revisar na tela.
- **Gravações:** com `ASSEMBLYAI_API_KEY`, a tela aceita áudio ou vídeo da reunião (até 300 MB) e o bot aceita áudio, mensagem de voz e vídeo (até 20 MB, limite do Telegram). `POST /api/secretary/recording` repassa a gravação em streaming à AssemblyAI (português, com separação de quem fala); o rascunho fica `transcribing` até a transcrição voltar e então segue para a análise como os outros. O cron de 5 minutos retoma transcrições interrompidas por um reinício do servidor.
- **Ata:** a secretária também escreve a ata (participantes, assuntos, decisões, encaminhamentos) e lista as decisões. Na revisão a ata é editável e pode ser copiada ou baixada; escolhendo a reunião da agenda, a confirmação guarda ata e decisões no Registro da reunião (sem apagar o que já estava lá) e liga as tarefas a ela. Toda tarefa sai com prazo: o da ata ou um sugerido, avisado nos pontos de atenção.
- **Personalizar:** dono e admins escrevem instruções próprias (estilo, regras da casa) em "Personalizar a secretária"; elas vão junto em cada análise.

## Avaliador de SEO

A tela **SEO** (`/seo`) recebe o link de um site e entrega uma auditoria completa (SEO técnico, performance, on-page, palavras-chave, concorrentes, SEO local, autoridade, UX, conversões, GEO/AEO, matriz de problemas e plano de 90 dias), seguindo o prompt do analista em `src/integrations/seo-prompt.ts`. As auditorias ficam no histórico, com nota de 0 a 100 por critério, e podem ser baixadas em Markdown ou impressas/salvas em PDF.

- **Ligar:** a mesma `ANTHROPIC_API_KEY` da Secretária. `SEO_MODEL` troca o modelo (padrão em `src/integrations/seo.ts`). `PAGESPEED_API_KEY` (opcional, gratuita) evita o limite diário do PageSpeed sem chave.
- **Como roda:** `POST /api/seo/audits` grava a auditoria (`seo_audits`) e segue em segundo plano. Primeiro o servidor coleta dados reais (status `collecting`): página inicial e até 7 páginas internas (title, description, H1–H3, canonical, imagens sem alt, formatos, scripts de terceiros, JSON-LD, rastreadores como GA4/GTM/Meta Pixel, WhatsApp, formulários), cabeçalhos HTTP, cadeia de redirecionamentos, variações http/www, robots.txt, sitemap, até 60 links internos verificados, URLs do sitemap sem link (candidatas a órfãs) e PageSpeed Insights no celular e no computador. Depois (`analyzing`) o Claude recebe essa coleta, pesquisa na web (concorrentes, presença no Google, Perfil da Empresa, avaliações) e escreve o relatório, terminando com as notas em JSON para o painel. Costuma levar de 5 a 15 minutos e custa alguns dólares por auditoria na API.
- **Repetir:** se a análise falhar, "Tentar de novo" reaproveita a coleta já feita.

## Monitoramento e backups

- **Logs:** cada requisição gera uma linha JSON com `requestId` (também no cabeçalho `x-request-id`), método, rota, status e duração; `observability` está ligado no `wrangler.jsonc`. Erros 500, falhas do sync, do backup e de envio no Telegram vão também para `app_errors` (30 dias).
- **`GET /api/health`:** público e sem dados, para monitor externo; 503 se o banco não responde.
- **Backup:** cron `0 6 * * *` (3h em Brasília) exporta todas as tabelas (menos sessões e dados de vida curta), compacta com gzip, cifra com AES-256-GCM (`BACKUP_ENCRYPTION_KEY`) e grava no R2 (`BACKUPS`). Em seguida lê de volta e confere as contagens antes de marcar como ok. Retenção de 30 dias, mínimo de 7 arquivos.
- **`/api/ops/*`:** status, backup manual e download do arquivo, só para o dono da instalação (papel owner e primeiro e-mail de `ALLOWED_EMAILS`).
- **Restauração:** `scripts/restaurar-backup.mjs` decifra o arquivo e gera o SQL; o teste `test/ops.test.ts` restaura um backup e compara as linhas.

Passo a passo em [docs/backup-e-restauracao.md](docs/backup-e-restauracao.md).

## Alertas (tarefas e agenda)

Em **Configurações → Alertas**, cada pessoa ativa os avisos no próprio aparelho (computador ou celular). Os avisos chegam como notificação do sistema, mesmo com a Central fechada, e também pelo Telegram de quem ligou o bot.

- **Tarefas:** campo **Aviso** (sem aviso, no prazo, 1 hora antes, 1 dia antes). Tarefa nova, inclusive a criada pelo Telegram, avisa no prazo; tarefa só com data avisa às 9h do dia. Vai para o responsável, ou para quem criou se não houver responsável. Tarefa concluída não avisa; mudar o prazo vale um aviso novo.
- **Agenda:** o lembrete do compromisso (compromisso novo já vem com 30 minutos) vai para todos do workspace que ativaram alertas ou ligaram o Telegram.
- O cron de 5 minutos envia; `reminder_log` garante um aviso por item, pessoa e canal. Falha no serviço de push tenta de novo no ciclo seguinte (até 1 hora); aparelho que cancelou (404/410) sai da lista.
- **Web Push sem dependência:** `src/lib/webpush.ts` cifra (RFC 8291, aes128gcm) e assina o VAPID (RFC 8292) só com WebCrypto, igual na Cloudflare e no Node. As chaves VAPID são geradas no primeiro uso e guardadas cifradas em `app_secrets` com `TOKEN_ENCRYPTION_KEY`: não há variável nova. O servidor só envia para serviços de push conhecidos (Google, Mozilla, Apple, Microsoft).
- `GET /api/notifications`, `POST /api/notifications/devices`, `DELETE /api/notifications/devices/:id`, `POST /api/notifications/test`.
- **iPhone:** a Apple só entrega alertas para sites adicionados à Tela de Início (Compartilhar → Adicionar à Tela de Início). Para isso a Central tem `manifest.webmanifest`, ícones e o service worker `public/sw.js`.

## Mercado (analista Omega)

A tela **Mercado** traz o analista de mercado da Omega Academia (`public/analista/index.html`, servido em `/analista/index.html`) num iframe do mesmo site. Basta informar o endereço do imóvel: o analista consulta IBGE, WorldPop e OpenStreetMap direto do navegador e monta o relatório executivo (PDF, .md).

- Ao terminar, o analista avisa a Central por `postMessage` e o estudo é salvo em `market_studies`: endereço, cidade, coordenadas, parecer, nota da matriz, cobertura e o estado completo da análise compactado (gzip + base64, até 1,9 MB) para reabrir o relatório sem refazer as consultas.
- `GET/POST /api/market-studies`, `GET/DELETE /api/market-studies/:id` (a lista não traz o estado completo; excluir exige owner ou admin).
- `POST /api/market-studies/:id/project` cria o projeto "Ponto Omega: <endereço>" com o resumo do estudo na descrição; cada estudo vira projeto uma vez só. Apagar o projeto libera o estudo.
- O analista é desenvolvido em [agbesolucoes/omega-analista-mercado](https://github.com/agbesolucoes/omega-analista-mercado). Para trazer a versão mais nova: `npm run analista:atualizar` e commit.

## Publicar

**Hostinger (Node.js):** passo a passo em [docs/publicar-na-hostinger.md](docs/publicar-na-hostinger.md). `npm run build` gera as telas e o servidor (`dist/server/index.mjs`), e `npm start` sobe o app com SQLite e o agendador. `npm run test:node` testa o servidor Node.

**Cloudflare:**

1. `wrangler d1 create central-organizacao` e copie o `database_id` para o `wrangler.jsonc`. Crie também o bucket dos backups: `wrangler r2 bucket create central-organizacao-backups`.
2. Ajuste `APP_URL` e `ALLOWED_EMAILS` em `vars`.
3. `wrangler secret put` para `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` e `TOKEN_ENCRYPTION_KEY` (e, para o seletor do Drive, `GOOGLE_PICKER_API_KEY` e `GOOGLE_PROJECT_NUMBER`; para o bot, `TELEGRAM_BOT_TOKEN` e `TELEGRAM_WEBHOOK_SECRET`, veja [docs/configurar-telegram.md](docs/configurar-telegram.md); para os backups, `BACKUP_ENCRYPTION_KEY`) (veja [docs/configurar-google-cloud.md](docs/configurar-google-cloud.md)).
4. `npm run deploy` (build, migrations remotas e deploy).

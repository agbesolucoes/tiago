# Avaliador de campanhas: conectar a Meta (grátis, só leitura)

Há dois caminhos, ambos gratuitos:

- **Sem conta de desenvolvedor**: exportar o relatório do Gerenciador de Anúncios (CSV ou Excel) e
  importar na tela Campanhas → Relatórios. Veja "Importar o arquivo" no fim deste guia.
- **Automático**: token da API de Marketing (passos 1 a 3 abaixo). Precisa de um app em developers.facebook.com,
  que qualquer administrador do Business Manager com conta de desenvolvedor ativa pode criar.

A tela **Campanhas** lê as contas de anúncios pela API de Marketing da Meta. A API é gratuita.
O token usado tem só a permissão `ads_read`: ele consegue ler números, mas não cria, pausa nem
altera nada nas campanhas.

## 1. Criar o app (uma vez)

1. Entre em <https://developers.facebook.com/apps> com o Facebook que administra o Business Manager.
2. **Criar app** → caso de uso "Outro" → tipo **Empresa** (Business). Ligue o app ao Business Manager da Omega.
3. No painel do app, em **Adicionar produtos**, adicione **API de Marketing**.

O app não precisa ser publicado nem passar por análise: ele só lê as contas do próprio Business Manager.

## 2. Criar o usuário do sistema e o token

1. Abra <https://business.facebook.com/settings> → **Usuários** → **Usuários do sistema** → **Adicionar**.
   Nome: `Central`. Função: **Funcionário**.
2. Com o usuário selecionado, clique em **Atribuir ativos** → **Contas de anúncios** → marque as contas
   que a Central deve acompanhar → permissão **Ver desempenho**.
3. Clique em **Gerar novo token** → escolha o app do passo 1 → validade **Nunca** → marque só **ads_read** → **Gerar**.
4. Copie o token (começa com `EAA`). Ele só aparece uma vez.

## 3. Colar na Central

Na Central: **Campanhas** → aba **Contas e conexão** → cole o token → **Conectar**.
A Central confere o token, lista as contas e marca as ativas para monitorar. Ali você também informa
o cliente ou unidade de cada conta e a meta de custo por resultado (opcional).

O token fica cifrado no banco (com `TOKEN_ENCRYPTION_KEY`). Nenhuma variável nova é necessária na Hostinger.

## Rotinas

| Rotina | Quando | O que compara |
|---|---|---|
| Relatório diário | todo dia, 07h | ontem contra os 7 dias anteriores |
| Revisão semanal de públicos | segunda, 07h | últimos 7 dias contra a semana anterior |
| Fechamento mensal | dia 1, 07h | mês anterior contra o mês antes dele |

O horário de cada uma muda na aba **Agenda de análise**. Cada relatório cria ou atualiza as
avaliações (aba **Avaliações**) e avisa no Telegram e no navegador, se estiverem ligados em Configurações.

## O que o avaliador olha

Regras fixas, sem IA e sem custo: gasto sem resultado, custo por resultado subindo (e a causa
provável: CPM, CTR ou conversão), custo acima da meta, campanha boa para escalar, frequência alta
(público saturando), CPM alto, CTR baixo ou em queda, campanha ativa sem entrega, queda de entrega,
e onde a verba rende mais ou menos por idade e gênero, região e posicionamento.

A mesma orientação não se repete todo dia: enquanto está aberta, a linha é atualizada. Descartada,
fica 14 dias sem voltar. Marcada como "Em teste", ganha uma revisão na agenda em 3 dias.

## Problemas comuns

- **"o token da Meta venceu ou foi revogado"**: gere um novo token (passo 2.3) e cole em **Trocar token**.
- **"não tem permissão para ler esta conta"**: a conta não foi atribuída ao usuário do sistema (passo 2.2).
- **Conta não aparece**: atribua a conta ao usuário do sistema e clique em **Atualizar contas**.

## Importar o arquivo (sem conta de desenvolvedor)

1. Gerenciador de Anúncios → **Relatórios** → **Criar** → **Tabela dinâmica**.
2. Período: últimos 14 dias (para o mensal, últimos 2 meses). Linhas: Nome da conta, Nome da campanha e **Dia**.
3. Métricas: Veiculação da campanha, Valor usado, Impressões, Alcance, Frequência, Cliques no link,
   Resultados e Indicador de resultado.
4. Para as dicas de público, salve cópias do relatório com a divisão **Idade e Gênero**, **Região** e
   **Plataforma e Posicionamento** (mantendo Dia).
5. **Exportar** em CSV ou Excel (.xlsx) e enviar em Campanhas → Relatórios → Importar. Pode enviar
   vários arquivos de uma vez.
6. Para receber todo dia: **Agendar** o relatório salvo; a Meta manda o arquivo por e-mail.

A importação usa as mesmas regras do caminho automático. A frequência sai aproximada, porque o
arquivo traz o alcance de cada dia e a mesma pessoa pode contar em mais de um dia.

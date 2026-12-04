# Unidade São Paulo — plano e especificação

Decidido com o Victor em 04/12/2026:
- SP é **outra conta do Conta Azul** (CNPJ e login próprios).
- **Mesmo sistema**, com seletor de unidade **Rio | São Paulo | Consolidado**.
- Todos os usuários veem as duas unidades (restrição por usuário fica para depois, se pedirem).
- SP **não usa o CSV da prefeitura**: faturamento de SP vem só da API do Conta Azul.
- Custeio laboratorial (Allims), integração CRM e as listas de categorias do Relatório Anual
  (Investimentos / Distribuição de Lucros) continuam **só RJ** até o Daniel decidir.

## Etapas (uma por vez, com aprovação do Victor entre elas)
1. **Backend multiunidade** (Rebar) — esta especificação.
2. Conectar SP em Configurações, primeira sincronização, conferir números; testar se o
   detalhe da NFS-e na API traz bruto/CSLL/IR/discriminação (define se SP terá bruto e líquido).
3. Frontend: seletor Rio/SP/Consolidado em todas as telas (Lumen).
4. Ajustes específicos de SP conforme regras do Daniel.

## Etapa 1 — especificação do backend

### Dados
- Campo `unidade String @default("RJ")` + `@@index([unidade])` em: `Lancamento`, `ContaReceber`,
  `ClienteContaAzul`, `NotaFiscalServicoApi`, `SaldoBancario`, `HistoricoImportacao`.
  O default "RJ" faz o `prisma db push` da produção marcar todo o histórico como RJ sem migração manual.
- `ClienteContaAzul.id` e `NotaFiscalServicoApi.id` são UUIDs do Conta Azul: contas diferentes
  não colidem, manter `@id`. Mas `codigo` de grupo pode repetir entre RJ e SP — agrupamento
  por `codigo` precisa considerar a unidade (no Consolidado, grupos de unidades diferentes não se fundem
  automaticamente).
- `NotaFiscalServico`/`ImportacaoFiscal` (CSV da prefeitura) seguem só RJ, sem mudança.
- Custeio (Insumo, Equipamento, Ensaio, ...) sem mudança.

### Tokens e cliente da API
- Chaves no `AppConfig`: `access_token_rj`/`refresh_token_rj` (já existem) e `access_token_sp`/`refresh_token_sp`.
- `getAPI(unidade: 'RJ' | 'SP' = 'RJ')`, gravando os tokens renovados na chave da própria unidade
  (regra do CLAUDE.md: refresh token gira e o anterior morre — cada unidade grava o seu na hora).
- Client ID/secret: usar `CONTA_AZUL_CLIENT_ID_SP`/`_SECRET_SP` se existirem; senão cair para os de RJ
  (a expectativa é que o mesmo app autorize as duas contas; se o Conta Azul recusar, o Victor cria um 2º app).
- OAuth (`oauthRoutes.ts`): `/url?unidade=SP`, unidade carregada no `state` e lida no `/callback`
  (mesmo REDIRECT_URI); `/exchange` aceita `unidade`; `/status` devolve o estado das duas unidades.

### Sincronização
- `runIncrementalSync`/`runCustomSync`/`runFullSync` e `sincronizarNfseApi` recebem a unidade e
  rodam para cada unidade **conectada** (SP sem token = pula sem erro). Toda gravação e toda
  limpeza (deleteMany/substituição de período) **filtrada por unidade** — sync de SP nunca pode apagar dado de RJ.
- Manter tudo sob `comTravaDeSync` (serial entre unidades é suficiente).
- Último OK/erro por unidade no `AppConfig` (ex.: sufixo `_sp`), mantendo as chaves atuais de RJ.
- Agendamentos existentes (incremental e NFS-e a cada 2h) passam a percorrer as unidades conectadas.

### Leitura (controllers)
- Parâmetro de query `unidade` = `RJ` | `SP` | `TODAS`; **padrão `RJ`** para o frontend atual
  continuar idêntico até a etapa 3.
- Aplicar em todos os controllers que leem as tabelas acima.
- Faturamento fiscal (CSV) só existe para RJ: com `unidade=SP` responder vazio/sinalizado
  (não somar líquido da API com bruto do CSV — regra bruto × líquido do CLAUDE.md).
- Rota do CRM (`/api/integracao/crm/*`): fixa em RJ.

### Pronto quando
- `npx tsc --noEmit` e build do backend ok.
- Com o banco local, nenhum comportamento muda sem `unidade` (padrão RJ).
- Lista dos arquivos alterados + pontos de dúvida em `docs/unidade-sao-paulo-etapa1-relatorio.md`.

## Etapa 3 — seletor de unidade no frontend (Lumen)

Estado em 04/12/2026: backend multiunidade em produção, SP conectado e com a primeira carga feita.

### O que fazer
- Seletor global **Rio de Janeiro | São Paulo | Consolidado** no topo do shell (perto da FilterBar/cabeçalho),
  visível em todas as telas, com a unidade atual sempre legível (quem tira print precisa saber de qual unidade é).
- Estado em contexto React + `localStorage` (padrão **Rio de Janeiro** = `RJ`). Valores enviados à API: `RJ`, `SP`, `TODAS`.
- Enviar `?unidade=` nas leituras do dashboard. Sugestão: interceptor do axios que acrescenta o parâmetro às
  chamadas `/api/*`, **exceto** `/api/oauth/*`, `/api/custos/*` (custeio é só RJ), rotas de importação de CSV
  e `/api/auth/*`. Conferir a lista real de rotas no backend antes de decidir.
- Ao trocar a unidade, recarregar os dados da tela atual (react-query/efeitos dependentes da unidade).
- Telas/seções que só existem para o Rio (faturamento fiscal do CSV da prefeitura, composição de vendas por serviço,
  custeio laboratorial): com SP ou Consolidado, mostrar aviso claro ("disponível só para o Rio de Janeiro" /
  "no Consolidado, o faturamento fiscal é só do Rio"). O backend já devolve `fiscal.disponivel=false` e
  `fiscal.unidadesSemFiscal`.
- Clientes & Grupos e listas: o backend devolve `unidade` em grupos/clientes; no Consolidado mostrar uma tag RJ/SP.
- Seguir o design system do CLAUDE.md (tokens existentes, Soft-UI, shadcn/Radix já disponíveis). Nenhuma cor nova.

### Pronto quando
- `npm run build` do frontend ok; com a unidade padrão o sistema fica idêntico ao de hoje.
- Prints antes/depois (desktop e celular) do seletor e de uma tela em cada unidade, salvos em
  `docs/unidade-sao-paulo-etapa3/`. Banco local é vazio: os prints podem ser com dados vazios.
- Relatório curto em `docs/unidade-sao-paulo-etapa3-relatorio.md` (arquivos, decisões, dúvidas).

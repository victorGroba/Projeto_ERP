# Unidade São Paulo — Etapa 1 (backend multiunidade): relatório

Data: 04/12/2026. Sem commit e sem deploy.

## Verificação
- `npx tsc --noEmit` ok; `npm run build` ok.
- `prisma db push` numa **cópia** do `dev.db` (no scratchpad, o original ficou intocado): "in sync", sem
  aviso de perda de dados (coluna nova com default `"RJ"`).
- Servidor compilado rodando contra essa cópia, com 1 despesa/1 título RJ e 2 despesas/1 título SP inseridos à mão:
  - Relatório Anual: sem `unidade` = 100 (só RJ, igual a antes); `SP` = 47; `TODAS` = 147.
  - Inadimplência/aging: sem `unidade` = 1000; `SP` = 500; `TODAS` = 1500.
  - `?unidade=XX` → 400. `POST /api/etl/sync?unidade=SP` e `POST /api/clientes/sync?unidade=SP` sem token
    → "A unidade SP não está conectada", sem apagar nada (contagens RJ/SP iguais depois).
  - `/api/oauth/status` e `/api/etl/sync/status` mantêm o formato antigo no topo (RJ) + dados por unidade.
  - `/api/oauth/url?unidade=SP` gera `state=SP.xxxx`.
- Sync real contra o Conta Azul **não foi testado** (banco local sem token; isso é a etapa 2).

## O que mudou

### Dados (`backend/prisma/schema.prisma`)
`unidade String @default("RJ")` + `@@index([unidade])` em `Lancamento`, `ContaReceber`, `ClienteContaAzul`,
`NotaFiscalServicoApi`, `SaldoBancario` e `HistoricoImportacao`. O `db push` do deploy marca todo o histórico
como RJ. `NotaFiscalServico`/`ImportacaoFiscal` (CSV) e custeio continuam iguais.

### Novo `backend/src/utils/unidade.ts`
Tipos `Unidade` (`RJ|SP`) e `FiltroUnidade` (`RJ|SP|TODAS`), leitura do `?unidade=` (padrão RJ),
`whereUnidade()` para o Prisma, chaves de AppConfig por unidade (`sufixoChave`: RJ sem sufixo, SP `_sp`) e o
middleware `validarUnidadeQuery` (400 para valor inválido), ligado em `/api` no `server.ts`.

### Tokens e cliente da API (`contaAzulSyncService.ts`)
- `getAPI(unidade = 'RJ')`: lê `access_token_<u>`/`refresh_token_<u>` e grava o par renovado **na hora**
  na chave da própria unidade. Tokens por variável de ambiente só no RJ.
- `credenciaisApp(u)`: SP usa `CONTA_AZUL_CLIENT_ID_SP`/`_SECRET_SP` se as duas existirem; senão, o app do RJ.
- `persistTokens(api)` descobre a unidade pelo próprio cliente (WeakMap preenchido no `getAPI`). Um cliente de SP
  não consegue gravar nas chaves do RJ por engano, e quem chama não precisa passar a unidade.
- `unidadeConectada`/`unidadesConectadas`: SP conta como conectada se tiver refresh token. O RJ conta sempre
  (como antes: sem token, o sync roda e falha com erro visível).

### Sincronização
- `runIncrementalSync`/`runCustomSync`/`runFullSync(…, unidade?)`: sem unidade, rodam para todas as conectadas,
  **em série e sob uma trava só**. Falha numa unidade não impede a outra. Toda gravação leva `unidade` e toda
  limpeza (`deleteMany` do período, o *replace* do full e os saldos do mês) filtra por `unidade`.
  Janelas de 365 dias inalteradas.
- Resultado: `details` mantém no topo os números da 1ª unidade (RJ), que é o que `Importacao.tsx` lê. Cada
  unidade vem em `details.porUnidade`. Quando só o RJ roda, a mensagem de erro é igual à de antes.
- Último OK: `ultimo_sync_ok` (RJ, sem mudança) e `ultimo_sync_ok_sp`. `/sync/status` devolve `ultimoSync` (RJ)
  e `ultimoSyncPorUnidade`. `getSyncStatus()` ganhou `unidade`.
- `sincronizarNfseApi(unidade?)`: percorre as conectadas sob `comTravaDeSync`, grava `unidade` na nota e usa
  `nfse_api_ultimo_ok/erro` (RJ) e `…_sp`. O agendamento de 2h chama sem unidade, ou seja, todas as conectadas.
- `sincronizarClientes(onProgress, unidade)`: substitui só o cadastro da unidade. A rota `POST /api/clientes/sync`
  aceita `?unidade=` e, sem ela, roda as conectadas em série.
- Rotas: `POST /api/etl/sync`, `/sync/full`, `/sync/custom` aceitam `?unidade=RJ|SP`.

### OAuth (`oauthRoutes.ts`)
`/url?unidade=SP` coloca a unidade no `state` (`SP.xxxx`). `/callback` lê a unidade do `state` (state sem prefixo
= RJ) e redireciona com `&unidade=SP` só para SP. `/exchange` aceita `unidade` no body, na query ou no `state`
colado. `/status` devolve o formato antigo (RJ) + `unidades: {RJ, SP}`. Mesmo `REDIRECT_URI`.

### Leitura (padrão RJ; `SP` e `TODAS` opcionais)
Filtro aplicado em: resultado (3 endpoints), caixa-bancos, relatório anual, índices (inclui saldos: no
Consolidado a chave é unidade+instituição), comparativo CC, resumo do período, evolução mensal, distribuição de
lucros, despesas agrupadas, detalhe por CC, inadimplência (aging, detalhe, comparativo; `resolverGruposPorCliente`
filtra pela unidade), indicadores ao vivo da API (cada conta no escopo é consultada e os valores somados; SP não
conectada = seção "indisponível"), histórico de importações e auditoria (`?unidade=SP`; `TODAS` cai no RJ).

Regras específicas:
- **Bruto × líquido / CSV só RJ**: Clientes & Grupos com `SP` não lê o CSV (faturamento 0,
  `fiscal.disponivel=false`) e **não** completa com o líquido da API. Com `TODAS`, o faturamento é só o CSV do RJ
  (`fiscal.unidadesSemFiscal: ['SP']`). Composição de serviços e `GET /api/clientes/faturamento-fiscal` com
  `SP` respondem vazio com `disponivel:false`.
- **Grupos por `codigo`**: a chave do grupo inclui a unidade, então RJ e SP não se fundem no Consolidado.
  Grupos e clientes ganharam o campo `unidade`. Cada título casa com o cadastro da própria unidade e as notas do
  CSV casam só com o cadastro do RJ.
- **Relatório Anual**: as listas de Investimentos/Distribuição de Lucros só valem para lançamentos do RJ. Em SP
  esses lançamentos continuam como despesa operacional até o Daniel decidir.
- **CRM** (`/api/integracao/crm/*`): fixo em RJ (cadastro, NFS-e da API e estado do sync).
- **Importação por CSV (ETL)**: grava como RJ (default) e a substituição de período apaga só RJ. A conciliação
  do CSV da prefeitura usa só o cadastro do RJ.

## Arquivos alterados
- `backend/prisma/schema.prisma`
- `backend/src/utils/unidade.ts` (novo)
- `backend/src/server.ts`
- `backend/src/services/`: `contaAzulSyncService.ts`, `nfseApiSyncService.ts`, `clientesService.ts`,
  `importacaoService.ts`, `faturamentoFiscalService.ts`
- `backend/src/routes/`: `syncRoutes.ts`, `oauthRoutes.ts`, `auditRoutes.ts`, `importacaoRoutes.ts`
- `backend/src/utils/grupoEconomico.ts`
- `backend/src/controllers/`: `apiContaAzulController.ts`, `caixaBancosController.ts`, `clientesController.ts`,
  `comparativoCCController.ts`, `despesasController.ts`, `detalheController.ts`, `distribuicaoLucrosController.ts`,
  `evolucaoMensalController.ts`, `faturamentoFiscalController.ts`, `inadimplenciaCSVController.ts`,
  `inadimplenciaComparativoController.ts`, `inadimplenciaDetalheController.ts`, `indicesController.ts`,
  `integracaoCrmController.ts`, `relatorioAnualController.ts`, `resultadoController.ts`, `resumoPeriodoController.ts`

Não mexi: `scripts/` (diagnósticos que continuam só RJ), custeio, frontend.
Também rodei `npm ci` no backend (faltava `node_modules`) e `prisma generate`. Isso não altera arquivo versionado.

## Pontos de dúvida / atenção
1. **Não existe agendamento do sync incremental** no código: só o de NFS-e (2h). A spec cita "incremental e
   NFS-e a cada 2h". Mantive como está. Se o incremental automático existe fora do app (cron na VPS?), ele chama
   `POST /api/etl/sync` sem unidade e passa a incluir SP quando SP estiver conectado.
2. **Sync de clientes fora da trava** (`comTravaDeSync`), e os indicadores ao vivo e a auditoria também. É assim
   desde antes, mas um refresh de token em paralelo com o sync de NFS-e pode invalidar o token. Recomendo pôr
   sob a trava numa etapa própria. Não mudei para não alterar o comportamento atual.
3. **Ranking de devedores no Consolidado**: o agrupamento é pelo nome do cliente/centro de custo (não por
   `codigo`). Com `TODAS`, o mesmo nome no RJ e em SP soma na mesma linha. Decidir na etapa 3 se separa.
4. **Importação por CSV do Conta Azul (ETL)** fica sempre como RJ. Se SP também for importar CSV, precisa
   receber a unidade no upload.
5. **Clientes & Grupos com `TODAS`**: `mesesAusentes` reflete só o CSV do RJ. O frontend deve usar
   `fiscal.disponivel`/`unidadesSemFiscal` para não exibir "meses ausentes" de SP.
6. `POST /api/etl/sync?unidade=SP` sem SP conectado responde HTTP 500 com `success:false`, porque a rota usa 500
   para qualquer falha. Talvez valha 400/409 quando o frontend passar a usar.
7. Sugestão para o CLAUDE.md, depois do commit: registrar o campo `unidade` (default RJ), `getAPI(unidade)` e
   as chaves `_sp`, e dizer que sync/limpeza são sempre filtrados por unidade.

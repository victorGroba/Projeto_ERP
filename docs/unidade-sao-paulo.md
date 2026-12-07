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

## Etapa 3b — animação de troca de unidade (Lumen)

Pedido do Victor (04/12/2026): ao trocar a unidade no seletor, uma animação **leve, bonita, rápida e sutil**
que entra na tela toda e depois sai: um avião saindo de um estado para o outro sobre o mapa do Brasil.

- Overlay de tela cheia (fundo translúcido com leve blur sobre o app), mapa do Brasil em traço fino com
  pontos marcando RJ e SP (posições geográficas aproximadas corretas).
- Rio → São Paulo e São Paulo → Rio: avião pequeno percorre um arco curto entre os dois pontos, deixando um
  rastro tracejado que se desenha; o ponto de destino pulsa uma vez e mostra o nome da unidade.
- Para/de Consolidado: variação coerente (ex.: os dois pontos acendem e uma linha os une; o avião faz o
  trecho saindo da unidade anterior). Proponha a mais elegante.
- Duração total ~1,2–1,6 s (entrada, voo, saída). A tela por trás troca de unidade durante a animação, então
  ao sair o usuário já vê os dados novos. Não deve atrasar nem travar a troca; clique ou Esc encerra na hora.
- Não animar no carregamento inicial nem ao clicar na unidade que já está ativa.
- `prefers-reduced-motion`: sem voo (no máximo um fade curto ou nada).
- SVG inline + CSS/Web Animations; nenhuma biblioteca nova pesada. Contorno do Brasil simplificado (poucos KB).
- Cores do design system (`--primary`, `--brand-teal`, `--brand-graphite`, superfícies); nenhuma cor nova.
  Nada de cor de sinal (success/danger) na animação.
- Pronto quando: build ok; GIF ou sequência de prints (início, meio, fim) de RJ→SP e SP→RJ em
  `docs/unidade-sao-paulo-etapa3/animacao/`; relatório curto no fim de `docs/unidade-sao-paulo-etapa3-relatorio.md`.

## Etapa 4 — faturamento de SP em Clientes & Grupos (Rebar + Lumen)

Investigado em 07/12/2026 na conta de SP:
- `GET /v1/notas-fiscais-servico/{id}` **não existe** (404). Mas cada nota da listagem traz `id_venda`.
- `GET /v1/venda/{id_venda}` (`getVendaById`) → `venda.composicao_valor.valor_bruto` (+ `desconto`, `impostos`, `valor_liquido`).
- `GET /v1/venda/{id_venda}/itens` → itens `{ nome, descricao, tipo: "SERVICO", quantidade, valor }`.
- Nov/2026 inteiro (69 notas EMITIDAS de SP, todas com `id_venda`): `valor_total_nfse` == `valor_bruto` da venda em 69 de 69 (R$ 51.235,51 nos dois). Em SP as notas não têm retenção — o valor da nota já é o bruto. Manter o enriquecimento mesmo assim (itens para a composição e proteção se um dia houver retenção).

### Backend (Rebar)
- `NotaFiscalServicoApi` ganha `idVenda String?`, `valorBruto Float?` e `enriquecidaEm DateTime?`; novo model
  `ItemNotaFiscalApi` (notaId → NotaFiscalServicoApi, cascade; descricao, descricaoNormalizada — mesma normalização
  do `ItemNotaFiscal`; quantidade, valorUnitario, valorTotal). Só colunas/tabelas novas (db push sem perda).
- Enriquecimento **só SP** (RJ segue o CSV): no sync de NFS-e, para cada nota EMITIDA de SP com `id_venda` ainda não
  enriquecida, buscar venda + itens e gravar `valorBruto` e os itens. Respeitar rate limit (pausa ~300 ms, retry de 429
  já existe) e a trava `comTravaDeSync`.
- **Histórico de SP**: o sync normal relê 75 dias. Criar um comando/rotina única para carregar as NFS-e de SP desde
  2025-01-01 (janelas de 15 dias) + enriquecimento, para a comparação ano a ano funcionar. Rodar em segundo plano.
- `GET /api/clientes?unidade=SP`: faturamento por cliente a partir das NFS-e de SP (EMITIDA, por competência):
  **bruto** = `valorBruto` (se ausente, `valorLiquido` e contar a nota como "sem bruto" num campo de cobertura),
  **líquido** = `valorLiquido` da nota, impostos = bruto − líquido. Cliente resolvido pelo cadastro de SP (documento →
  ClienteContaAzul SP; sem `codigo`, cada cliente é o próprio grupo). Mesmo formato de resposta que o RJ hoje
  (`fiscal.disponivel=true` para SP, com `fonte: 'API'`).
- `GET /api/clientes/servicos?unidade=SP`: composição de vendas a partir de `ItemNotaFiscalApi`.
- `TODAS`: soma bruto do CSV (RJ) + bruto da API (SP) — os dois são bruto fiscal, pode somar; líquido idem.
  Remover `unidadesSemFiscal: ['SP']` quando SP tiver dados.
- CRM continua só RJ. Nada muda para `unidade=RJ`.

### Frontend (Lumen)
- Remover os avisos "só Rio" de faturamento/composição em Clientes & Grupos quando o backend mandar
  `fiscal.disponivel=true` para SP/Consolidado; mostrar a fonte discretamente ("NFS-e via Conta Azul" em SP).
- Se houver notas sem bruto (cobertura < 100%), aviso discreto com a porcentagem.
- Pronto quando: build ok; prints de Clientes & Grupos em SP e Consolidado (mock); relatório curto.

Sem commit/deploy. Relatórios em `docs/unidade-sao-paulo-etapa4-relatorio.md` (uma seção por agente).

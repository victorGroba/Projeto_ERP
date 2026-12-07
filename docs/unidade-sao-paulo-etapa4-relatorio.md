# Etapa 4: faturamento de SP em Clientes & Grupos (relatório)

## Frontend (Lumen, 07/12/2026)

**Contrato combinado com o Rebar.** `fiscal.fonte` vale `'CSV'` no RJ, `'API'` em SP e `'CSV+API'` no Consolidado. `fiscal.coberturaBruto` é `{ notas, semBruto }`, e no RJ vem `{0, 0}`. `/api/clientes/servicos` também ganha `fonte` e `unidadesSemFiscal`. Se SP ainda não tiver nenhuma NFS-e gravada, o backend volta a mandar `disponivel=false` e SP em `unidadesSemFiscal`, como antes.

**Mudanças em `frontend/src/pages/Clientes.tsx` e `Clientes.css`:**
- **Avisos "só Rio":** os de faturamento e de composição de vendas agora só aparecem se SP não tiver fiscal: `disponivel=false` em SP, ou `'SP'` em `unidadesSemFiscal` no Consolidado. O texto passou a dizer que "ainda não há NFS-e de SP lidas do Conta Azul", em vez de "SP não tem CSV".
- **Fonte do faturamento:** aparece discreta embaixo do card "Faturamento bruto fiscal": "NFS-e via Conta Azul" em SP; no Consolidado, "Rio: NFS-e da prefeitura (CSV) · São Paulo: NFS-e via Conta Azul". A composição de vendas mostra a fonte no rodapé quando não é CSV. O texto de introdução também se ajusta à unidade.
- **Textos que só valiam para o CSV:** com fonte API, os avisos de mês faltando e de comparação falam em "NFS-e lidas do Conta Azul", e não em "CSV". O card "Cobertura fiscal" vira "Meses com NFS-e". O líquido descreve o desconto como "retenções na nota", e não "CSLL/IR".
- **Cobertura do bruto:** se `semBruto > 0`, aparece uma nota discreta (ícone de informação, sem cor de alerta), por exemplo: "3,2% das NFS-e de São Paulo (6 de 187) vieram sem o valor bruto da venda; nelas foi usado o valor líquido…".
- **Importação de CSV em SP:** o bloco continua fora de SP. Quando SP tem dados, não aparece nenhum aviso no lugar dele.

**`devMock.ts`:** simula o contrato acima por unidade. Em SP cada cliente vira o próprio grupo, sem código, e o mock traz 6 de 187 notas sem bruto. Com `?mock=1&semFiscalSP=1`, simula SP ainda sem nenhuma NFS-e.

**Verificação:**
- `npx tsc --noEmit` e `npm run build` passaram.
- No navegador, com o mock:
  - SP: sem aviso "só Rio", fonte e nota de cobertura aparecem, composição com fonte no rodapé;
  - Consolidado: fonte dupla;
  - SP e Consolidado com `semFiscalSP=1`: os avisos antigos voltam, com o texto novo;
  - RJ: sem mudança visível, só a linha de fonte "NFS-e da prefeitura (CSV)".
- Prints em `docs/unidade-sao-paulo-etapa4/` (clientes-sp.jpg e clientes-consolidado.jpg).

**Pendências:**
- Testar contra o backend real do Rebar.
- Confirmar com o Rebar o que `mesesImportados`/`mesesAusentes` significam para SP. Assumi que são os meses com NFS-e lidas da API.
- O filtro de grupo da composição continua listando só códigos do RJ, porque SP não tem códigos hoje.

## Backend (Rebar, 07/12/2026)

Não rodei nada contra a API real. Não fiz commit nem deploy.

### Banco (só colunas e tabela novas: o `db push` aplica sem perda)
- `NotaFiscalServicoApi` ganhou `idVenda`, `valorBruto` e `enriquecidaEm`, mais a relação `itens`.
- Model novo `ItemNotaFiscalApi`: `notaId` em cascade, `descricao`, `descricaoNormalizada` (com o mesmo `normalizeServico` do CSV, agora exportado), `quantidade`, `valorUnitario` e `valorTotal`.

### Sync de NFS-e (`nfseApiSyncService.ts`)
- O sync grava o `id_venda` das duas unidades. O upsert não mexe no que o enriquecimento já gravou. Se o `id_venda` de uma nota mudar, ela volta a ficar pendente.
- `enriquecerNotas` roda **só para SP**, logo depois de cada leitura de 2h e dentro da mesma trava. Para cada venda pendente, ele faz `getVendaById` e `getItensVenda`, este último um método novo no `contaAzulApi.ts`.
  - Pausa de 300 ms entre vendas e 150 ms entre as duas chamadas. O retry de 429/5xx já existia no `getWithRetry`.
  - Cada rodada processa no máximo 300 vendas, para não prender a trava; o que sobrar fica para a rodada seguinte.
- O bruto vem de `composicao_valor.valor_bruto`.
  - Quando uma venda tem mais de uma nota emitida, o bruto e os itens são repartidos pelo líquido de cada nota.
  - Venda que dá 404 fica marcada como enriquecida, sem bruto. Ela entra pelo líquido e conta em `semBruto`.
  - Qualquer outro erro interrompe só o enriquecimento; a leitura das notas fica gravada.
- O campo `valor` dos itens é ambíguo (unitário ou total da linha). O código escolhe a leitura cuja soma fica mais perto do bruto da venda; sem bruto, trata como unitário. **Conferir no 1º enriquecimento real.**
- Histórico: `POST /api/etl/sync/nfse-historico?desde=2025-01-01`. Só SP, padrão `desde` = 2025-01-01.
  - Roda em segundo plano dentro da trava e devolve 202, ou 409 se já estiver rodando.
  - Lê as notas em janelas de 15 dias, enriquece tudo e grava `nfse_api_historico_sp` no AppConfig.
  - Progresso em `GET /api/etl/sync/nfse-historico/status`.
  - Enquanto roda, os outros syncs ficam bloqueados pela trava, inclusive o de 2h, que fica para a rodada seguinte.

### Leituras (`clientesController.ts`)
- `GET /api/clientes`: SP soma o faturamento das NFS-e emitidas da API (`EMITIDA` e `CORRIGIDA_SUCESSO`) por competência.
  - O faturamento é `valorBruto`, ou `valorLiquido` quando falta o bruto. Os impostos são bruto − líquido.
  - O cliente é resolvido pelo cadastro de SP. Nota sem cadastro vira `nao-vinculado-fiscal:SP:<doc>`.
  - TODAS soma o CSV do RJ com a API de SP.
  - Campos novos: `fiscal.fonte`, `fiscal.coberturaBruto`. `unidadesSemFiscal` só inclui SP enquanto não houver nenhuma NFS-e de SP gravada.
  - Meses importados de SP: os meses inteiros entre o início da cobertura (o `desde` do histórico, ou a janela do último sync OK) e a data do último sync OK. No TODAS, um mês só conta como importado se as duas fontes o cobrirem.
- `GET /api/clientes/servicos`: SP usa `ItemNotaFiscalApi`; uma nota ainda sem itens entra como "Não classificado".
  - TODAS junta as duas fontes; a resposta ganha `fonte`.
- **Com `unidade=RJ` nada muda**, a não ser os campos novos `fonte: 'CSV'` e `coberturaBruto {0,0}`.

### Teste
O teste rodou numa cópia do dev.db, com clientes e notas de SP inseridos à mão e uma API falsa no enriquecimento.
- Enriquecimento: o bruto, os itens com `valor` unitário e com `valor` total, a venda dividida entre 2 notas e o 404 deram certo. A nota cancelada e a nota do RJ ficaram de fora, e a segunda rodada não fez nenhuma chamada.
- `/clientes` e `/servicos` deram certo em SP, TODAS e RJ, incluindo a comparação com nov/2025 e o caso de SP sem notas.
- `tsc` e build passaram.

### Depois do deploy
1. Rodar o histórico de SP uma vez, quando não houver outro sync em andamento.
2. Na primeira venda real, conferir se `valor` do item é unitário.

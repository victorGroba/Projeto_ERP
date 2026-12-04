# Etapa 3: seletor de unidade no frontend (relatório)

04/12/2026. Sem commit e sem deploy. `npm run build` do frontend ok (inclui o `tsc`).

## O que mudou

### Arquivos novos
- `frontend/src/context/UnidadeContext.tsx`: estado `RJ | SP | TODAS` (padrão `RJ`), guardado no `localStorage` (`ca-bi:unidade`). Inclui o **interceptor global do axios**.
- `frontend/src/components/UnidadeSelector.tsx` + `.css`: o seletor (controle segmentado com `role="radiogroup"` e navegação por setas), o `AvisoSoRio` (aviso de dado só do Rio) e a `TagUnidade` (RJ/SP nas listas do Consolidado). Só usa tokens que já existiam.

### Arquivos alterados
- `App.tsx`: `UnidadeProvider` na raiz e seletor no topbar, ao lado do usuário. `<Outlet key={unidade}>`: trocar a unidade remonta a tela e refaz todas as leituras (o período global fica preservado, porque o provider dele está acima). Custeio Analítico e Histórico ganham aviso de "só Rio" no topo.
- `Clientes.tsx`:
  - em SP, o bloco de importação do CSV da prefeitura dá lugar a um aviso;
  - no Consolidado, um aviso diz que o fiscal é só do Rio e o botão de importar fica travado;
  - os avisos de "CSV faltando" e "sem comparação" são suprimidos quando `fiscal.disponivel=false`;
  - a chave dos grupos inclui a unidade (`RJ:GRP-001` ≠ `SP:GRP-001`);
  - tag RJ/SP ao lado do nome do grupo no Consolidado;
  - o facet de grupo não repete códigos;
  - a composição de serviços mostra um aviso em SP e no Consolidado e lista só códigos do Rio no select;
  - o CSV exportado ganha a coluna Unidade no Consolidado.
- `RelatorioAnual.tsx`: aviso de que Investimentos e Distribuição de Lucros só saem do operacional nos lançamentos do Rio. Upload de CSV travado fora do Rio.
- `Importacao.tsx`: upload de CSV travado fora do Rio, com aviso. Os botões de sync não mudaram: sem `unidade`, o sync percorre todas as contas conectadas.
- `VistaoGeral.tsx`: o selo de idade dos dados ("Dados de hoje", "Dados nunca sincronizados", conforme o caso) chamava `/api/sync/status`, uma rota que não existe (o backend serve `/api/etl/sync/status`). Agora chama a rota certa e usa `ultimoSyncPorUnidade`; no Consolidado vale o sync mais antigo.
- `devMock.ts` (só dev, com `?mock=1`): mock do sync status na rota certa e tags RJ/SP simuladas no Consolidado.

## Decisões
1. **O interceptor só inclui o que está numa lista** (não exclui o que está numa lista): só acrescenta `unidade` a **GET** de `/api/dashboard/*` e `/api/clientes*`, exceto `/api/clientes/sync*`. Todo o resto sai sem o parâmetro, e o backend trata como RJ:
   - `oauth` e `auth`;
   - `custos`;
   - `etl` (sync, upload e histórico, que é só de CSV);
   - `audit` (Configurações, uma conta por vez);
   - `integracao`.

   Se aparecer uma leitura nova, ela continua em RJ até alguém incluí-la na lista. Não há risco de mandar `unidade` onde não deve.
2. **Recarga por remontagem (`key`)**, em vez de pôr `unidade` nas dependências dos efeitos de cada uma das ~12 telas. Isso gasta menos código e não esquece nenhuma tela. O custo é que, ao trocar a unidade, o estado local da tela volta ao inicial (aba aberta, grupo expandido etc.).
3. **CSV fora do Rio fica travado** (CSV de lançamentos e CSV da prefeitura). O backend grava todo CSV como RJ. Assim ninguém importa a planilha de SP com SP selecionado achando que ela entrou em SP.
4. Cada aba do navegador mantém a sua unidade (dá para pôr Rio e SP lado a lado). O `localStorage` só lembra a última escolha.
5. Rótulos: "Rio de Janeiro | São Paulo | Consolidado"; abaixo de 900px, "Rio | SP | Consolidado". Abaixo de 640px, o seletor desce para uma linha própria no topbar.

## Verificação
- Rede (contra o backend local): com SP selecionado, a Visão Geral manda `...&unidade=SP` em `inadimplencia/aging`, `despesas/resumo-periodo`, `despesas/caixa-bancos` e `resultado/mensal`. O `etl/sync/status` sai sem o parâmetro. Os 401 são esperados, porque o token local era falso.
- Prints em `docs/unidade-sao-paulo-etapa3/`, com mock e sem dados reais:
  - 01: antes, Visão Geral;
  - 02 e 03: depois, Visão Geral no Rio e em SP;
  - 04 a 06: Clientes em SP e no Consolidado (com as tags);
  - 07: Custeio em SP;
  - 08: Relatório Anual em SP, sem mock;
  - 09 e 10: celular, antes e depois.
- Com o padrão `RJ` as telas ficam iguais às de hoje (fora o seletor e o selo do sync, que agora funciona).

## Dúvidas e pontos para o Victor
- **Celular**: o shell inteiro não tem layout de celular (a barra lateral fixa ocupa metade da tela). Isso já era assim antes. Ajustei só o topbar para o seletor caber.
- **Mock do Relatório Anual** (`?mock=1`): a tela quebra com o mock, mesmo na versão antes da mudança (o mock não traz um bloco que a tela lê: `Cannot read properties of undefined (reading 'totalAnterior')`). É só do mock local. O print 08 foi tirado sem mock.
- **Clientes em SP fica quase vazio**: a lista só mostra grupos com faturamento, e o faturamento é do CSV da prefeitura. Isso vem da regra bruto × líquido e é decisão da etapa 2/4, se SP terá faturamento pela API.
- O texto fixo do topo da tela Clientes ("O fechamento fiscal vem das NFS-e da prefeitura…") não muda por unidade; o aviso logo abaixo explica a situação em SP.
- `Configurações → comparar com a API` (`/api/audit/comparar`) continua no Rio. Se quiserem auditar SP, dá para passar a unidade selecionada (o backend aceita `?unidade=SP`).

# Cadastro de clientes: relatório do frontend (Lumen, 07/12/2026)

## O que foi feito
- **`frontend/src/pages/CadastroClientes.tsx`** e **`CadastroClientes.css`** (arquivos novos): a tela.
- **`App.tsx`**: item "Cadastro de clientes" no menu (logo abaixo de "Clientes & Grupos", ícone `Contact`), título e rota `/cadastro-clientes`.
- **`devMock.ts`**: mock de `GET /api/clientes/cadastro` e `/exportar` no contrato do doc (RJ 1.582, SP 541, Consolidado 2.123; parte sem endereço/CNPJ). `?mock=1&cadastroVazio=1` simula o cadastro vazio. O mock lê a unidade do `localStorage`, porque o interceptor dele roda antes do que acrescenta `?unidade`.

## Tela
- **Contadores no topo:** total (com nº de inativos), sem endereço, sem CNPJ/CPF e data da última sincronização. "Sem endereço" e "Sem CNPJ/CPF" funcionam como filtro: um clique aplica, outro tira. O card ativo fica destacado em âmbar.
- **Busca:** por nome, razão social, cidade (sem diferenciar acento nem maiúscula) ou CNPJ/CPF, com ou sem pontuação (a partir de 3 dígitos).
- **Filtros:** UF, cidade (a lista se ajusta à UF escolhida), PJ/PF (pelo nº de dígitos do documento; sem documento, pelo `tipoPessoa`) e ativos/inativos. Mostra "Mostrando X de Y" e tem o botão "Limpar filtros".
- **Tabela:** Cliente (com a razão social embaixo, só quando for diferente do nome), CNPJ/CPF, Endereço (rua, nº · complemento · bairro), Cidade/UF, CEP e Contato (e-mail clicável e telefone). Cadastro inativo aparece esmaecido e com selo. Dado que falta aparece com selo âmbar: "sem endereço", "incompleto" (tem rua mas falta CEP) ou "sem CNPJ/CPF". No Consolidado, cada linha leva a tag RJ/SP (`TagUnidade`). A tabela é paginada de 50 em 50, e a página volta para a 1 quando um filtro muda.
- **Exportar para Excel (N):** baixa o arquivo como blob, com o nome vindo do `Content-Disposition` (se faltar, usa `clientes-<unidade>-AAAA-MM-DD.xlsx`). O número de clientes aparece no próprio botão, e o tooltip avisa que a planilha traz **todos** os clientes da unidade, sem os filtros da tela. Se o servidor recusar, a mensagem de erro dele aparece na tela.
- **Cadastro vazio:** explica que o cadastro vem do Conta Azul e leva para Clientes & Grupos, onde fica o botão "Sincronizar cadastros".
- Segue o design system: tokens existentes, `Button`/`Tooltip` (shadcn/Radix). Sem count-up e sem hero.

## Verificação
- `npx tsc --noEmit` e `npm run build` passaram.
- Testado no navegador com `?mock=1`, em desktop:
  - troca entre RJ, SP e Consolidado;
  - filtro "Sem endereço": 256 de 2.123;
  - busca por `549124803` (CPF sem pontuação): 1 resultado;
  - busca por `niteroi`, sem acento: 172 resultados;
  - paginação: 43 páginas;
  - exportação: gerou o download `clientes-TODAS-2026-12-07.xlsx`, com o nome vindo do header.
- Prints em `docs/cadastro-clientes/`, de 01 a 05: Rio, SP, Consolidado, filtro de incompletos e estado vazio.

## Pendências
- **Integração com o backend real:** quando o Rebar terminar, abrir a tela sem `?mock=1`. O contrato usado é exatamente o do doc. Se o Express não expuser o `Content-Disposition`, o nome do arquivo cai no padrão (mesma origem pelo proxy, então não deve acontecer).
- Não foi feita a rodada no celular. O layout tem regras para telas de até 720px, mas não foi conferido num aparelho.

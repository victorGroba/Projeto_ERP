# Cadastro de clientes: relatório do backend (07/12/2026)

## O que mudou
- `prisma/schema.prisma`: `ClienteContaAzul` ganhou `logradouro`, `numero`, `complemento`, `bairro` e `cep`, todos `String?`.
  São só colunas opcionais novas, então o `prisma db push` do start do container aplica sem perder dados.
- `services/clientesService.ts`: `mapPessoa` preenche os campos novos a partir de `enderecos[0]` (`estado` vira `uf`, como já fazia).
  `sincronizarClientes` agora busca o detalhe (`GET /v1/pessoas/{id}`) de **todos** os clientes, não só dos que vêm sem `codigo`.
  A pausa de 150 ms continua, o retry de 429/5xx continua no `getWithRetry`, e a deduplicação por id com o `deleteMany` + `createMany` atômico ficou igual.
- `controllers/cadastroClientesController.ts` (novo): `getCadastroClientes` e `exportarCadastroClientes`.
- `routes/clientesRoutes.ts`: `GET /cadastro` e `GET /cadastro/exportar`, com auth. O arquivo não tem rotas com parâmetro.

## Contrato
Segue o formato de `docs/cadastro-clientes.md` sem mudanças.
- `sincronizadoEm` vem `null` quando a unidade não tem cadastro.
- A exportação manda `Access-Control-Expose-Headers: Content-Disposition`, para o frontend conseguir ler o nome do arquivo.
- O nome do arquivo leva a unidade em minúsculas e a data de São Paulo: `clientes-rj-2026-12-07.xlsx`, `clientes-sp-…`, `clientes-todas-…`.
- A planilha tem uma aba "Clientes", com autofiltro e larguras de coluna ajustadas.
- `documento` e `cep` são formatados quando têm 14/11 e 8 dígitos. Fora desses tamanhos, voltam como estão.
- A lista é reordenada em pt-BR, sem diferenciar maiúsculas e acentos (o `orderBy` do SQLite diferencia).

## Teste
O teste rodou numa cópia do `dev.db` (no scratchpad), com 3 clientes inseridos à mão: 2 do RJ (PJ completo, e PF inativa sem endereço) e 1 de SP (sem documento).
- RJ, SP, TODAS e a chamada sem parâmetro (que cai em RJ): total, ordenação, formatação, `telefone` (comercial primeiro, depois celular), `semEndereco`/`semDocumento` e `sincronizadoEm` deram certo.
- Exportação: o header e o nome do arquivo saíram certos, a coluna Unidade aparece só no TODAS, as colunas estão na ordem pedida e o "Endereço completo" pula as partes vazias.
- `npx tsc --noEmit` e `npm run build` passaram.

## Atenção
- **O sync de clientes fica mais lento.** Agora é uma chamada de detalhe por cliente, a cerca de 0,3–0,5 s cada (pausa mais latência).
  São uns 1.580 clientes no RJ, de 8 a 13 min, e 541 em SP, de 3 a 5 min. O status de progresso (`processados`/`total`) continua funcionando.
- **Os endereços só aparecem depois do primeiro sync de clientes após o deploy.** Antes disso, todos os clientes vêm com `semEndereco: true`.
- O valor de `tipoPessoa` sai como a API do Conta Azul manda (na listagem, "Jurídica"/"Física"). Não normalizei.
  Se o detalhe trouxer outra grafia, ela passa a valer depois do sync.
- Sem commit e sem deploy.

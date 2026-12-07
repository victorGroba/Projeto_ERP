# Tela "Cadastro de clientes" (Rio e São Paulo)

Pedido do Victor (07/12/2026): uma tela que mostre todos os clientes, do Rio e de SP, com nome,
endereço e CNPJ, e exportação para Excel. Motivo: precisou de uma relação dos clientes de SP e não
conseguiu tirar pelo Conta Azul (foi gerada à mão pela API em 07/12/2026).

## Backend (Rebar)

### Dados
- `ClienteContaAzul` ganha: `logradouro`, `numero`, `complemento`, `bairro`, `cep` (todos `String?`).
  `cidade`/`uf`/`nomeEmpresa`/`documento`/`email`/telefones já existem. Só colunas opcionais novas:
  o `prisma db push` da produção aplica sem perda.
- A listagem `GET /v1/pessoas` **não traz endereço** (conferido em 07/12/2026, mesmo com `comEndereco`).
  O endereço vem no detalhe `GET /v1/pessoas/{id}` em `enderecos[0]` com as chaves
  `cep, logradouro, numero, complemento, bairro, cidade, estado, pais`.
  Hoje `sincronizarClientes` só busca o detalhe quando falta `codigo`; passa a buscar o detalhe de **todos**
  (mantendo a pausa e o retry de 429 já existentes). O sync de clientes fica mais lento (RJ ~1.580
  clientes): aceitável, avisar no relatório quanto tempo estimado.
- `mapPessoa` preenche os campos novos a partir de `enderecos[0]` (e `estado` → `uf`).
- Manter a deduplicação por id e o `deleteMany({ unidade })` + `createMany` atômico.

### API (contrato combinado com o frontend — não mudar sem avisar)
`GET /api/clientes/cadastro?unidade=RJ|SP|TODAS` (auth; padrão RJ como as demais leituras):
```json
{
  "unidade": "SP",
  "sincronizadoEm": "2026-12-07T14:00:00.000Z",
  "total": 541,
  "clientes": [{
    "id": "uuid", "unidade": "SP", "codigo": null,
    "nome": "…", "nomeEmpresa": "…", "documento": "12.345.678/0001-90", "tipoPessoa": "Jurídica",
    "logradouro": "…", "numero": "…", "complemento": "…", "bairro": "…",
    "cidade": "…", "uf": "SP", "cep": "01234-567",
    "email": "…", "telefone": "…", "ativo": true,
    "semEndereco": false, "semDocumento": false
  }]
}
```
- `documento` formatado (CNPJ `00.000.000/0000-00`, CPF `000.000.000-00`); `cep` `00000-000`;
  `telefone` = comercial, senão celular. Ordenado por nome. `sincronizadoEm` = maior `sincronizadoEm` do escopo.
- `semEndereco` = sem logradouro **ou** sem CEP; `semDocumento` = documento vazio.

`GET /api/clientes/cadastro/exportar?unidade=RJ|SP|TODAS` → arquivo `.xlsx` (lib `xlsx` já está no backend),
`Content-Disposition: attachment; filename="clientes-<unidade>-AAAA-MM-DD.xlsx"`. Colunas, nesta ordem:
Unidade (só no TODAS), Nome, Razão social, CNPJ/CPF, Tipo, Logradouro, Número, Complemento, Bairro,
Cidade, UF, CEP, Endereço completo, E-mail, Telefone, Ativo. Endereço completo = "Rua, Nº - Compl. - Bairro - Cidade/UF - CEP" sem partes vazias.

Registrar as rotas **antes** de qualquer rota com parâmetro em `clientesRoutes.ts`.

### Pronto quando
`npx tsc --noEmit` + build ok; teste do endpoint com o banco local (pode inserir 2–3 clientes à mão numa
cópia do dev.db); relatório curto em `docs/cadastro-clientes-relatorio-backend.md`. Sem commit/deploy.

## Frontend (Lumen)

- Nova página **"Cadastro de clientes"** no menu lateral (perto de "Clientes & Grupos"), rota `/cadastro-clientes`.
- Segue o seletor de unidade (o interceptor já cobre GET `/api/clientes*`); no Consolidado, tag RJ/SP por linha.
- Topo: total de clientes, quantos sem endereço, quantos sem CNPJ/CPF, data do último sync do cadastro
  (`sincronizadoEm`). Os dois contadores de incompletos funcionam como filtro ao clicar.
- Busca por nome, razão social, CNPJ/CPF (com ou sem pontuação) ou cidade; filtros por UF/cidade, tipo (PJ/PF)
  e ativo/inativo. Tabela: Nome (razão social embaixo, menor), CNPJ/CPF, Endereço (rua, nº, bairro),
  Cidade/UF, CEP, Contato (e-mail/telefone). Paginação ou virtualização (Consolidado ~2.100 linhas).
- Botão **"Exportar para Excel"**: baixa `/api/clientes/cadastro/exportar` como blob (a unidade vai pelo
  interceptor) com o nome de arquivo do header. A exportação traz **todos** os clientes da unidade
  (não só o filtro da tela) — deixar isso claro no botão/tooltip.
- Estado vazio útil: se não houver cadastro sincronizado, apontar para o botão de sincronizar clientes existente.
- Design system do CLAUDE.md (é tela de tabela/CRUD, sem count-up/hero pesado; tokens existentes, shadcn/Radix).
- Enquanto o backend não estiver pronto, usar o mock do dev (`devMock.ts`) com o contrato acima.
- Pronto quando: build ok; prints desktop (RJ, SP, Consolidado, filtro de incompletos) em
  `docs/cadastro-clientes/`; relatório curto em `docs/cadastro-clientes-relatorio-frontend.md`. Sem commit/deploy.

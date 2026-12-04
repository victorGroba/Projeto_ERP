import { PrismaClient } from '@prisma/client';
import { STATUS_RECEITA } from '../utils/statusReceita';
import { ContaAzulAPI } from './contaAzulApi';
import { distribuirParcelaPorRateio, LinhaRateio, SEM_CENTRO_DE_CUSTO } from './rateioDespesas';
import { sufixoChave, Unidade, UNIDADES } from '../utils/unidade';

const prisma = new PrismaClient();

// Regra de negócio (confirmada pelo usuário em 2026-07-10, ver memória "regra_despesas_reais"):
// uma despesa só é "real" (conta pro caixa) se estiver Quitada/Paga.
//
// IMPORTANTE (2026-07-15, corrigido após dado real da API — não chutar de novo sem
// checar): o endpoint /financeiro/eventos-financeiros/contas-a-pagar/buscar usa o
// MESMO vocabulário de status de contas a receber — o rótulo de "pago" pra uma
// despesa é 'RECEBIDO' (status bruto "ACQUITTED" = quitado), não 'PAGO'/'QUITADO'.
// Confirmado inspecionando itens reais (ver [Sync][DIAG] nos logs). Mantemos
// PAGO/QUITADO/PAID como candidatos extras por segurança, caso apareçam variações.
//
// A parte de "whitelist de conta bancária" da regra original FOI REMOVIDA daqui:
// o campo `conta_financeira` simplesmente não vem nesse endpoint (confirmado: 0 de
// 8088 itens reais tinham esse campo) — o número de referência do usuário
// (R$ 6.246.089,02) veio do relatório "Extrato de Movimentação" do Conta Azul, que
// é uma fonte de dados diferente (movimentação bancária real, não a listagem de
// títulos a pagar). Precisa investigar de onde puxar conta bancária por título antes
// de reaplicar esse filtro — não reintroduzir sem validar contra dados reais de novo.
const STATUS_QUITADO = new Set(['RECEBIDO', 'PAGO', 'QUITADO', 'PAID']);
// Título parcialmente pago (ex.: fatura de cartão paga em parte) — a parte já paga
// (campo `pago`) é dinheiro que efetivamente saiu do caixa e deve contar, mesmo o
// título como um todo ainda não estar quitado. Confirmado com dado real 2026-07-15
// (ver [Sync][DIAG-VALOR]): excluir esses títulos por completo sub-contava despesas.
const STATUS_PARCIAL = new Set(['RECEBIDO_PARCIAL']);

function isDespesaReal(item: any): boolean {
    const status = (item.status_traduzido || '').toUpperCase();
    return STATUS_QUITADO.has(status) || STATUS_PARCIAL.has(status);
}

function valorPagoDoItem(item: any): number {
    const status = (item.status_traduzido || '').toUpperCase();
    if (STATUS_PARCIAL.has(status)) return Math.abs(item.pago || 0);
    return Math.abs(item.total || item.valor || 0);
}

// Chaves dos tokens no AppConfig por unidade (RJ mantém as chaves históricas).
export const chavesToken = (unidade: Unidade) => ({
    access: `access_token_${unidade.toLowerCase()}`,
    refresh: `refresh_token_${unidade.toLowerCase()}`,
});

/**
 * Client ID/secret do app OAuth da unidade. SP usa os próprios se existirem
 * (CONTA_AZUL_CLIENT_ID_SP/_SECRET_SP); senão, o mesmo app do RJ — a
 * expectativa é que um app só autorize as duas contas.
 */
export function credenciaisApp(unidade: Unidade): { clientId: string; clientSecret: string } {
    const rj = {
        clientId: process.env.CONTA_AZUL_CLIENT_ID_RJ || '',
        clientSecret: process.env.CONTA_AZUL_CLIENT_SECRET_RJ || '',
    };
    if (unidade === 'RJ') return rj;
    const idSp = process.env.CONTA_AZUL_CLIENT_ID_SP;
    const secretSp = process.env.CONTA_AZUL_CLIENT_SECRET_SP;
    return idSp && secretSp ? { clientId: idSp, clientSecret: secretSp } : rj;
}

// Unidade de cada cliente criado por getAPI: persistTokens grava sempre na
// chave da unidade certa, sem depender do chamador repassar a unidade (um
// cliente de SP gravando nas chaves do RJ derrubaria a conexão do RJ).
const unidadeDoCliente = new WeakMap<ContaAzulAPI, Unidade>();

export async function getAPI(unidade: Unidade = 'RJ'): Promise<ContaAzulAPI> {
    const chaves = chavesToken(unidade);
    const [accessCfg, refreshCfg] = await Promise.all([
        prisma.appConfig.findUnique({ where: { key: chaves.access } }),
        prisma.appConfig.findUnique({ where: { key: chaves.refresh } }),
    ]);
    // Tokens por variável de ambiente só existem (historicamente) para o RJ.
    const envAccess = unidade === 'RJ' ? process.env.CONTA_AZUL_ACCESS_TOKEN_RJ : undefined;
    const envRefresh = unidade === 'RJ' ? process.env.CONTA_AZUL_REFRESH_TOKEN_RJ : undefined;
    const { clientId, clientSecret } = credenciaisApp(unidade);

    // Toda renovação de token feita por este cliente já é gravada no banco na
    // hora (ver onTokensRenovados em ContaAzulAPI) — não depende do chamador
    // lembrar de chamar persistTokens nem de o trabalho terminar sem erro.
    // O refresh token gira a cada renovação: cada unidade grava o seu par.
    const api = new ContaAzulAPI(
        accessCfg?.value || envAccess || '',
        refreshCfg?.value || envRefresh || '',
        clientId,
        clientSecret,
        (access, refresh) => gravarTokens(unidade, access, refresh),
    );
    unidadeDoCliente.set(api, unidade);
    return api;
}

export async function gravarTokens(unidade: Unidade, accessToken: string, refreshToken: string): Promise<void> {
    const chaves = chavesToken(unidade);
    await Promise.all([
        prisma.appConfig.upsert({
            where: { key: chaves.access },
            update: { value: accessToken },
            create: { key: chaves.access, value: accessToken },
        }),
        prisma.appConfig.upsert({
            where: { key: chaves.refresh },
            update: { value: refreshToken },
            create: { key: chaves.refresh, value: refreshToken },
        }),
    ]);
}

export async function persistTokens(api: ContaAzulAPI): Promise<void> {
    const unidade = unidadeDoCliente.get(api);
    if (!unidade) throw new Error('persistTokens: cliente da API não foi criado por getAPI (unidade desconhecida).');
    await gravarTokens(unidade, api.getAccessToken(), api.getRefreshTokenValue());
}

/**
 * Unidade conectada = tem refresh token salvo. O RJ conta sempre como
 * conectado (comportamento histórico: sem token o sync roda e falha com erro
 * visível); SP sem token é simplesmente pulado, sem erro.
 */
export async function unidadeConectada(unidade: Unidade): Promise<boolean> {
    if (unidade === 'RJ') return true;
    const cfg = await prisma.appConfig.findUnique({ where: { key: chavesToken(unidade).refresh } });
    return !!cfg?.value;
}

export async function unidadesConectadas(): Promise<Unidade[]> {
    const conectadas: Unidade[] = [];
    for (const u of UNIDADES) if (await unidadeConectada(u)) conectadas.push(u);
    return conectadas;
}

// A API retorna apenas 'RECEBIDO' (pago) e 'EM_ABERTO' (aberto).
// Para EM_ABERTO, usamos a data de vencimento para separar A Vencer / Vencido.
// Bug corrigido: a versão anterior não reconhecia 'RECEBIDO', classificando títulos
// pagos como Vencido por causa da data passada — inflando o total de inadimplência.
function mapStatus(statusTraduzido: string, dataVencimento: Date): string {
    const s = (statusTraduzido || '').toUpperCase();
    if (s === 'RECEBIDO' || s === 'PAGO' || s === 'PAID') return STATUS_RECEITA.PAGO;
    // EM_ABERTO: A Vencer se prazo futuro, Vencido se prazo já passou
    return dataVencimento < new Date() ? STATUS_RECEITA.VENCIDO : STATUS_RECEITA.A_VENCER;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function paginateAll(fetchFn: (page: number) => Promise<any>, onProgress?: (processados: number, total: number) => void): Promise<any[]> {
    const allItems: any[] = [];
    let page = 1;
    let totalRegistros = Infinity;

    while (allItems.length < totalRegistros) {
        // Delay entre páginas para respeitar o rate limit da API (máx ~5 req/burst)
        if (page > 1) await sleep(300);

        const data = await fetchFn(page);
        const items = data?.itens || [];
        if (items.length === 0) break;

        if (page === 1) totalRegistros = data?.itens_totais ?? items.length;

        allItems.push(...items);
        onProgress?.(allItems.length, totalRegistros);
        if (allItems.length >= totalRegistros) break;

        page++;
        if (page % 50 === 0) {
            console.log(`[Sync] Paginando... página ${page}, ${allItems.length}/${totalRegistros}`);
        }
    }
    return allItems;
}

// ── Progresso do sync em andamento (pra UI mostrar "X de Y — tempo estimado") ──
interface SyncProgress {
    modo: string;
    unidade?: Unidade;
    iniciadoEm: number;
    despesas: { processados: number; total: number };
    receitas: { processados: number; total: number };
}
let progressoAtual: SyncProgress | null = null;

export function getSyncStatus(): { emAndamento: boolean; modo?: string; unidade?: Unidade; processados?: number; total?: number; elapsedMs?: number; etaMs?: number | null } {
    if (!progressoAtual) return { emAndamento: false };

    const processados = progressoAtual.despesas.processados + progressoAtual.receitas.processados;
    // Enquanto a 1ª página de cada endpoint não voltou, o total ainda é "Infinity" — não estima nada ainda.
    const totalFinito = Number.isFinite(progressoAtual.despesas.total) && Number.isFinite(progressoAtual.receitas.total);
    const total = totalFinito ? progressoAtual.despesas.total + progressoAtual.receitas.total : undefined;
    const elapsedMs = Date.now() - progressoAtual.iniciadoEm;

    let etaMs: number | null = null;
    if (totalFinito && total! > 0 && processados > 0) {
        const taxaPorMs = processados / elapsedMs;
        etaMs = Math.max(0, Math.round((total! - processados) / taxaPorMs));
    }

    return { emAndamento: true, modo: progressoAtual.modo, unidade: progressoAtual.unidade, processados, total, elapsedMs, etaMs };
}

function dateStr(d: Date): string {
    return d.toISOString().split('T')[0];
}

// A API de contas a pagar/receber recusa (400) intervalos de data maiores que
// 365 dias — vale para vencimento e para pagamento. Regra nova do Conta Azul,
// apareceu entre 11 e 13/11/2026: "O intervalo de data de vencimento excede o
// limite máximo permitido de 365 dias". Testado em produção: 2026-01-01 →
// 2027-01-01 passa, 3 anos não. Usamos 365 dias contando as duas pontas.
const DIAS_POR_JANELA = 365;

/** Quebra [inicio, fim] (AAAA-MM-DD, inclusivo) em janelas contíguas de até 365 dias. */
function janelasDeDatas(inicio: string, fim: string): Array<[string, string]> {
    const janelas: Array<[string, string]> = [];
    const fimMs = Date.parse(`${fim}T00:00:00Z`);
    let de = new Date(`${inicio}T00:00:00Z`);
    while (de.getTime() <= fimMs) {
        const ate = new Date(de);
        ate.setUTCDate(ate.getUTCDate() + DIAS_POR_JANELA - 1);
        const ateFinal = ate.getTime() > fimMs ? new Date(fimMs) : ate;
        janelas.push([dateStr(de), dateStr(ateFinal)]);
        de = new Date(ateFinal);
        de.setUTCDate(de.getUTCDate() + 1);
    }
    return janelas;
}

/**
 * paginateAll em sequência sobre várias janelas de filtro, juntando tudo sem
 * repetir título (dedupe por id). O progresso é acumulado entre as janelas.
 */
async function paginateJanelas<J>(
    janelas: J[],
    fetchFn: (janela: J, page: number) => Promise<any>,
    onProgress?: (processados: number, total: number) => void,
): Promise<any[]> {
    const porId = new Map<string, any>();
    const semId: any[] = [];
    let jaBuscados = 0;
    for (let i = 0; i < janelas.length; i++) {
        if (i > 0) await sleep(300);
        const itens = await paginateAll(
            page => fetchFn(janelas[i], page),
            (processados, total) => onProgress?.(jaBuscados + processados, jaBuscados + total),
        );
        jaBuscados += itens.length;
        for (const item of itens) {
            if (item?.id) porId.set(item.id, item);
            else semId.push(item);
        }
    }
    return [...porId.values(), ...semId];
}

// Converte data da API ("2026-01-01" ou ISO completo) para MEIO-DIA UTC.
// Evita o bug de fuso: meia-noite UTC vira dia anterior no Brasil (UTC-3),
// jogando despesas do dia 1º para o mês/ano errado nos controllers que usam getMonth() local.
function parseApiDate(s?: string | null): Date {
    if (!s) return new Date();
    const datePart = s.split('T')[0]; // pega só YYYY-MM-DD
    const [y, m, d] = datePart.split('-').map(Number);
    if (!y || !m || !d) return new Date(s);
    return new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
}

// DIAGNÓSTICO TEMPORÁRIO (2026-07-15): dataPagamento hoje é vencimento/competência,
// não a data real de pagamento — suspeita de causar a diferença de ~R$31k que o
// usuário encontrou comparando um período igual no Conta Azul vs no sistema. Antes
// de mudar o campo de data usado (de novo: não chutar sem validar, ver memória
// "feedback_validar_antes_filtrar"), logamos o que a API realmente devolve pra
// título quitado. Remover depois de confirmado.
function logDiagnosticoDatas(quitados: any[], inicio: string, fim: string): void {
    const camposDataVistos = new Set<string>();
    let semCampoPagamento = 0;
    const candidatos = ['data_pagamento', 'data_baixa', 'data_liquidacao', 'data_quitacao', 'data_pagto'];

    quitados.forEach((item: any) => {
        const achou = candidatos.filter(k => item[k] !== undefined);
        if (achou.length === 0) semCampoPagamento++;
        achou.forEach(k => camposDataVistos.add(k));
    });

    console.log(`[Sync][DIAG-DATA] Período pedido (por data de pagamento): ${inicio} → ${fim}`);
    console.log('[Sync][DIAG-DATA] Campos de data-de-pagamento encontrados nos títulos quitados:', [...camposDataVistos]);
    console.log(`[Sync][DIAG-DATA] Títulos quitados sem nenhum desses campos: ${semCampoPagamento}/${quitados.length}`);
    if (quitados[0]) console.log('[Sync][DIAG-DATA] exemplo de título quitado (bruto):', JSON.stringify(quitados[0]));
}

// DIAGNÓSTICO TEMPORÁRIO (2026-07-15, 2ª rodada): mesmo com data de pagamento
// corrigida, o total da Diretoria continua batendo diferente do Conta Azul
// (sistema R$13.327,31 a menos, 01/01-30/06/2026). Duas hipóteses a testar antes
// de mexer em código de novo: (1) títulos RECEBIDO_PARCIAL têm uma parte já paga
// (`item.pago`) que hoje é 100% descartada por não serem "RECEBIDO"; (2) títulos
// com mais de um centro_de_custo têm o valor inteiro jogado só no primeiro CC do
// array, quando talvez devesse ser rateado. Remover depois de confirmado.
function logDiagnosticoValores(items: any[]): void {
    const parciais = items.filter((i: any) => (i.status_traduzido || '').toUpperCase() === 'RECEBIDO_PARCIAL');
    const somaPagoParciais = parciais.reduce((s: number, i: any) => s + Math.abs(i.pago || 0), 0);

    const multiCC = items.filter((i: any) => (i.centros_de_custo?.length || 0) > 1);

    console.log(`[Sync][DIAG-VALOR] Títulos RECEBIDO_PARCIAL no período: ${parciais.length}, soma do campo "pago": R$ ${somaPagoParciais.toFixed(2)}`);
    if (parciais[0]) console.log('[Sync][DIAG-VALOR] exemplo RECEBIDO_PARCIAL (bruto):', JSON.stringify(parciais[0]));

    console.log(`[Sync][DIAG-VALOR] Títulos com mais de 1 centro_de_custo: ${multiCC.length}/${items.length}`);
    if (multiCC[0]) console.log('[Sync][DIAG-VALOR] exemplo multi-CC (bruto):', JSON.stringify(multiCC[0]));
}

// A API ignora tamanhoPagina e sempre retorna 10 itens por página.
// Usamos itens_totais para controlar a paginação corretamente.
//
// Filtra por DATA DE PAGAMENTO (data_pagamento_de/ate) — é o que corresponde ao
// relatório "Análise de Pagamentos" do Conta Azul que o usuário usa como
// referência (buscar por vencimento inclui títulos cujo vencimento cai no período
// mas que foram pagos fora dele, e exclui o inverso). CONFIRMADO com a API real
// (2026-07-15): 'data_vencimento_de' é parâmetro obrigatório nesse endpoint —
// erro 400 "O parâmetro obrigatório 'data_vencimento_de' não foi informado" ao
// tentar mandar só data_pagamento. Por isso mandamos os dois: um vencimento bem
// largo (só pra satisfazer a obrigatoriedade) + o pagamento de verdade, que é
// quem decide o que entra no resultado.
// Desde 13/11/2026 a API limita cada intervalo a 365 dias (ver DIAS_POR_JANELA),
// então o vencimento largo e o período de pagamento viram janelas de até 1 ano,
// e buscamos cada combinação. Janelas sem título custam só 1 requisição.
const VENCIMENTO_ANCORA_INICIO = '2015-01-01'; // bem anterior a qualquer dado real do sistema
async function syncDespesas(api: ContaAzulAPI, unidade: Unidade, inicio: string, fim: string, replace: boolean): Promise<number> {
    const vencimentoFimLargo = `${Number(fim.slice(0, 4)) + 1}-12-31`;
    const janelasVencimento = janelasDeDatas(VENCIMENTO_ANCORA_INICIO, vencimentoFimLargo);
    const janelas = janelasDeDatas(inicio, fim).flatMap(pagamento =>
        janelasVencimento.map(vencimento => ({ pagamento, vencimento }))
    );
    const items = await paginateJanelas(
        janelas,
        ({ pagamento, vencimento }, page) => api.getContasAPagar({
            dataVencimentoInicio: vencimento[0],
            dataVencimentoFim: vencimento[1],
            dataPagamentoInicio: pagamento[0],
            dataPagamentoFim: pagamento[1],
            pagina: page,
            tamanhoPagina: 10,
        }),
        (processados, total) => { if (progressoAtual) progressoAtual.despesas = { processados, total }; }
    );

    if (items.length === 0) {
        console.log(`[Sync][${unidade}] Nenhuma despesa retornada pela API.`);
        return 0;
    }

    logDiagnosticoValores(items);

    const quitados = items.filter(isDespesaReal);
    logDiagnosticoDatas(quitados, inicio, fim);

    const records: any[] = [];
    let usaramDetalhe = 0;
    let cairamNoFallback = 0;
    let chamadasDetalhe = 0;
    for (const item of quitados) {
        const valorTotal = valorPagoDoItem(item);
        if (valorTotal <= 0) continue;

        const base = {
            unidade,
            tipo: 'DESPESA',
            descricao: item.descricao || 'Sem descrição',
            contaBancaria: item.conta_financeira?.nome || 'N/A',
            dataPagamento: parseApiDate(item.data_pagamento || item.data_vencimento || item.data_competencia),
            fornecedor: item.fornecedor?.nome || 'Diverso',
        };

        // Título com rateio (mais de 1 categoria ou mais de 1 CC): a lista não diz
        // qual categoria vai com qual CC nem quanto — busca o detalhe da parcela,
        // que traz o vínculo real (ver distribuirParcelaPorRateio).
        const temRateio = (item.categorias?.length || 0) > 1 || (item.centros_de_custo?.length || 0) > 1;
        if (temRateio) {
            let linhas: LinhaRateio[] | null = null;
            try {
                if (chamadasDetalhe > 0) await sleep(200); // rate limit
                chamadasDetalhe++;
                const detalhe = await api.getParcela(item.id);
                linhas = distribuirParcelaPorRateio(valorTotal, detalhe?.evento?.rateio);
                if (!linhas) console.warn(`[Sync] Detalhe da parcela ${item.id} sem rateio utilizável — usando divisão antiga.`);
            } catch (err: any) {
                console.warn(`[Sync] Falha ao buscar detalhe da parcela ${item.id} — usando divisão antiga:`, err?.response?.status || err?.message);
            }
            if (linhas) {
                usaramDetalhe++;
                for (const l of linhas) {
                    records.push({ ...base, categoria: l.categoria, centroDeCusto: l.centroDeCusto, valor: l.valor });
                }
                continue;
            }
            cairamNoFallback++;
        }

        const ccs = item.centros_de_custo && item.centros_de_custo.length > 0
            ? item.centros_de_custo
            : [{ nome: SEM_CENTRO_DE_CUSTO }];

        const valorRateado = valorTotal / ccs.length;

        for (const cc of ccs) {
            records.push({
                ...base,
                categoria: item.categorias?.[0]?.nome || 'Diversos',
                centroDeCusto: cc.nome,
                valor: valorRateado,
            });
        }
    }

    console.log(`[Sync][${unidade}] Despesas: ${records.length}/${items.length} títulos quitados (de um total de ${items.length} buscados no período).`);
    console.log(`[Sync] Despesas com rateio: ${usaramDetalhe} distribuídas pelo detalhe da parcela, ${cairamNoFallback} no fallback (divisão igual por CC).`);

    // Limpeza SEMPRE restrita à unidade sincronizada: sync de SP nunca apaga RJ.
    if (replace) {
        await prisma.lancamento.deleteMany({ where: { unidade, tipo: 'DESPESA' } });
    } else {
        // Incremental: remove só o período buscado antes de re-inserir
        await prisma.lancamento.deleteMany({
            where: { unidade, tipo: 'DESPESA', dataPagamento: { gte: new Date(inicio), lte: new Date(fim) } }
        });
    }
    if (records.length > 0) await prisma.lancamento.createMany({ data: records });
    return records.length;
}

async function syncReceitas(api: ContaAzulAPI, unidade: Unidade, inicio: string, fim: string, replace: boolean): Promise<number> {
    const items = await paginateJanelas(
        janelasDeDatas(inicio, fim),
        ([de, ate], page) => api.getContasAReceber({ dataVencimentoInicio: de, dataVencimentoFim: ate, pagina: page, tamanhoPagina: 10 }),
        (processados, total) => { if (progressoAtual) progressoAtual.receitas = { processados, total }; }
    );

    if (items.length === 0) {
        console.log(`[Sync][${unidade}] Nenhuma receita retornada pela API.`);
        return 0;
    }

    const records = items
        .map((item: any) => {
            const dataVenc = parseApiDate(item.data_vencimento);
            const statusApi = (item.status_traduzido || '').toUpperCase();
            const valorTotal = Math.abs(item.total ?? item.valor ?? 0);
            const valorPago = Math.abs(item.pago ?? (statusApi === 'RECEBIDO' ? valorTotal : 0));
            const valorAberto = Math.abs(item.nao_pago ?? Math.max(valorTotal - valorPago, 0));
            return {
                unidade,
                clienteId: item.cliente?.id || item.cliente?.uuid || item.id_cliente || null,
                cliente: item.cliente?.nome || 'Sem cliente',
                grupo: item.centros_de_custo?.[0]?.nome || 'Sem Grupo',
                categoria: item.categorias?.[0]?.nome || 'Outras Receitas',
                dataCompetencia: item.data_competencia ? parseApiDate(item.data_competencia) : null,
                dataVencimento: dataVenc,
                valor: Math.abs(
                    statusApi === 'RECEBIDO'
                        ? (item.total ?? 0)
                        : (item.nao_pago ?? item.total ?? 0)
                ),
                valorTotal,
                valorPago,
                valorAberto,
                status: mapStatus(item.status_traduzido || '', dataVenc),
                descricao: item.descricao || '',
                numeroNotaFiscal: item.numero_nota_fiscal || '',
            };
        })
        .filter((r: any) => r.valorTotal > 0);

    if (replace) {
        await prisma.contaReceber.deleteMany({ where: { unidade } });
    } else {
        await prisma.contaReceber.deleteMany({
            where: { unidade, dataVencimento: { gte: new Date(inicio), lte: new Date(fim) } }
        });
    }
    if (records.length > 0) await prisma.contaReceber.createMany({ data: records });
    return records.length;
}

async function syncSaldosBancarios(api: ContaAzulAPI, unidade: Unidade): Promise<number> {
    const data = await api.getContasFinanceiras();
    const items = data?.itens || [];

    if (items.length === 0) {
        console.log(`[Sync][${unidade}] Nenhuma conta financeira retornada pela API.`);
        return 0;
    }

    const hoje = new Date();
    const inicioMes = new Date(hoje.getFullYear(), hoje.getMonth(), 1);
    await prisma.saldoBancario.deleteMany({ where: { unidade, data: { gte: inicioMes } } });

    const records = items.map((item: any) => ({
        unidade,
        instituicao: item.nome || item.descricao || 'Conta',
        saldo: item.saldo ?? 0,
        data: hoje,
    }));

    await prisma.saldoBancario.createMany({ data: records });
    return records.length;
}

// Trava simples: evita duas sincronizações rodando ao mesmo tempo (deleteMany +
// createMany de duas execuções concorrentes duplicaria/corromperia os dados).
const CHAVE_ULTIMO_SYNC = 'ultimo_sync_ok';

/**
 * Registra o termino de um sync bem-sucedido.
 *
 * Sem isso nao havia como saber que os dados estavam velhos: quando o refresh
 * token expirou, o sync parou de rodar e o dashboard seguiu exibindo numeros de
 * dois meses antes com a mesma cara de dado fresco.
 */
async function registrarSyncOk(unidade: Unidade, modo: string, janela: string): Promise<void> {
    const valor = JSON.stringify({ em: new Date().toISOString(), modo, janela });
    const key = CHAVE_ULTIMO_SYNC + sufixoChave(unidade); // RJ: 'ultimo_sync_ok'; SP: 'ultimo_sync_ok_sp'
    await prisma.appConfig.upsert({
        where:  { key },
        update: { value: valor },
        create: { key, value: valor },
    });
}

export async function getUltimoSyncOk(unidade: Unidade = 'RJ'): Promise<{ em: string; modo: string; janela?: string } | null> {
    const registro = await prisma.appConfig.findUnique({ where: { key: CHAVE_ULTIMO_SYNC + sufixoChave(unidade) } });
    if (registro) {
        try { return JSON.parse(registro.value); } catch { /* valor corrompido: cai no fallback */ }
    }
    // Bases que sincronizaram antes deste registro existir: usa a gravacao mais
    // recente vinda da API como aproximacao, em vez de dizer "nunca sincronizado".
    const ultimo = await prisma.contaReceber.findFirst({
        where:   { importacaoId: null, unidade },
        orderBy: { createdAt: 'desc' },
        select:  { createdAt: true },
    });
    return ultimo ? { em: ultimo.createdAt.toISOString(), modo: 'estimado pelos dados' } : null;
}

// Um sync completo pode levar bem mais que o timeout do navegador/proxy — se o
// usuário achar que "falhou" e tentar de novo, a segunda tentativa cai aqui em
// vez de competir pelas mesmas tabelas.
let syncEmAndamento: string | null = null;

function iniciarSync(modo: string): { success: boolean; message: string } | null {
    if (syncEmAndamento) {
        return { success: false, message: `Já existe uma sincronização (${syncEmAndamento}) em andamento. Aguarde ela terminar antes de iniciar outra — pode levar vários minutos, não é necessário tentar de novo.` };
    }
    syncEmAndamento = modo;
    progressoAtual = {
        modo,
        iniciadoEm: Date.now(),
        despesas: { processados: 0, total: Infinity },
        receitas: { processados: 0, total: Infinity },
    };
    return null;
}

function finalizarSync(): void {
    syncEmAndamento = null;
    progressoAtual = null;
}

/**
 * Roda `fn` sob a mesma trava dos syncs do financeiro. Dois processos
 * renovando o token ao mesmo tempo invalidam um ao outro (o refresh token
 * gira a cada renovacao), entao nenhuma leitura da API roda em paralelo.
 * Devolve null quando ja ha outra sincronizacao em andamento.
 */
export async function comTravaDeSync<T>(modo: string, fn: () => Promise<T>): Promise<T | null> {
    if (iniciarSync(modo)) return null;
    try {
        return await fn();
    } finally {
        finalizarSync();
    }
}

// Roda os 3 syncs com Promise.allSettled (não Promise.all) de propósito: se
// syncDespesas falhar rápido, Promise.all rejeitaria na hora e devolveria o
// controle pro caller — mas syncReceitas/syncSaldosBancarios continuariam
// rodando em segundo plano, órfãos, sem ninguém aguardando. Como a trava
// (syncEmAndamento) é liberada assim que a função retorna, uma nova tentativa
// do usuário destravaria na hora e colidiria com esses syncs órfãos ainda
// fazendo deleteMany/createMany nas mesmas tabelas. allSettled garante que só
// saímos daqui (e só liberamos a trava) depois que os 3 realmente terminaram.
async function executarTresSyncs(api: ContaAzulAPI, unidade: Unidade, inicio: string, fim: string, replace: boolean): Promise<{ despesas: number; receitas: number; saldos: number }> {
    const resultados = await Promise.allSettled([
        syncDespesas(api, unidade, inicio, fim, replace),
        syncReceitas(api, unidade, inicio, fim, replace),
        syncSaldosBancarios(api, unidade),
    ]);

    const falhas = resultados.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (falhas.length > 0) {
        throw new Error(falhas.map(f => f.reason?.message || String(f.reason)).join(' | '));
    }

    const [despesas, receitas, saldos] = resultados.map(r => (r as PromiseFulfilledResult<number>).value);
    return { despesas, receitas, saldos };
}

type ResultadoSync = { success: boolean; message: string; details?: any };

/**
 * Roda o mesmo sync para cada unidade pedida (ou todas as conectadas),
 * em série e sob uma trava só — dois refreshes de token em paralelo
 * invalidariam um ao outro. Falha numa unidade não impede a outra.
 *
 * Compatibilidade: `details` mantém no topo os números da primeira unidade
 * (RJ, quando incluída), que é o que o frontend atual lê; o resultado de cada
 * unidade vem em `details.porUnidade`.
 */
async function rodarPorUnidade(
    modo: string,
    unidade: Unidade | undefined,
    janela: () => { inicio: string; fim: string },
    replace: boolean,
    mensagemOk: string,
): Promise<ResultadoSync> {
    const bloqueado = iniciarSync(modo);
    if (bloqueado) return bloqueado;
    try {
        const alvo = unidade ? [unidade] : await unidadesConectadas();
        if (unidade && !(await unidadeConectada(unidade))) {
            return { success: false, message: `A unidade ${unidade} não está conectada ao Conta Azul.` };
        }
        const { inicio, fim } = janela();
        const porUnidade: Record<string, any> = {};
        const erros: string[] = [];

        for (const u of alvo) {
            progressoAtual = {
                modo,
                unidade: u,
                iniciadoEm: Date.now(),
                despesas: { processados: 0, total: Infinity },
                receitas: { processados: 0, total: Infinity },
            };
            try {
                console.log(`[Sync][${u}] Iniciando sincronização ${modo} (${inicio} → ${fim})...`);
                const api = await getAPI(u);
                await api.tryRefreshToken();
                const { despesas, receitas, saldos } = await executarTresSyncs(api, u, inicio, fim, replace);
                await persistTokens(api);
                const details = { despesas, receitas, saldos, modo: modoDetalhe(modo), janela: `${inicio} → ${fim}`, unidade: u };
                await registrarSyncOk(u, details.modo, details.janela);
                console.log(`[Sync][${u}] ✅ Concluído:`, details);
                porUnidade[u] = details;
            } catch (error: any) {
                console.error(`[Sync][${u}] ❌ Falha:`, error.message);
                porUnidade[u] = { erro: error.message || 'Erro desconhecido' };
                erros.push(`${u}: ${error.message || 'Erro desconhecido'}`);
            }
        }

        const primeira = porUnidade[alvo[0]];
        const details = { ...(primeira && !primeira.erro ? primeira : {}), porUnidade };
        if (erros.length > 0) {
            // Mensagem sem prefixo quando só o RJ rodou: idêntica à de antes.
            const message = alvo.length === 1 ? erros[0].replace(/^[A-Z]{2}: /, '') : erros.join(' | ');
            return { success: false, message, details };
        }
        return { success: true, message: mensagemOk, details };
    } finally {
        finalizarSync();
    }
}

function modoDetalhe(modo: string): string {
    if (modo === 'incremental') return 'incremental';
    if (modo === 'período específico') return 'custom';
    return 'full';
}

// Modo incremental: últimos 60 dias + próximos 90 (rápido, ~200-400 registros)
export async function runIncrementalSync(unidade?: Unidade): Promise<ResultadoSync> {
    return rodarPorUnidade('incremental', unidade, () => {
        const hoje = new Date();
        return {
            inicio: dateStr(new Date(hoje.getTime() - 60 * 24 * 60 * 60 * 1000)),  // 60 dias atrás
            fim:    dateStr(new Date(hoje.getTime() + 90 * 24 * 60 * 60 * 1000)),  // 90 dias à frente
        };
    }, false, 'Sincronização incremental concluída!');
}

// Modo período específico: janela escolhida pelo usuário (ex.: reprocessar um mês
// depois de corrigir um centro de custo no Conta Azul). Mesmo comportamento do
// incremental — deleta e reinsere só a janela pedida — mas com datas livres.
export async function runCustomSync(inicio: string, fim: string, unidade?: Unidade): Promise<ResultadoSync> {
    return rodarPorUnidade('período específico', unidade, () => ({ inicio, fim }), false, 'Sincronização do período concluída!');
}

// Modo full: 2 anos completos (histórico para os relatórios comparativos — pode levar alguns minutos).
// O "replace" apaga só os dados da própria unidade (ver syncDespesas/syncReceitas).
export async function runFullSync(unidade?: Unidade): Promise<ResultadoSync> {
    return rodarPorUnidade('completa (2 anos)', unidade, () => {
        const hoje = new Date();
        return {
            inicio: `${hoje.getFullYear() - 1}-01-01`,   // início do ano anterior
            fim:    `${hoje.getFullYear() + 1}-12-31`,   // fim do próximo ano
        };
    }, true, 'Sincronização completa concluída!');
}

import { PrismaClient } from '@prisma/client';
import { comTravaDeSync, getAPI, persistTokens, unidadeConectada, unidadesConectadas } from './contaAzulSyncService';
import { sufixoChave, Unidade } from '../utils/unidade';
import { ContaAzulAPI } from './contaAzulApi';
import { normalizeServico } from './faturamentoFiscalService';

const prisma = new PrismaClient();

/**
 * Le as NFS-e emitidas pela API do Conta Azul e grava em NotaFiscalServicoApi.
 *
 * O CSV da prefeitura so chega no fechamento do mes, entao o CRM ficava ate um
 * mes sem enxergar nota nova — uma OS sem nota so aparecia como pendencia no
 * mes seguinte, e muitas vezes nem ai. Rodando varias vezes ao dia, a nota
 * emitida hoje ja tira a pendencia amanha. Rodar com frequencia tambem mantem
 * o token vivo: parado por dias, o refresh token expira (aconteceu em out/2026).
 *
 * Limites da API: competencia em janelas de no maximo 15 dias, 100 notas por
 * pagina. Relemos sempre os ultimos DIAS_RELIDOS dias — nota emitida com
 * competencia retroativa (ex.: 14/10 com competencia 30/09) e cancelamentos
 * tardios sao pegos na proxima rodada.
 */

const DIAS_RELIDOS = 75;
const JANELA_DIAS = 15;
// RJ mantem as chaves historicas; SP ganha sufixo (_sp).
const chaveUltimoOk = (u: Unidade) => 'nfse_api_ultimo_ok' + sufixoChave(u);
const chaveUltimoErro = (u: Unidade) => 'nfse_api_ultimo_erro' + sufixoChave(u);
const chaveHistorico = (u: Unidade) => 'nfse_api_historico' + sufixoChave(u);

/** Status de nota que conta como faturada (o mesmo da integracao do CRM). */
export const STATUS_NFSE_EMITIDA = ['EMITIDA', 'CORRIGIDA_SUCESSO'];
// So SP e enriquecida com a venda (bruto + itens): o RJ tem o CSV da prefeitura.
const UNIDADES_ENRIQUECIDAS: readonly Unidade[] = ['SP'];
// Teto de vendas buscadas por rodada do sync de 2h, para a trava dos syncs nao
// ficar presa muito tempo; o que sobrar fica para a rodada seguinte.
const VENDAS_POR_RODADA = 300;

const dia = 24 * 60 * 60 * 1000;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Janelas [de, ate] de ate 15 dias cobrindo o intervalo, inclusive. */
export function janelasDeCompetencia(inicio: Date, fim: Date): [string, string][] {
    const janelas: [string, string][] = [];
    for (let de = new Date(inicio); de <= fim; de = new Date(de.getTime() + JANELA_DIAS * dia)) {
        const ate = new Date(Math.min(de.getTime() + (JANELA_DIAS - 1) * dia, fim.getTime()));
        janelas.push([ymd(de), ymd(ate)]);
    }
    return janelas;
}

// A data de competencia vem como YYYY-MM-DD; meio-dia UTC evita virar o dia
// (e o mes) em qualquer fuso, como no resto das datas fiscais do BI.
const dataDeCompetencia = (v: string) => new Date(`${String(v).slice(0, 10)}T12:00:00Z`);

/**
 * Le as NFS-e da unidade pedida, ou de todas as conectadas (SP sem token e
 * pulada), em serie sob a trava dos syncs. Falha numa unidade nao impede a
 * outra; a primeira falha e relancada no fim (depois de todas rodarem).
 * Devolve null quando ha outra sincronizacao em andamento.
 */
export async function sincronizarNfseApi(unidade?: Unidade): Promise<Partial<Record<Unidade, { notas: number; janela: string }>> | null> {
    return comTravaDeSync('notas fiscais (API)', async () => {
        const alvo = unidade ? ((await unidadeConectada(unidade)) ? [unidade] : []) : await unidadesConectadas();
        const resultado: Partial<Record<Unidade, { notas: number; janela: string }>> = {};
        let primeiraFalha: unknown = null;
        for (const u of alvo) {
            try {
                resultado[u] = await sincronizarNfseApiDaUnidade(u);
            } catch (error) {
                primeiraFalha ??= error;
            }
        }
        if (primeiraFalha) throw primeiraFalha;
        return resultado;
    });
}

async function sincronizarNfseApiDaUnidade(unidade: Unidade): Promise<{ notas: number; janela: string }> {
    const CHAVE_ULTIMO_OK = chaveUltimoOk(unidade);
    const CHAVE_ULTIMO_ERRO = chaveUltimoErro(unidade);
    const api = await getAPI(unidade);
    const tokenAntes = api.getRefreshTokenValue();
    const hoje = new Date();
    const inicio = new Date(hoje.getTime() - DIAS_RELIDOS * dia);
    const janela = `${ymd(inicio)} → ${ymd(hoje)}`;
    try {
        const itens = await lerNotas(api, inicio, hoje);
        await gravarNotas(itens, unidade);

        await prisma.appConfig.upsert({
            where: { key: CHAVE_ULTIMO_OK },
            update: { value: JSON.stringify({ em: new Date().toISOString(), notas: itens.length, janela }) },
            create: { key: CHAVE_ULTIMO_OK, value: JSON.stringify({ em: new Date().toISOString(), notas: itens.length, janela }) },
        });
        await prisma.appConfig.deleteMany({ where: { key: CHAVE_ULTIMO_ERRO } });
        console.log(`[NFS-e API][${unidade}] ✅ ${itens.length} notas (${janela})`);
        if (UNIDADES_ENRIQUECIDAS.includes(unidade)) await enriquecerNotas(api, unidade, VENDAS_POR_RODADA);
        return { notas: itens.length, janela };
    } catch (error: any) {
        const mensagem = error.response?.data?.descricao || error.message || 'Erro desconhecido';
        await prisma.appConfig.upsert({
            where: { key: CHAVE_ULTIMO_ERRO },
            update: { value: JSON.stringify({ em: new Date().toISOString(), mensagem }) },
            create: { key: CHAVE_ULTIMO_ERRO, value: JSON.stringify({ em: new Date().toISOString(), mensagem }) },
        });
        console.error(`[NFS-e API][${unidade}] ❌ Falha:`, mensagem);
        throw error;
    } finally {
        // Grava ja o token renovado, mesmo se a leitura falhar depois: o
        // refresh token antigo deixou de valer no momento da renovacao.
        if (api.getRefreshTokenValue() !== tokenAntes) await persistTokens(api);
    }
}

async function lerNotas(api: ContaAzulAPI, inicio: Date, fim: Date, onJanela?: (feitas: number, total: number) => void): Promise<any[]> {
    const itens: any[] = [];
    const janelas = janelasDeCompetencia(inicio, fim);
    for (const [i, [de, ate]] of janelas.entries()) {
        for (let pagina = 1; ; pagina++) {
            const r = await api.getNotasFiscaisServico({ de, ate, pagina });
            const lote = r?.itens || [];
            itens.push(...lote);
            if (!lote.length || pagina >= (r?.paginacao?.total_paginas ?? 1)) break;
            await sleep(300);
        }
        onJanela?.(i + 1, janelas.length);
    }
    return itens;
}

// O upsert nao toca em valorBruto/enriquecidaEm/itens: o enriquecimento ja
// feito sobrevive as releituras. Se o `id_venda` mudar, a nota volta a ficar
// pendente de enriquecimento.
async function gravarNotas(itens: any[], unidade: Unidade): Promise<void> {
    // Em lotes: a carga do historico passa de mil notas e o SQLite limita os
    // parametros de um `IN`.
    const existentes = new Map<string, string | null>();
    const ids = itens.map((n) => String(n.id));
    for (let i = 0; i < ids.length; i += 500) {
        const lote = await prisma.notaFiscalServicoApi.findMany({
            where: { id: { in: ids.slice(i, i + 500) } },
            select: { id: true, idVenda: true },
        });
        lote.forEach((n) => existentes.set(n.id, n.idVenda));
    }

    await prisma.$transaction(itens.map((n) => {
        const id = String(n.id);
        const idVenda = n.id_venda != null && String(n.id_venda).trim() ? String(n.id_venda) : null;
        const data = {
            unidade,
            numero: String(n.numero_nfse ?? ''),
            status: String(n.status ?? ''),
            valorLiquido: Number(n.valor_total_nfse) || 0,
            dataCompetencia: dataDeCompetencia(n.data_competencia),
            dataEmissao: n.informacao_transmissao?.data_inicio_emissao ? new Date(`${n.informacao_transmissao.data_inicio_emissao}-03:00`) : null,
            clienteNome: String(n.nome_cliente ?? ''),
            clienteDocumento: digits(n.documento_cliente),
            numeroVenda: n.numero_venda != null ? String(n.numero_venda) : null,
            cidadeEmissao: n.cidade_emissao?.nome ?? null,
            ufEmissao: n.cidade_emissao?.estado ?? null,
            idVenda,
        };
        const vendaMudou = existentes.has(id) && existentes.get(id) !== idVenda;
        return prisma.notaFiscalServicoApi.upsert({
            where: { id },
            update: vendaMudou ? { ...data, enriquecidaEm: null } : data,
            create: { id, ...data },
        });
    }));
}

const num = (v: unknown): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
};

/**
 * Itens da venda no formato do ItemNotaFiscalApi. A API devolve `valor` por
 * item sem deixar claro se e unitario ou total da linha: escolhemos a leitura
 * cuja soma fica mais perto do bruto da venda (sem bruto, unitario).
 */
export function itensDaVenda(brutos: any[], valorBruto: number | null) {
    const linhas = brutos.map((i) => {
        const quantidade = num(i.quantidade) ?? 1;
        const valor = num(i.valor) ?? 0;
        const total = num(i.valor_total);
        const descricao = String(i.nome || i.descricao || 'Item sem nome').trim() || 'Item sem nome';
        return { descricao, quantidade, valor, total };
    });
    const somaUnitario = linhas.reduce((s, l) => s + (l.total ?? l.quantidade * l.valor), 0);
    const somaTotal = linhas.reduce((s, l) => s + (l.total ?? l.valor), 0);
    const valorEhTotal = valorBruto !== null && Math.abs(somaTotal - valorBruto) < Math.abs(somaUnitario - valorBruto);
    return linhas.map((l) => {
        const valorTotal = l.total ?? (valorEhTotal ? l.valor : l.quantidade * l.valor);
        return {
            descricao: l.descricao,
            descricaoNormalizada: normalizeServico(l.descricao),
            quantidade: l.quantidade,
            valorUnitario: l.quantidade > 0 ? valorTotal / l.quantidade : null,
            valorTotal,
        };
    });
}

/**
 * Busca venda + itens das notas emitidas ainda nao enriquecidas e grava o
 * bruto e os itens. Uma venda com mais de uma nota tem o bruto e os itens
 * repartidos pelo liquido de cada nota. Venda inexistente (404) marca a nota
 * como enriquecida sem bruto (cai no liquido e conta como "sem bruto").
 * Outro erro interrompe a rodada sem derrubar a leitura das notas.
 */
export async function enriquecerNotas(
    api: ContaAzulAPI,
    unidade: Unidade,
    limiteVendas = Infinity,
    onProgresso?: (feitas: number, total: number) => void,
): Promise<{ vendas: number; notas: number; semVenda: number; erro?: string }> {
    const pendentes = await prisma.notaFiscalServicoApi.findMany({
        where: { unidade, status: { in: STATUS_NFSE_EMITIDA }, idVenda: { not: null }, enriquecidaEm: null },
        select: { idVenda: true },
        orderBy: { dataCompetencia: 'desc' },
    });
    const vendas = [...new Set(pendentes.map((n) => n.idVenda!))].slice(0, limiteVendas === Infinity ? undefined : limiteVendas);
    const resultado = { vendas: 0, notas: 0, semVenda: 0 } as { vendas: number; notas: number; semVenda: number; erro?: string };
    onProgresso?.(0, vendas.length);

    for (const idVenda of vendas) {
        if (resultado.vendas > 0) await sleep(300);
        let venda: any = null;
        let itensBrutos: any[] = [];
        try {
            venda = await api.getVendaById(idVenda);
            await sleep(150);
            const r = await api.getItensVenda(idVenda);
            itensBrutos = Array.isArray(r) ? r : (r?.itens || r?.items || []);
        } catch (error: any) {
            if (error.response?.status !== 404) {
                resultado.erro = error.response?.data?.descricao || error.message || 'Erro desconhecido';
                console.error(`[NFS-e API][${unidade}] Enriquecimento interrompido na venda ${idVenda}:`, resultado.erro);
                break;
            }
            venda = null;
        }

        const notas = await prisma.notaFiscalServicoApi.findMany({
            where: { unidade, idVenda, status: { in: STATUS_NFSE_EMITIDA } },
            select: { id: true, valorLiquido: true },
        });
        const composicao = venda?.composicao_valor ?? venda?.venda?.composicao_valor;
        const brutoVenda = num(composicao?.valor_bruto);
        const itensVenda = venda ? itensDaVenda(itensBrutos, brutoVenda) : [];
        const somaLiquido = notas.reduce((s, n) => s + n.valorLiquido, 0);
        const agora = new Date();

        await prisma.$transaction(notas.flatMap((nota) => {
            const fator = notas.length === 1 ? 1 : somaLiquido > 0 ? nota.valorLiquido / somaLiquido : 1 / notas.length;
            return [
                prisma.itemNotaFiscalApi.deleteMany({ where: { notaId: nota.id } }),
                prisma.itemNotaFiscalApi.createMany({
                    data: itensVenda.map((i) => ({
                        ...i,
                        notaId: nota.id,
                        quantidade: i.quantidade * fator,
                        valorTotal: i.valorTotal * fator,
                    })),
                }),
                prisma.notaFiscalServicoApi.update({
                    where: { id: nota.id },
                    data: { valorBruto: brutoVenda !== null ? brutoVenda * fator : null, enriquecidaEm: agora },
                }),
            ];
        }));
        resultado.vendas++;
        resultado.notas += notas.length;
        if (!venda) resultado.semVenda++;
        onProgresso?.(resultado.vendas, vendas.length);
    }

    console.log(`[NFS-e API][${unidade}] Enriquecimento: ${resultado.vendas}/${vendas.length} vendas, ${resultado.notas} notas, ${resultado.semVenda} sem venda${resultado.erro ? ` (interrompido: ${resultado.erro})` : ''}`);
    return resultado;
}

export interface HistoricoNfseStatus {
    emAndamento: boolean;
    unidade?: Unidade;
    desde?: string;
    etapa?: 'notas' | 'enriquecimento';
    feitas?: number;
    total?: number;
    iniciadoEm?: string;
    finalizadoEm?: string;
    resultado?: { notas: number; vendas: number; notasEnriquecidas: number; semVenda: number; erroEnriquecimento?: string };
    erro?: string;
}
let historicoStatus: HistoricoNfseStatus = { emAndamento: false };
export const getHistoricoNfseStatus = () => historicoStatus;

/**
 * Carga unica do historico de NFS-e da unidade desde `desde` (o sync de 2h so
 * relê 75 dias) + enriquecimento de todas as notas, para a comparacao ano a
 * ano. Roda em segundo plano sob a trava dos syncs; devolve false se ja ha
 * outra sincronizacao (ou outra carga) em andamento.
 */
export function iniciarHistoricoNfseApi(unidade: Unidade, desde: string): { iniciado: boolean; message: string } {
    if (historicoStatus.emAndamento) return { iniciado: false, message: 'A carga do histórico de NFS-e já está em andamento.' };
    historicoStatus = { emAndamento: true, unidade, desde, etapa: 'notas', feitas: 0, total: 0, iniciadoEm: new Date().toISOString() };

    void comTravaDeSync(`histórico de notas fiscais (${unidade})`, async () => {
        const api = await getAPI(unidade);
        const tokenAntes = api.getRefreshTokenValue();
        try {
            const notas = await lerNotas(api, dataDeCompetencia(desde), new Date(), (feitas, total) => {
                historicoStatus = { ...historicoStatus, feitas, total };
            });
            await gravarNotas(notas, unidade);
            historicoStatus = { ...historicoStatus, etapa: 'enriquecimento', feitas: 0, total: 0 };
            const enr = UNIDADES_ENRIQUECIDAS.includes(unidade)
                ? await enriquecerNotas(api, unidade, Infinity, (feitas, total) => { historicoStatus = { ...historicoStatus, feitas, total }; })
                : { vendas: 0, notas: 0, semVenda: 0 };
            await prisma.appConfig.upsert({
                where: { key: chaveHistorico(unidade) },
                update: { value: JSON.stringify({ desde, em: new Date().toISOString(), notas: notas.length }) },
                create: { key: chaveHistorico(unidade), value: JSON.stringify({ desde, em: new Date().toISOString(), notas: notas.length }) },
            });
            return { notas: notas.length, vendas: enr.vendas, notasEnriquecidas: enr.notas, semVenda: enr.semVenda, erroEnriquecimento: enr.erro };
        } finally {
            if (api.getRefreshTokenValue() !== tokenAntes) await persistTokens(api);
        }
    }).then((resultado) => {
        historicoStatus = resultado === null
            ? { ...historicoStatus, emAndamento: false, finalizadoEm: new Date().toISOString(), erro: 'Outra sincronização estava em andamento; tente de novo quando ela terminar.' }
            : { ...historicoStatus, emAndamento: false, finalizadoEm: new Date().toISOString(), resultado };
        console.log(`[NFS-e API][${unidade}] Histórico desde ${desde}:`, JSON.stringify(historicoStatus.resultado ?? historicoStatus.erro));
    }).catch((error: any) => {
        const erro = error.response?.data?.descricao || error.message || 'Erro desconhecido';
        historicoStatus = { ...historicoStatus, emAndamento: false, finalizadoEm: new Date().toISOString(), erro };
        console.error(`[NFS-e API][${unidade}] ❌ Histórico falhou:`, erro);
    });
    return { iniciado: true, message: `Carga do histórico de NFS-e de ${unidade} desde ${desde} iniciada.` };
}

/**
 * Meses cobertos pelas NFS-e da API da unidade: de `desde` (carga do
 * historico ou, sem ela, o inicio da janela do ultimo sync OK) ate o dia do
 * ultimo sync OK. Mes parcial no inicio nao conta.
 */
export async function coberturaNfseApi(unidade: Unidade): Promise<{ desde: string | null; ate: string | null }> {
    const [hist, ok] = await Promise.all([
        prisma.appConfig.findUnique({ where: { key: chaveHistorico(unidade) } }),
        prisma.appConfig.findUnique({ where: { key: chaveUltimoOk(unidade) } }),
    ]);
    const ler = (v?: string) => { try { return v ? JSON.parse(v) : null; } catch { return null; } };
    const h = ler(hist?.value);
    const o = ler(ok?.value);
    const inicioJanela = typeof o?.janela === 'string' ? o.janela.slice(0, 10) : null;
    const desde = [h?.desde, inicioJanela].filter((d): d is string => typeof d === 'string').sort()[0] ?? null;
    const ate = [h?.em, o?.em].filter((d): d is string => typeof d === 'string').sort().reverse()[0]?.slice(0, 10) ?? null;
    return { desde, ate };
}

export async function estadoNfseApi(unidade: Unidade = 'RJ') {
    const [ok, erro] = await Promise.all([
        prisma.appConfig.findUnique({ where: { key: chaveUltimoOk(unidade) } }),
        prisma.appConfig.findUnique({ where: { key: chaveUltimoErro(unidade) } }),
    ]);
    const ler = (v?: string) => { try { return v ? JSON.parse(v) : null; } catch { return null; } };
    return { ultimoOk: ler(ok?.value), ultimoErro: ler(erro?.value) };
}

/** Agenda a leitura a cada `horas`, comecando alguns minutos depois do boot. */
export function agendarSincronizacaoNfseApi(horas: number) {
    const rodar = () => sincronizarNfseApi()
        .then((r) => { if (r === null) console.log('[NFS-e API] Outra sincronização em andamento; fica para a próxima rodada.'); })
        .catch(() => { /* ja registrado em nfse_api_ultimo_erro(_sp) */ });
    setTimeout(rodar, 2 * 60 * 1000);
    setInterval(rodar, horas * 60 * 60 * 1000);
}

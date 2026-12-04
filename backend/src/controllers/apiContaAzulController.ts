import { Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import { STATUS_PENDENTES } from '../utils/statusReceita';
import { getAPI, unidadeConectada, unidadesConectadas } from '../services/contaAzulSyncService';
import { FiltroUnidade, filtroUnidadeDaQuery, Unidade, whereUnidade } from '../utils/unidade';

const prisma = new PrismaClient();

// Página máxima de "vendas" buscada ao vivo por request — a tela é on-demand
// (sem sync/cache), então limitamos a paginação pra não segurar a resposta HTTP
// por muito tempo num período com muitos registros.
const MAX_PAGINAS_VENDAS = 10;

/**
 * Indicadores que dá pra montar diretamente com a API v2 do Conta Azul, sem
 * precisar da quebra por conta bancária/rateio (que só existe por parcela
 * individual — ver memória "regra_despesas_reais"). Cada seção é buscada com
 * try/catch isolado: se um endpoint falhar ou tiver campo inesperado, as
 * demais seções continuam aparecendo em vez de derrubar a página inteira.
 */
export const getIndicadoresApi = async (req: Request, res: Response): Promise<void> => {
    const hoje = new Date();
    const de = (req.query.de as string) || `${hoje.getFullYear()}-${String(hoje.getMonth() + 1).padStart(2, '0')}-01`;
    const ate = (req.query.ate as string) || hoje.toISOString().split('T')[0];

    // RJ (padrao) | SP | TODAS. As secoes ao vivo consultam cada conta do Conta
    // Azul no escopo (so as conectadas) e somam; as do banco filtram por unidade.
    const filtro = filtroUnidadeDaQuery(req);
    const unidadesApi: Unidade[] = filtro === 'TODAS'
        ? await unidadesConectadas()
        : (await unidadeConectada(filtro)) ? [filtro] : [];

    const [vendas, notasFiscais, cadastros, despesasTendencia, inadimplencia] = await Promise.all([
        porUnidades(unidadesApi, u => buscarVendas(de, ate, u), somarVendas),
        porUnidades(unidadesApi, buscarNotasFiscais, somarNotasFiscais),
        porUnidades(unidadesApi, buscarCadastros, somarCadastros),
        buscarDespesasTendencia(de, ate, filtro),
        buscarInadimplencia(filtro),
    ]);

    res.json({
        success: true,
        unidade: filtro,
        periodo: { de, ate },
        vendas,
        notasFiscais,
        cadastros,
        despesasTendencia,
        inadimplencia,
    });
};

// Roda a secao ao vivo em cada unidade (em serie: cada conta tem o proprio
// token) e junta os resultados; uma so unidade devolve o resultado como era.
async function porUnidades<T extends { disponivel: boolean }>(
    unidades: Unidade[],
    buscar: (u: Unidade) => Promise<T>,
    somar: (partes: T[]) => T,
): Promise<T | { disponivel: false; erro: string }> {
    if (unidades.length === 0) return { disponivel: false, erro: 'Unidade não conectada ao Conta Azul' };
    const partes: T[] = [];
    for (const u of unidades) partes.push(await buscar(u));
    if (partes.length === 1) return partes[0];
    const falha = partes.find(p => !p.disponivel);
    return falha ?? somar(partes);
}

const r2 = (v: number) => Math.round(v * 100) / 100;

function somarVendas(partes: any[]) {
    const total = partes.reduce((a, p) => a + p.total, 0);
    const quantidade = partes.reduce((a, p) => a + p.quantidade, 0);
    return {
        disponivel: true,
        total: r2(total),
        quantidade,
        ticketMedio: quantidade > 0 ? r2(total / quantidade) : 0,
        truncado: partes.some(p => p.truncado),
    };
}

function somarNotasFiscais(partes: any[]) {
    return { ...partes[0], total: partes.reduce((a, p) => a + p.total, 0) };
}

function somarCadastros(partes: any[]) {
    return {
        disponivel: true,
        categorias: partes.reduce((a, p) => a + p.categorias, 0),
        centrosDeCusto: partes.reduce((a, p) => a + p.centrosDeCusto, 0),
        pessoas: partes.reduce((a, p) => a + p.pessoas, 0),
        contasFinanceiras: partes.flatMap(p => p.contasFinanceiras),
        saldoTotalContas: r2(partes.reduce((a, p) => a + p.saldoTotalContas, 0)),
    };
}

async function buscarVendas(de: string, ate: string, unidade: Unidade) {
    try {
        const api = await getAPI(unidade);
        let total = 0;
        let quantidade = 0;
        let pagina = 1;
        let totalPaginas = 1;
        do {
            const data = await api.getVendas({ dataInicio: de, dataFim: ate, pagina, tamanhoPagina: 200 });
            const itens = data?.itens || [];
            itens.forEach((v: any) => {
                total += Math.abs(v.valor_total ?? v.total ?? v.valor ?? 0);
            });
            quantidade += itens.length;
            const totalRegistros = data?.itens_totais ?? itens.length;
            totalPaginas = Math.min(Math.ceil(totalRegistros / 200) || 1, MAX_PAGINAS_VENDAS);
            pagina++;
        } while (pagina <= totalPaginas);

        return {
            disponivel: true,
            total: Math.round(total * 100) / 100,
            quantidade,
            ticketMedio: quantidade > 0 ? Math.round((total / quantidade) * 100) / 100 : 0,
            truncado: totalPaginas >= MAX_PAGINAS_VENDAS,
        };
    } catch (error: any) {
        console.error('[ApiIndicadores] Erro ao buscar vendas:', error.message);
        return { disponivel: false, erro: 'Não foi possível buscar vendas na API' };
    }
}

async function buscarNotasFiscais(unidade: Unidade) {
    try {
        const api = await getAPI(unidade);
        const data = await api.getNotasFiscais({ pagina: 1, tamanhoPagina: 1 });
        return {
            disponivel: true,
            total: data?.itens_totais ?? 0,
            obs: 'A API não filtra notas fiscais por período nesta versão — total geral do cadastro.',
        };
    } catch (error: any) {
        console.error('[ApiIndicadores] Erro ao buscar notas fiscais:', error.message);
        return { disponivel: false, erro: 'Não foi possível buscar notas fiscais na API' };
    }
}

async function buscarCadastros(unidade: Unidade) {
    try {
        const api = await getAPI(unidade);
        const [categorias, centros, contas, pessoas] = await Promise.all([
            api.getCategorias(1, 1),
            api.getCentrosDeCusto(1, 1),
            api.getContasFinanceiras(),
            api.getPessoas({ pagina: 1, tamanhoPagina: 10 }),
        ]);

        const listaContas = Array.isArray(contas) ? contas : (contas?.itens || []);
        const saldoTotal = listaContas.reduce((acc: number, c: any) => acc + (c.saldo ?? 0), 0);

        return {
            disponivel: true,
            categorias: categorias?.itens_totais ?? 0,
            centrosDeCusto: centros?.itens_totais ?? 0,
            pessoas: pessoas?.totalItems ?? pessoas?.itens_totais ?? 0,
            contasFinanceiras: listaContas.map((c: any) => ({ nome: c.nome || c.descricao || 'Conta', saldo: c.saldo ?? null, unidade })),
            saldoTotalContas: Math.round(saldoTotal * 100) / 100,
        };
    } catch (error: any) {
        console.error('[ApiIndicadores] Erro ao buscar cadastros:', error.message);
        return { disponivel: false, erro: 'Não foi possível buscar cadastros na API' };
    }
}

// Despesas por categoria/CC — tendência, já sincronizada no banco (Lancamento).
// Não tem quebra confiável por conta bancária (ver memória "regra_despesas_reais").
async function buscarDespesasTendencia(de: string, ate: string, filtro: FiltroUnidade) {
    try {
        const dataInicio = new Date(`${de}T00:00:00`);
        const dataFim = new Date(`${ate}T23:59:59`);

        const despesas = await prisma.lancamento.findMany({
            where: { ...whereUnidade(filtro), tipo: 'DESPESA', dataPagamento: { gte: dataInicio, lte: dataFim } },
            select: { categoria: true, centroDeCusto: true, valor: true },
        });

        const porCategoria: Record<string, number> = {};
        const porCC: Record<string, number> = {};
        despesas.forEach(d => {
            const cat = d.categoria || 'Sem Categoria';
            const cc = d.centroDeCusto || 'Geral';
            porCategoria[cat] = (porCategoria[cat] || 0) + d.valor;
            porCC[cc] = (porCC[cc] || 0) + d.valor;
        });

        const toSortedArray = (obj: Record<string, number>, key: string) =>
            Object.entries(obj)
                .map(([nome, total]) => ({ [key]: nome, total: Math.round(total * 100) / 100 }))
                .sort((a, b) => b.total - a.total);

        return {
            disponivel: true,
            total: Math.round(despesas.reduce((a, d) => a + d.valor, 0) * 100) / 100,
            porCategoria: toSortedArray(porCategoria, 'categoria'),
            porCentroDeCusto: toSortedArray(porCC, 'centroDeCusto'),
        };
    } catch (error: any) {
        console.error('[ApiIndicadores] Erro ao agregar despesas:', error.message);
        return { disponivel: false, erro: 'Não foi possível agregar despesas do banco' };
    }
}

async function buscarInadimplencia(filtro: FiltroUnidade) {
    try {
        const hoje = new Date();
        const [emAberto, vencido] = await Promise.all([
            prisma.contaReceber.aggregate({
                where: { ...whereUnidade(filtro), status: { in: STATUS_PENDENTES } },
                _sum: { valor: true },
                _count: true,
            }),
            prisma.contaReceber.aggregate({
                where: { ...whereUnidade(filtro), status: 'Vencido', dataVencimento: { lt: hoje } },
                _sum: { valor: true },
                _count: true,
            }),
        ]);

        return {
            disponivel: true,
            totalEmAberto: Math.round((emAberto._sum.valor || 0) * 100) / 100,
            qtdEmAberto: emAberto._count,
            totalVencido: Math.round((vencido._sum.valor || 0) * 100) / 100,
            qtdVencido: vencido._count,
        };
    } catch (error: any) {
        console.error('[ApiIndicadores] Erro ao agregar inadimplência:', error.message);
        return { disponivel: false, erro: 'Não foi possível agregar inadimplência do banco' };
    }
}

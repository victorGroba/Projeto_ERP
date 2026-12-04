import { Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import { STATUS_RECEITA } from '../utils/statusReceita';
import { sincronizarClientes } from '../services/clientesService';
import { unidadeConectada, unidadesConectadas } from '../services/contaAzulSyncService';
import { FiltroUnidade, filtroUnidadeDaQuery, Unidade, unidadeOpcionalDaQuery, UNIDADES } from '../utils/unidade';

const prisma = new PrismaClient();

const normalize = (value: string | null | undefined) =>
    (value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();

const digits = (value: string | null | undefined) => (value || '').replace(/\D/g, '');

// Sucessoes/alteracoes cadastrais em que o CNPJ antigo precisa permanecer nas
// notas fiscais, mas os valores devem acompanhar o grupo economico atual.
const ALIASES_CLIENTES = [
    {
        documentosOrigem: new Set(['29435005005279']),
        nomesOrigem: [/(^|\s)esho(\s|$)/],
        codigoDestino: 'AMICO SAUDE',
    },
];

function codigoDestinoAlias(documento: string | null | undefined, nome: string | null | undefined): string | null {
    const documentoNormalizado = digits(documento);
    const nomeNormalizado = normalize(nome);
    const alias = ALIASES_CLIENTES.find(regra =>
        regra.documentosOrigem.has(documentoNormalizado)
        || regra.nomesOrigem.some(padrao => padrao.test(nomeNormalizado)));
    return alias?.codigoDestino || null;
}

// Indice do cadastro Conta Azul usado tanto na visao de clientes quanto na
// composicao de servicos, para resolver qual cadastro (e portanto qual
// `codigo`/grupo) corresponde a uma nota fiscal pelo documento ou nome do tomador.
// Padrao RJ: a integracao do CRM e as NFS-e do CSV da prefeitura sao so do RJ.
// Com TODAS o indice mistura as unidades — use um indice por unidade quando o
// casamento por nome/documento precisa respeitar a unidade do registro.
export async function construirIndiceClientes(unidade: FiltroUnidade = 'RJ') {
    const clientes = await prisma.clienteContaAzul.findMany({
        where: unidade === 'TODAS' ? {} : { unidade },
        orderBy: [{ codigo: 'asc' }, { nome: 'asc' }],
    });
    const porDocumento = new Map<string, typeof clientes[number]>();
    const porNome = new Map<string, typeof clientes[number]>();
    const porCodigo = new Map<string, typeof clientes[number]>();
    clientes.forEach(c => {
        const documento = digits(c.documento);
        if (documento) porDocumento.set(documento, c);
        [c.nome, c.nomeEmpresa].filter(Boolean).forEach(nome => porNome.set(normalize(nome), c));
        if (c.codigo) porCodigo.set(normalize(c.codigo), c);
    });

    const cadastroPorAlias = (documento: string | null | undefined, nome: string | null | undefined) => {
        const codigoDestino = codigoDestinoAlias(documento, nome);
        return codigoDestino ? porCodigo.get(normalize(codigoDestino)) : undefined;
    };

    const cadastroNotaFiscal = (documento: string, nome: string) =>
        cadastroPorAlias(documento, nome)
        || porDocumento.get(documento)
        || porNome.get(normalize(nome));

    return { clientes, porId: new Map(clientes.map(c => [c.id, c])), porNome, cadastroPorAlias, cadastroNotaFiscal };
}

const monthKey = (date: Date) => `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
function monthKeysBetween(startBR: Date, endBR: Date): string[] {
    // Os limites vem de parseDate (horario de Brasilia); 30/06 23:59 -03 ja e julho em UTC.
    const start = new Date(startBR.getTime() - 3 * 60 * 60 * 1000);
    const end = new Date(endBR.getTime() - 3 * 60 * 60 * 1000);
    const keys: string[] = [];
    const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1, 12));
    const limit = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1, 12));
    while (cursor <= limit) {
        keys.push(monthKey(cursor));
        cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    }
    return keys;
}

function parseDate(value: unknown, endOfDay = false): Date | null {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    return new Date(`${value}T${endOfDay ? '23:59:59.999' : '00:00:00'}-03:00`);
}

// Mesmo dia, um ano antes; 29/02 vira 28/02 para nao saltar para marco.
function shiftYearISO(value: string): string {
    const [ano, mes, dia] = value.split('-').map(Number);
    const ultimoDia = new Date(Date.UTC(ano - 1, mes, 0)).getUTCDate();
    return `${ano - 1}-${String(mes).padStart(2, '0')}-${String(Math.min(dia, ultimoDia)).padStart(2, '0')}`;
}

// Competencias sao gravadas a meia-noite de Brasilia; o mes e lido nesse fuso.
const monthKeyBR = (date: Date) => monthKey(new Date(date.getTime() - 3 * 60 * 60 * 1000));

interface ClientesSyncStatus {
    emAndamento: boolean;
    iniciadoEm?: string;
    finalizadoEm?: string;
    processados: number;
    total: number;
    message?: string;
    error?: string;
}

let clientesSyncStatus: ClientesSyncStatus = { emAndamento: false, processados: 0, total: 0 };

export function getClientesSyncStatus(_req: Request, res: Response): void {
    res.json(clientesSyncStatus);
}

// `unidade` (RJ | SP) sincroniza so aquela conta; sem o parametro, todas as
// conectadas, em serie (SP sem token e pulada).
export async function syncClientes(req: Request, res: Response): Promise<void> {
    const unidadePedida = unidadeOpcionalDaQuery(req);
    if (unidadePedida && !(await unidadeConectada(unidadePedida))) {
        res.status(400).json({ success: false, message: `A unidade ${unidadePedida} não está conectada ao Conta Azul.` });
        return;
    }
    if (clientesSyncStatus.emAndamento) {
        res.status(202).json({ success: true, message: 'A sincronização de clientes já está em andamento.', ...clientesSyncStatus });
        return;
    }

    clientesSyncStatus = {
        emAndamento: true,
        iniciadoEm: new Date().toISOString(),
        processados: 0,
        total: 0,
    };

    // Responde imediatamente para não estourar o timeout do proxy enquanto os
    // detalhes de cada cliente são consultados em segundo plano.
    res.status(202).json({ success: true, message: 'Sincronização de clientes iniciada.', ...clientesSyncStatus });

    const sincronizarUnidades = async () => {
        const alvo: Unidade[] = unidadePedida ? [unidadePedida] : await unidadesConectadas();
        const total = { quantidade: 0, comCodigo: 0 };
        for (const unidade of alvo) {
            const r = await sincronizarClientes((processados, totalUnidade) => {
                clientesSyncStatus = { ...clientesSyncStatus, processados, total: totalUnidade };
            }, unidade);
            total.quantidade += r.quantidade;
            total.comCodigo += r.comCodigo;
        }
        return total;
    };

    void sincronizarUnidades().then(result => {
        const message = `${result.quantidade} cadastros sincronizados; ${result.comCodigo} com código.`;
        clientesSyncStatus = {
            ...clientesSyncStatus,
            emAndamento: false,
            finalizadoEm: new Date().toISOString(),
            processados: result.quantidade,
            total: result.quantidade,
            message,
        };
        console.log(`[Clientes] ✅ ${message}`);
    }).catch((error: any) => {
        const message = error.response?.data?.message || error.message || 'Falha ao sincronizar clientes.';
        console.error('[Clientes] Falha ao sincronizar:', message);
        clientesSyncStatus = {
            ...clientesSyncStatus,
            emAndamento: false,
            finalizadoEm: new Date().toISOString(),
            error: message,
        };
    });
}

export async function getVisaoClientes(req: Request, res: Response): Promise<void> {
    const de = parseDate(req.query.de);
    const ate = parseDate(req.query.ate, true);
    if (!de || !ate || de > ate) {
        res.status(400).json({ message: 'Informe um período válido em de e ate (YYYY-MM-DD).' });
        return;
    }

    // Periodo de comparacao: por padrao, o mesmo intervalo um ano antes.
    const de2Str = typeof req.query.de2 === 'string' && req.query.de2 ? req.query.de2 : shiftYearISO(String(req.query.de));
    const ate2Str = typeof req.query.ate2 === 'string' && req.query.ate2 ? req.query.ate2 : shiftYearISO(String(req.query.ate));
    const de2 = parseDate(de2Str);
    const ate2 = parseDate(ate2Str, true);
    if (!de2 || !ate2 || de2 > ate2) {
        res.status(400).json({ message: 'Informe um período de comparação válido em de2 e ate2 (YYYY-MM-DD).' });
        return;
    }

    // RJ (padrao) | SP | TODAS. O CSV da prefeitura (faturamento bruto) so existe
    // para o RJ: com SP o faturamento fica vazio e sinalizado — nunca se completa
    // com o valor da API, que e liquido (regra bruto x liquido).
    const filtro = filtroUnidadeDaQuery(req);
    const unidadesNoEscopo: Unidade[] = filtro === 'TODAS' ? [...UNIDADES] : [filtro];
    const fiscalDisponivel = unidadesNoEscopo.includes('RJ');

    try {
        const selectNota = {
            numero: true,
            clienteDocumento: true,
            clienteNome: true,
            valorBruto: true,
            valorCSLL: true,
            valorIR: true,
            dataCompetencia: true,
        } as const;
        const semNotas = Promise.resolve([] as Awaited<ReturnType<typeof prisma.notaFiscalServico.findMany<{ select: typeof selectNota }>>>);
        const [indices, titulos, notasFiscais, notasAnteriores, importacoesFiscais] = await Promise.all([
            Promise.all(unidadesNoEscopo.map(async u => [u, await construirIndiceClientes(u)] as const)).then(l => new Map(l)),
            prisma.contaReceber.findMany({
                where: {
                    ...(filtro === 'TODAS' ? {} : { unidade: filtro }),
                    OR: [
                        // Faturamento bruto pertence ao periodo de emissao/competencia,
                        // independentemente de quando venceu ou foi recebido.
                        { dataCompetencia: { gte: de, lte: ate } },
                        // Compatibilidade temporaria com cargas antigas/CSV que nao
                        // possuam competencia; desaparece apos nova sincronizacao.
                        { dataCompetencia: null, dataVencimento: { gte: de, lte: ate } },
                    ],
                },
                select: {
                    unidade: true,
                    clienteId: true,
                    cliente: true,
                    valor: true,
                    valorTotal: true,
                    valorPago: true,
                    valorAberto: true,
                    status: true,
                },
            }),
            fiscalDisponivel ? prisma.notaFiscalServico.findMany({ where: { dataCompetencia: { gte: de, lte: ate } }, select: selectNota }) : semNotas,
            fiscalDisponivel ? prisma.notaFiscalServico.findMany({ where: { dataCompetencia: { gte: de2, lte: ate2 } }, select: selectNota }) : semNotas,
            fiscalDisponivel ? prisma.importacaoFiscal.findMany({ orderBy: { competencia: 'desc' } }) : Promise.resolve([]),
        ]);
        const clientes = [...indices.values()].flatMap(i => i.clientes);
        // As NFS-e do CSV sao do RJ: casam sempre com o cadastro do RJ.
        const cadastroNotaFiscal = (documento: string, nome: string) =>
            indices.get('RJ')?.cadastroNotaFiscal(documento, nome);

        type LinhaCliente = {
            unidade: Unidade; id: string; codigo: string | null; nome: string; nomeEmpresa: string | null;
            documento: string | null; email: string | null; cidade: string | null; uf: string | null;
            ativo: boolean; faturamento: number; recebido: number; aberto: number; titulos: number;
            impostos: number; faturamentoAnterior: number; titulosAnterior: number; impostosAnterior: number;
        };
        const linhas = new Map<string, LinhaCliente>();
        clientes.forEach(c => linhas.set(c.id, {
            unidade: c.unidade as Unidade, id: c.id, codigo: c.codigo, nome: c.nome, nomeEmpresa: c.nomeEmpresa,
            documento: c.documento, email: c.email, cidade: c.cidade, uf: c.uf, ativo: c.ativo,
            faturamento: 0, recebido: 0, aberto: 0, titulos: 0, impostos: 0,
            faturamentoAnterior: 0, titulosAnterior: 0, impostosAnterior: 0,
        }));

        const mesesImportados = new Set(importacoesFiscais.map(item => monthKey(item.competencia)));

        titulos.forEach(titulo => {
            // Cada titulo casa com o cadastro da propria unidade.
            const unidadeTitulo = titulo.unidade as Unidade;
            const { porId, porNome, cadastroPorAlias } = indices.get(unidadeTitulo)!;
            const cadastroOriginal = (titulo.clienteId && porId.get(titulo.clienteId)) || porNome.get(normalize(titulo.cliente));
            const cadastro = cadastroPorAlias(cadastroOriginal?.documento, cadastroOriginal?.nome || titulo.cliente)
                || cadastroOriginal;
            const key = cadastro?.id || `nao-vinculado:${unidadeTitulo}:${normalize(titulo.cliente)}`;
            if (!linhas.has(key)) linhas.set(key, {
                unidade: unidadeTitulo, id: key, codigo: null, nome: titulo.cliente, nomeEmpresa: null,
                documento: null, email: null, cidade: null, uf: null, ativo: true,
                faturamento: 0, recebido: 0, aberto: 0, titulos: 0, impostos: 0,
                faturamentoAnterior: 0, titulosAnterior: 0, impostosAnterior: 0,
            });
            const linha = linhas.get(key)!;
            const recebido = titulo.valorPago ?? (titulo.status === STATUS_RECEITA.PAGO ? titulo.valor : 0);
            const aberto = titulo.valorAberto ?? (titulo.status === STATUS_RECEITA.PAGO ? 0 : titulo.valor);
            linha.recebido += recebido;
            linha.aberto += aberto;

        });

        const linhaDaNota = (nota: typeof notasFiscais[number]) => {
            const cadastro = cadastroNotaFiscal(nota.clienteDocumento, nota.clienteNome);
            const key = cadastro?.id || `nao-vinculado-fiscal:${nota.clienteDocumento || normalize(nota.clienteNome)}`;
            if (!linhas.has(key)) linhas.set(key, {
                unidade: 'RJ', id: key, codigo: null, nome: nota.clienteNome, nomeEmpresa: null,
                documento: nota.clienteDocumento || null, email: null, cidade: null, uf: null, ativo: true,
                faturamento: 0, recebido: 0, aberto: 0, titulos: 0, impostos: 0,
                faturamentoAnterior: 0, titulosAnterior: 0, impostosAnterior: 0,
            });
            return linhas.get(key)!;
        };

        notasFiscais.forEach(nota => {
            const linha = linhaDaNota(nota);
            linha.faturamento += nota.valorBruto;
            linha.impostos += nota.valorCSLL + nota.valorIR;
            linha.titulos++;
        });
        notasAnteriores.forEach(nota => {
            const linha = linhaDaNota(nota);
            linha.faturamentoAnterior += nota.valorBruto;
            linha.impostosAnterior += nota.valorCSLL + nota.valorIR;
            linha.titulosAnterior++;
        });

        type Grupo = {
            unidade: Unidade; codigo: string | null; clientes: LinhaCliente[]; faturamento: number; recebido: number; aberto: number; titulos: number;
            impostos: number; faturamentoAnterior: number; titulosAnterior: number; impostosAnterior: number;
        };
        const gruposMap = new Map<string, Grupo>();
        linhas.forEach(cliente => {
            const codigo = cliente.codigo?.trim() || null;
            // O mesmo `codigo` pode existir no RJ e em SP: no Consolidado os
            // grupos de unidades diferentes NAO se fundem automaticamente.
            const key = codigo ? `codigo:${cliente.unidade}:${normalize(codigo)}` : `cliente:${cliente.id}`;
            if (!gruposMap.has(key)) gruposMap.set(key, {
                unidade: cliente.unidade, codigo, clientes: [], faturamento: 0, recebido: 0, aberto: 0, titulos: 0, impostos: 0,
                faturamentoAnterior: 0, titulosAnterior: 0, impostosAnterior: 0,
            });
            const grupo = gruposMap.get(key)!;
            grupo.clientes.push(cliente);
            grupo.faturamento += cliente.faturamento;
            grupo.recebido += cliente.recebido;
            grupo.aberto += cliente.aberto;
            grupo.titulos += cliente.titulos;
            grupo.impostos += cliente.impostos;
            grupo.faturamentoAnterior += cliente.faturamentoAnterior;
            grupo.titulosAnterior += cliente.titulosAnterior;
            grupo.impostosAnterior += cliente.impostosAnterior;
        });

        const busca = normalize(typeof req.query.busca === 'string' ? req.query.busca : '');
        const grupos = [...gruposMap.values()]
            .filter(g => !busca || normalize(g.codigo).includes(busca) || g.clientes.some(c =>
                [c.nome, c.nomeEmpresa, c.documento, c.email].some(v => normalize(v).includes(busca))))
            .sort((a, b) => b.faturamento - a.faturamento || b.faturamentoAnterior - a.faturamentoAnterior)
            .map(g => ({ ...g, clientes: g.clientes.sort((a, b) => b.faturamento - a.faturamento || b.faturamentoAnterior - a.faturamentoAnterior) }));

        const mesesEsperados = monthKeysBetween(de, ate);
        const mesesImportadosNoPeriodo = mesesEsperados.filter(mes => mesesImportados.has(mes));
        const mesesAusentes = mesesEsperados.filter(mes => !mesesImportados.has(mes));
        const mesesComparacao = monthKeysBetween(de2, ate2);

        // Serie mes a mes alinhada pela posicao: 1o mes do periodo com o 1o mes da comparacao.
        const somaPorMes = (notas: typeof notasFiscais) => notas.reduce((acc, nota) => {
            const mes = monthKeyBR(nota.dataCompetencia);
            acc.set(mes, (acc.get(mes) || 0) + nota.valorBruto);
            return acc;
        }, new Map<string, number>());
        const porMesAtual = somaPorMes(notasFiscais);
        const porMesAnterior = somaPorMes(notasAnteriores);
        const serieMensal = Array.from({ length: Math.max(mesesEsperados.length, mesesComparacao.length) }, (_, i) => ({
            mes: mesesEsperados[i] || null,
            mesAnterior: mesesComparacao[i] || null,
            atual: mesesEsperados[i] ? porMesAtual.get(mesesEsperados[i]) || 0 : null,
            anterior: mesesComparacao[i] ? porMesAnterior.get(mesesComparacao[i]) || 0 : null,
        }));

        res.json({
            unidade: filtro,
            periodo: { de: req.query.de, ate: req.query.ate },
            atualizadoEm: [
                clientes.reduce<Date | null>((latest, c) => !latest || c.sincronizadoEm > latest ? c.sincronizadoEm : latest, null),
                importacoesFiscais[0]?.createdAt || null,
            ].reduce<Date | null>((latest, date) => date && (!latest || date > latest) ? date : latest, null),
            fiscal: {
                // false com unidade=SP: nao ha CSV da prefeitura para SP.
                disponivel: fiscalDisponivel,
                unidadesSemFiscal: unidadesNoEscopo.filter(u => u !== 'RJ'),
                mesesImportados: mesesImportadosNoPeriodo,
                mesesEsperados,
                mesesAusentes,
                notasNoPeriodo: notasFiscais.length,
                naoConciliadasNoPeriodo: notasFiscais.filter(nota =>
                    !cadastroNotaFiscal(nota.clienteDocumento, nota.clienteNome)).length,
                ultimaImportacao: importacoesFiscais[0]?.createdAt || null,
            },
            comparacao: {
                de: de2Str,
                ate: ate2Str,
                mesesEsperados: mesesComparacao,
                mesesImportados: mesesComparacao.filter(mes => mesesImportados.has(mes)),
                mesesAusentes: mesesComparacao.filter(mes => !mesesImportados.has(mes)),
                notasNoPeriodo: notasAnteriores.length,
                faturamento: grupos.reduce((sum, g) => sum + g.faturamentoAnterior, 0),
                impostos: grupos.reduce((sum, g) => sum + g.impostosAnterior, 0),
            },
            serieMensal,
            resumo: {
                cadastros: clientes.length,
                grupos: grupos.filter(g => g.codigo).length,
                semCodigo: grupos.filter(g => !g.codigo).length,
                faturamentoSemCodigo: grupos.filter(g => !g.codigo).reduce((sum, g) => sum + g.faturamento, 0),
                faturamento: grupos.reduce((sum, g) => sum + g.faturamento, 0),
                impostos: grupos.reduce((sum, g) => sum + g.impostos, 0),
                recebido: grupos.reduce((sum, g) => sum + g.recebido, 0),
                aberto: grupos.reduce((sum, g) => sum + g.aberto, 0),
                titulos: grupos.reduce((sum, g) => sum + g.titulos, 0),
            },
            grupos,
        });
    } catch (error: any) {
        console.error('[Clientes] Falha ao montar visão:', error.message);
        res.status(500).json({ message: 'Não foi possível carregar a visão de clientes.' });
    }
}

// Composicao de vendas por tipo de servico: o que foi vendido no periodo,
// quantidade e valor por item, extraidos da discriminacao de servicos da
// NFS-e. `grupo` (opcional) filtra pelo codigo do grupo economico, igual ao
// usado na visao de clientes.
export async function getComposicaoServicos(req: Request, res: Response): Promise<void> {
    const de = parseDate(req.query.de);
    const ate = parseDate(req.query.ate, true);
    if (!de || !ate || de > ate) {
        res.status(400).json({ message: 'Informe um período válido em de e ate (YYYY-MM-DD).' });
        return;
    }
    const grupoFiltro = typeof req.query.grupo === 'string' && req.query.grupo.trim() ? normalize(req.query.grupo) : null;

    // A composicao vem da discriminacao das NFS-e do CSV da prefeitura, que so
    // existe para o RJ. SP: resposta vazia e sinalizada; TODAS: so o RJ.
    const filtro = filtroUnidadeDaQuery(req);
    if (filtro === 'SP') {
        res.json({
            unidade: filtro, disponivel: false, motivo: 'Sem NFS-e da prefeitura (CSV) para a unidade SP.',
            periodo: { de: req.query.de, ate: req.query.ate }, grupo: req.query.grupo || null,
            notasConsideradas: 0, valorTotal: 0, coberturaEstruturada: 1, servicos: [],
        });
        return;
    }

    try {
        const { cadastroNotaFiscal } = await construirIndiceClientes();
        const notas = await prisma.notaFiscalServico.findMany({
            where: { dataCompetencia: { gte: de, lte: ate } },
            select: {
                id: true,
                clienteDocumento: true,
                clienteNome: true,
                itens: {
                    select: { descricao: true, descricaoNormalizada: true, quantidade: true, valorTotal: true, estruturado: true },
                },
            },
        });

        type Agregado = { descricao: string; quantidade: number; valorTotal: number; notas: Set<string>; estruturado: boolean };
        const porServico = new Map<string, Agregado>();
        let notasConsideradas = 0;

        notas.forEach(nota => {
            if (grupoFiltro) {
                const cadastro = cadastroNotaFiscal(nota.clienteDocumento, nota.clienteNome);
                const codigoGrupo = cadastro?.codigo?.trim() ? normalize(cadastro.codigo) : null;
                if (codigoGrupo !== grupoFiltro) return;
            }
            notasConsideradas++;
            nota.itens.forEach(item => {
                const chave = item.estruturado ? item.descricaoNormalizada : '__nao_classificado__';
                if (!porServico.has(chave)) porServico.set(chave, {
                    descricao: item.estruturado ? item.descricao : 'Não classificado (texto livre da nota)',
                    quantidade: 0, valorTotal: 0, notas: new Set(), estruturado: item.estruturado,
                });
                const agregado = porServico.get(chave)!;
                agregado.quantidade += item.quantidade;
                agregado.valorTotal += item.valorTotal;
                agregado.notas.add(nota.id);
            });
        });

        const valorTotal = Math.round([...porServico.values()].reduce((sum, item) => sum + item.valorTotal, 0) * 100) / 100;
        const valorEstruturado = [...porServico.values()].filter(item => item.estruturado).reduce((sum, item) => sum + item.valorTotal, 0);

        const servicos = [...porServico.values()]
            .map(item => ({
                descricao: item.descricao,
                estruturado: item.estruturado,
                quantidade: item.quantidade,
                notas: item.notas.size,
                valorTotal: Math.round(item.valorTotal * 100) / 100,
                ticketMedio: item.quantidade > 0 ? item.valorTotal / item.quantidade : 0,
                pctDoTotal: valorTotal > 0 ? item.valorTotal / valorTotal : 0,
            }))
            .sort((a, b) => b.valorTotal - a.valorTotal);

        res.json({
            unidade: filtro,
            disponivel: true,
            unidadesSemFiscal: filtro === 'TODAS' ? ['SP'] : [],
            periodo: { de: req.query.de, ate: req.query.ate },
            grupo: req.query.grupo || null,
            notasConsideradas,
            valorTotal,
            coberturaEstruturada: valorTotal > 0 ? valorEstruturado / valorTotal : 1,
            servicos,
        });
    } catch (error: any) {
        console.error('[Clientes] Falha ao montar composição de serviços:', error.message);
        res.status(500).json({ message: 'Não foi possível carregar a composição de serviços.' });
    }
}

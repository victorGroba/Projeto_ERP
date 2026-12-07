import { Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import * as XLSX from 'xlsx';
import { FiltroUnidade, filtroUnidadeDaQuery, whereUnidade } from '../utils/unidade';

const prisma = new PrismaClient();

// Contrato combinado com o frontend (docs/cadastro-clientes.md) — não mudar sem avisar.
export interface ClienteCadastro {
    id: string;
    unidade: string;
    codigo: string | null;
    nome: string;
    nomeEmpresa: string | null;
    documento: string | null;
    tipoPessoa: string | null;
    logradouro: string | null;
    numero: string | null;
    complemento: string | null;
    bairro: string | null;
    cidade: string | null;
    uf: string | null;
    cep: string | null;
    email: string | null;
    telefone: string | null;
    ativo: boolean;
    semEndereco: boolean;
    semDocumento: boolean;
}

const digitos = (v: string | null | undefined) => (v || '').replace(/\D/g, '');

/** CNPJ 00.000.000/0000-00, CPF 000.000.000-00; outro tamanho fica como veio. */
export function formatarDocumento(doc: string | null): string | null {
    const d = digitos(doc);
    if (d.length === 14) return d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
    if (d.length === 11) return d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
    return doc?.trim() || null;
}

/** CEP 00000-000; outro tamanho fica como veio. */
export function formatarCep(cep: string | null): string | null {
    const d = digitos(cep);
    if (d.length === 8) return `${d.slice(0, 5)}-${d.slice(5)}`;
    return cep?.trim() || null;
}

/** "Rua, Nº - Compl. - Bairro - Cidade/UF - CEP", sem partes vazias. */
export function enderecoCompleto(c: ClienteCadastro): string {
    const ruaNumero = [c.logradouro, c.numero].filter(Boolean).join(', ');
    const cidadeUf = [c.cidade, c.uf].filter(Boolean).join('/');
    return [ruaNumero, c.complemento, c.bairro, cidadeUf, c.cep].filter(Boolean).join(' - ');
}

async function carregarCadastro(filtro: FiltroUnidade) {
    const registros = await prisma.clienteContaAzul.findMany({
        where: whereUnidade(filtro),
        orderBy: { nome: 'asc' },
    });

    let sincronizadoEm: Date | null = null;
    const clientes: ClienteCadastro[] = registros.map(r => {
        if (!sincronizadoEm || r.sincronizadoEm > sincronizadoEm) sincronizadoEm = r.sincronizadoEm;
        const documento = formatarDocumento(r.documento);
        const cep = formatarCep(r.cep);
        return {
            id: r.id,
            unidade: r.unidade,
            codigo: r.codigo,
            nome: r.nome,
            nomeEmpresa: r.nomeEmpresa,
            documento,
            tipoPessoa: r.tipoPessoa,
            logradouro: r.logradouro,
            numero: r.numero,
            complemento: r.complemento,
            bairro: r.bairro,
            cidade: r.cidade,
            uf: r.uf,
            cep,
            email: r.email,
            telefone: r.telefoneComercial || r.telefoneCelular || null,
            ativo: r.ativo,
            semEndereco: !r.logradouro || !cep,
            semDocumento: !documento,
        };
    });
    // orderBy do SQLite é sensível a maiúsculas/acentos; ordena de novo em pt-BR.
    clientes.sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR', { sensitivity: 'base' }));

    return { clientes, sincronizadoEm: sincronizadoEm as Date | null };
}

export async function getCadastroClientes(req: Request, res: Response): Promise<void> {
    try {
        const filtro = filtroUnidadeDaQuery(req);
        const { clientes, sincronizadoEm } = await carregarCadastro(filtro);
        res.json({
            unidade: filtro,
            sincronizadoEm: sincronizadoEm ? sincronizadoEm.toISOString() : null,
            total: clientes.length,
            clientes,
        });
    } catch (error: any) {
        console.error('[CadastroClientes] Falha ao listar:', error.message);
        res.status(500).json({ error: 'Falha ao carregar o cadastro de clientes.' });
    }
}

export async function exportarCadastroClientes(req: Request, res: Response): Promise<void> {
    try {
        const filtro = filtroUnidadeDaQuery(req);
        const { clientes } = await carregarCadastro(filtro);
        const comUnidade = filtro === 'TODAS';

        const cabecalho = [
            ...(comUnidade ? ['Unidade'] : []),
            'Nome', 'Razão social', 'CNPJ/CPF', 'Tipo', 'Logradouro', 'Número', 'Complemento', 'Bairro',
            'Cidade', 'UF', 'CEP', 'Endereço completo', 'E-mail', 'Telefone', 'Ativo',
        ];
        const linhas = clientes.map(c => [
            ...(comUnidade ? [c.unidade] : []),
            c.nome, c.nomeEmpresa ?? '', c.documento ?? '', c.tipoPessoa ?? '', c.logradouro ?? '',
            c.numero ?? '', c.complemento ?? '', c.bairro ?? '', c.cidade ?? '', c.uf ?? '', c.cep ?? '',
            enderecoCompleto(c), c.email ?? '', c.telefone ?? '', c.ativo ? 'Sim' : 'Não',
        ]);

        const ws = XLSX.utils.aoa_to_sheet([cabecalho, ...linhas]);
        // Larguras aproximadas pelo maior conteúdo (limitadas a 60 caracteres).
        ws['!cols'] = cabecalho.map((titulo, i) => ({
            wch: Math.min(60, Math.max(titulo.length, ...linhas.map(l => String(l[i] ?? '').length)) + 2),
        }));
        ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: linhas.length, c: cabecalho.length - 1 } }) };

        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Clientes');
        const buffer: Buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

        const hoje = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' }); // AAAA-MM-DD
        const nomeArquivo = `clientes-${filtro.toLowerCase()}-${hoje}.xlsx`;
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${nomeArquivo}"`);
        res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
        res.send(buffer);
    } catch (error: any) {
        console.error('[CadastroClientes] Falha ao exportar:', error.message);
        res.status(500).json({ error: 'Falha ao exportar o cadastro de clientes.' });
    }
}

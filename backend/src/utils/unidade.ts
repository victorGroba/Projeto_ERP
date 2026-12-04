import { NextFunction, Request, Response } from 'express';

/**
 * Unidades do laboratorio — cada uma e uma conta propria do Conta Azul
 * (CNPJ e login proprios). Todo dado vindo da API carrega a unidade de origem.
 *
 * Padrao "RJ" em toda leitura sem `unidade`: o frontend atual (que ainda nao
 * manda o parametro) continua vendo exatamente o que via antes.
 */
export type Unidade = 'RJ' | 'SP';
export type FiltroUnidade = Unidade | 'TODAS';

export const UNIDADES: readonly Unidade[] = ['RJ', 'SP'];
export const UNIDADE_PADRAO: Unidade = 'RJ';

const VALORES_FILTRO = new Set<string>(['RJ', 'SP', 'TODAS']);

function valorDaQuery(req: Request): string | undefined {
    const v = req.query.unidade;
    if (typeof v !== 'string' || v.trim() === '') return undefined;
    return v.trim().toUpperCase();
}

/** `unidade` da query (RJ | SP | TODAS); sem o parametro, RJ. */
export function filtroUnidadeDaQuery(req: Request): FiltroUnidade {
    const v = valorDaQuery(req);
    return v && VALORES_FILTRO.has(v) ? (v as FiltroUnidade) : UNIDADE_PADRAO;
}

/** Trecho de `where` do Prisma para o filtro: TODAS = sem restricao. */
export function whereUnidade(filtro: FiltroUnidade): { unidade?: Unidade } {
    return filtro === 'TODAS' ? {} : { unidade: filtro };
}

/** Atalho: `where` de unidade direto da query. */
export function whereUnidadeDaQuery(req: Request): { unidade?: Unidade } {
    return whereUnidade(filtroUnidadeDaQuery(req));
}

/**
 * Unidade especifica (RJ | SP) da query, para operacoes que agem em uma
 * conta so (OAuth, chamadas ao vivo da API). Sem o parametro, RJ.
 */
export function unidadeDaQuery(req: Request): Unidade {
    const v = valorDaQuery(req);
    return v === 'SP' ? 'SP' : 'RJ';
}

/** Para syncs: `unidade` informada (RJ | SP) ou undefined = todas as conectadas. */
export function unidadeOpcionalDaQuery(req: Request): Unidade | undefined {
    const v = valorDaQuery(req);
    return v === 'RJ' || v === 'SP' ? v : undefined;
}

export function ehUnidade(v: unknown): v is Unidade {
    return v === 'RJ' || v === 'SP';
}

/**
 * Recusa `unidade` com valor invalido (400) em vez de cair silenciosamente
 * no RJ — um typo no frontend mostraria numeros do RJ rotulados como SP.
 */
export function validarUnidadeQuery(req: Request, res: Response, next: NextFunction): void {
    const v = valorDaQuery(req);
    if (v !== undefined && !VALORES_FILTRO.has(v)) {
        res.status(400).json({ error: `Parâmetro "unidade" inválido: use RJ, SP ou TODAS.` });
        return;
    }
    next();
}

/** Sufixo das chaves de AppConfig por unidade: RJ mantem as chaves historicas. */
export function sufixoChave(unidade: Unidade): string {
    return unidade === 'RJ' ? '' : `_${unidade.toLowerCase()}`;
}

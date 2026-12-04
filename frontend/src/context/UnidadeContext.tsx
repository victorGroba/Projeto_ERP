import { createContext, ReactNode, useCallback, useContext, useState } from 'react';
import axios from 'axios';

/**
 * Unidade em exibição: Rio (RJ), São Paulo (SP) ou Consolidado (TODAS).
 * O backend aceita `?unidade=RJ|SP|TODAS` e, sem o parâmetro, devolve RJ.
 * Padrão aqui também é RJ: quem nunca mexeu no seletor vê o sistema igual a antes.
 */
export type FiltroUnidade = 'RJ' | 'SP' | 'TODAS';

export const UNIDADE_PADRAO: FiltroUnidade = 'RJ';
const STORAGE_KEY = 'ca-bi:unidade';

export const ROTULO_UNIDADE: Record<FiltroUnidade, string> = {
    RJ: 'Rio de Janeiro',
    SP: 'São Paulo',
    TODAS: 'Consolidado',
};

export const ROTULO_CURTO_UNIDADE: Record<FiltroUnidade, string> = {
    RJ: 'Rio',
    SP: 'SP',
    TODAS: 'Consolidado',
};

function ehFiltro(v: unknown): v is FiltroUnidade {
    return v === 'RJ' || v === 'SP' || v === 'TODAS';
}

function lerSalva(): FiltroUnidade {
    try {
        const v = localStorage.getItem(STORAGE_KEY);
        return ehFiltro(v) ? v : UNIDADE_PADRAO;
    } catch {
        return UNIDADE_PADRAO;
    }
}

/*
 * Leituras que aceitam `unidade` no backend. Lista de inclusão (não de exclusão)
 * de propósito: o que não estiver aqui segue sem o parâmetro e o backend usa RJ.
 * Ficam de fora:
 * - /api/oauth/*, /api/auth/*: por conta, já tratam a unidade explicitamente;
 * - /api/custos/*: custeio laboratorial é só RJ;
 * - /api/etl/* (sync, upload e histórico do CSV): sync sem unidade percorre todas as
 *   contas conectadas; CSV e histórico de importação são só RJ;
 * - /api/audit/*: comparação ao vivo por conta (Configurações);
 * - /api/integracao/*: CRM fixo em RJ;
 * - /api/clientes/sync*: ação/estado do sync de cadastros (todas as contas).
 */
function aceitaUnidade(url: string, method?: string): boolean {
    if ((method || 'get').toLowerCase() !== 'get') return false;
    const path = url.replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    if (path.startsWith('/api/dashboard/')) return true;
    if (path === '/api/clientes' || path.startsWith('/api/clientes/')) {
        return !path.startsWith('/api/clientes/sync');
    }
    return false;
}

// Valor lido pelo interceptor; o contexto mantém em dia. Fica em módulo (e não
// no estado do React) para que a requisição disparada logo após a troca já saia
// com a unidade nova, antes de qualquer re-render.
let unidadeAtual: FiltroUnidade = lerSalva();

axios.interceptors.request.use(config => {
    if (config.url && aceitaUnidade(config.url, config.method)) {
        const jaTemNaUrl = /[?&]unidade=/.test(config.url);
        const jaTemNosParams = config.params && typeof config.params === 'object' && 'unidade' in config.params;
        if (!jaTemNaUrl && !jaTemNosParams) {
            config.params = { ...(config.params || {}), unidade: unidadeAtual };
        }
    }
    return config;
});

interface UnidadeContextData {
    unidade: FiltroUnidade;
    setUnidade: (u: FiltroUnidade) => void;
    /** true para Rio ou Consolidado: há dado do Rio na tela. */
    incluiRio: boolean;
}

const UnidadeContext = createContext<UnidadeContextData>({
    unidade: UNIDADE_PADRAO,
    setUnidade: () => {},
    incluiRio: true,
});

export function UnidadeProvider({ children }: { children: ReactNode }) {
    const [unidade, setUnidadeState] = useState<FiltroUnidade>(unidadeAtual);

    const setUnidade = useCallback((u: FiltroUnidade) => {
        unidadeAtual = u;
        try { localStorage.setItem(STORAGE_KEY, u); } catch { /* modo privado: só não persiste */ }
        setUnidadeState(u);
    }, []);

    // Cada aba mantém a própria unidade (dá para pôr Rio e SP lado a lado);
    // o localStorage só guarda a última escolha para a próxima visita.
    return (
        <UnidadeContext.Provider value={{ unidade, setUnidade, incluiRio: unidade !== 'SP' }}>
            {children}
        </UnidadeContext.Provider>
    );
}

export function useUnidade() {
    return useContext(UnidadeContext);
}

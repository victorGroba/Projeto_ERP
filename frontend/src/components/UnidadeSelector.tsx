import { useRef } from 'react';
import { Building2, Info } from 'lucide-react';
import { FiltroUnidade, ROTULO_CURTO_UNIDADE, ROTULO_UNIDADE, useUnidade } from '../context/UnidadeContext';
import './UnidadeSelector.css';

const OPCOES: FiltroUnidade[] = ['RJ', 'SP', 'TODAS'];

/**
 * Seletor global de unidade no topo do shell. Controle segmentado (radiogroup):
 * a unidade ativa fica preenchida, legível em qualquer print da tela.
 */
export function UnidadeSelector() {
    const { unidade, setUnidade } = useUnidade();
    const refs = useRef<Array<HTMLButtonElement | null>>([]);

    const onKeyDown = (e: React.KeyboardEvent, i: number) => {
        const passo = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1
            : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
        if (!passo) return;
        e.preventDefault();
        const prox = (i + passo + OPCOES.length) % OPCOES.length;
        setUnidade(OPCOES[prox]);
        refs.current[prox]?.focus();
    };

    return (
        <div className="unidade-selector">
            <span className="unidade-selector-label" id="unidade-selector-label">
                <Building2 size={14} aria-hidden />
                Unidade
            </span>
            <div className="unidade-seg" role="radiogroup" aria-labelledby="unidade-selector-label">
                {OPCOES.map((u, i) => {
                    const ativo = u === unidade;
                    return (
                        <button
                            key={u}
                            ref={el => { refs.current[i] = el; }}
                            type="button"
                            role="radio"
                            aria-checked={ativo}
                            tabIndex={ativo ? 0 : -1}
                            className={`unidade-seg-opt${ativo ? ' active' : ''}`}
                            onClick={() => setUnidade(u)}
                            onKeyDown={e => onKeyDown(e, i)}
                            title={ROTULO_UNIDADE[u]}
                        >
                            <span className="unidade-seg-full">{ROTULO_UNIDADE[u]}</span>
                            <span className="unidade-seg-short">{ROTULO_CURTO_UNIDADE[u]}</span>
                        </button>
                    );
                })}
            </div>
        </div>
    );
}

/**
 * Aviso para telas/seções que só existem para o Rio (CSV da prefeitura,
 * composição de vendas, custeio laboratorial). Não renderiza nada com Rio.
 */
export function AvisoSoRio({ oQue, comSaoPaulo, comConsolidado }: {
    /** Ex.: "O custeio laboratorial", "O faturamento fiscal (NFS-e da prefeitura)". */
    oQue: string;
    /** Texto para São Paulo; padrão: SP não tem esse dado. */
    comSaoPaulo?: string;
    /** Texto para o Consolidado; padrão: o dado mostrado é só do Rio. */
    comConsolidado?: string;
}) {
    const { unidade } = useUnidade();
    if (unidade === 'RJ') return null;
    const texto = unidade === 'SP'
        ? comSaoPaulo ?? `${oQue} está disponível só para o Rio de Janeiro. São Paulo não tem esse dado.`
        : comConsolidado ?? `No Consolidado, ${primeiraMinuscula(oQue)} é só do Rio de Janeiro.`;
    return (
        <div className="aviso-so-rio" role="note">
            <Info size={16} aria-hidden />
            <span>{texto}</span>
        </div>
    );
}

function primeiraMinuscula(s: string) {
    return s.charAt(0).toLowerCase() + s.slice(1);
}

/** Tag RJ/SP para linhas de listas no Consolidado. */
export function TagUnidade({ unidade }: { unidade?: string | null }) {
    if (unidade !== 'RJ' && unidade !== 'SP') return null;
    return <span className={`tag-unidade tag-unidade-${unidade.toLowerCase()}`}>{unidade}</span>;
}

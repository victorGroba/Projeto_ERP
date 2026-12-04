import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { FiltroUnidade } from '../context/UnidadeContext';
import './UnidadeVoo.css';

/*
 * Animação de troca de unidade: avião cruzando de RJ para SP (ou o inverso)
 * sobre o mapa do Brasil. Puramente decorativa:
 * - a troca de dados já aconteceu antes de ela começar (nunca atrasa nada);
 * - clique, Esc ou qualquer tecla encerra na hora;
 * - com prefers-reduced-motion o componente nem é montado (ver UnidadeSelector).
 *
 * Tudo num único laço requestAnimationFrame sobre um SVG inline (sem biblioteca).
 */

// ── Geografia ────────────────────────────────────────────────────────────────
// Contorno simplificado do Brasil (lon, lat), sentido horário a partir do Acre.
// Poucos pontos: é silhueta de fundo em traço fino, não mapa de precisão.
const CONTORNO: [number, number][] = [
    [-73.99, -7.53], [-72.9, -5.2], [-70.6, -4.2], [-69.95, -4.23], [-69.4, -1.1], [-69.8, 1.1],
    [-66.9, 1.2], [-65.5, 0.9], [-63.4, 2.1], [-64.2, 3.8], [-62.8, 4.0], [-60.7, 5.2],
    [-59.9, 4.4], [-59.6, 2.0], [-59.0, 1.4], [-56.5, 1.9], [-54.0, 2.3], [-52.0, 3.3],
    [-51.6, 4.4], [-50.5, 1.8], [-50.0, 0.0], [-48.5, -1.0], [-46.0, -1.0], [-44.3, -2.5],
    [-41.8, -2.9], [-38.5, -3.7], [-37.2, -4.9], [-35.2, -5.4], [-34.8, -7.1], [-35.0, -8.1],
    [-35.7, -9.6], [-37.1, -11.0], [-38.5, -13.0], [-39.0, -15.0], [-39.2, -17.7], [-40.3, -20.3],
    [-41.0, -22.0], [-42.0, -22.95], [-43.2, -22.95], [-44.5, -23.2], [-46.3, -24.0], [-48.0, -25.3],
    [-48.6, -26.5], [-48.6, -28.5], [-50.0, -30.5], [-51.0, -31.5], [-52.5, -33.0], [-53.4, -33.75],
    [-53.1, -32.0], [-55.5, -30.9], [-57.6, -30.2], [-56.0, -28.5], [-53.8, -27.2], [-54.6, -25.6],
    [-54.3, -24.0], [-55.4, -22.9], [-57.9, -22.1], [-57.8, -20.0], [-57.6, -19.0], [-58.2, -17.3],
    [-60.2, -16.3], [-60.1, -13.7], [-61.8, -13.5], [-64.4, -12.4], [-65.3, -10.8], [-66.5, -9.9],
    [-68.6, -11.0], [-69.6, -10.9], [-70.6, -9.5], [-72.2, -10.0], [-73.2, -9.4],
];

// Projeção equirretangular simples num viewBox 400×400.
const K = 10, LON0 = -74.5, LAT0 = 5.8, VB = 400;
type Pt = { x: number; y: number };
const proj = (lon: number, lat: number): Pt => ({ x: (lon - LON0) * K, y: (LAT0 - lat) * K });

const PATH_BRASIL = CONTORNO.map(([lon, lat], i) => {
    const p = proj(lon, lat);
    return `${i ? 'L' : 'M'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
}).join('') + 'Z';

// Capitais (aproximadas): Rio de Janeiro e São Paulo.
const CIDADE: Record<'RJ' | 'SP', Pt> = {
    RJ: proj(-43.2, -22.9),
    SP: proj(-46.63, -23.55),
};

const ROTULO_DESTINO: Record<FiltroUnidade, string> = {
    RJ: 'Rio de Janeiro',
    SP: 'São Paulo',
    TODAS: 'Consolidado',
};

// ── Linha do tempo (ms) ──────────────────────────────────────────────────────
const T = {
    total: 1500,
    entra: [0, 200],        // overlay aparece (Brasil inteiro)
    zoom: [220, 640],       // câmera aproxima do Sudeste
    voo: [520, 1140],       // avião percorre o arco
    pulso: [1100, 1460],    // destino pulsa uma vez
    rotulo: [1060, 1240],   // nome da unidade aparece
    sai: [1260, 1500],      // overlay some
} as const;

const ZOOM = 2.9;

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const fase = (t: number, [a, b]: readonly [number, number]) => clamp01((t - a) / (b - a));
const easeInOutCubic = (x: number) => x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
const easeOutCubic = (x: number) => 1 - Math.pow(1 - x, 3);
const easeInOutSine = (x: number) => -(Math.cos(Math.PI * x) - 1) / 2;

/** Origem e destino do voo. O avião sempre cruza entre RJ e SP:
 *  - X → Y (RJ/SP): de X para Y;
 *  - X → Consolidado: de X para a outra unidade, e as duas acendem no fim;
 *  - Consolidado → X: da outra unidade para X (a outra apaga ao decolar). */
export function rotaDoVoo(de: FiltroUnidade, para: FiltroUnidade): { origem: 'RJ' | 'SP'; destino: 'RJ' | 'SP' } {
    if (para === 'TODAS') {
        const origem = de === 'SP' ? 'SP' : 'RJ';
        return { origem, destino: origem === 'RJ' ? 'SP' : 'RJ' };
    }
    return { origem: para === 'RJ' ? 'SP' : 'RJ', destino: para };
}

export function UnidadeVoo({ de, para, onFim }: { de: FiltroUnidade; para: FiltroUnidade; onFim: () => void }) {
    const raiz = useRef<HTMLDivElement>(null);
    const mapa = useRef<SVGGElement>(null);
    const rastro = useRef<SVGPathElement>(null);
    const aviao = useRef<SVGGElement>(null);
    const ligacao = useRef<SVGLineElement>(null);
    const pontos = useRef<Record<'RJ' | 'SP', SVGCircleElement | null>>({ RJ: null, SP: null });
    const pulsos = useRef<Record<'RJ' | 'SP', SVGCircleElement | null>>({ RJ: null, SP: null });
    const rotulo = useRef<SVGGElement>(null);
    const onFimRef = useRef(onFim);
    onFimRef.current = onFim;

    const { origem, destino } = rotaDoVoo(de, para);
    const consolidadoNoFim = para === 'TODAS';
    const consolidadoNoInicio = de === 'TODAS';

    useEffect(() => {
        let raf = 0;
        let encerrado = false;
        const inicio = performance.now();
        const encerrar = () => {
            if (encerrado) return;
            encerrado = true;
            cancelAnimationFrame(raf);
            onFimRef.current();
        };

        // Câmera: aproxima de um ponto um pouco acima do meio RJ–SP (o arco sobe).
        const meio = { x: (CIDADE.RJ.x + CIDADE.SP.x) / 2, y: (CIDADE.RJ.y + CIDADE.SP.y) / 2 - 10 };
        const centro = { x: VB / 2, y: VB / 2 };
        const camera = (e: number) => {
            const s = 1 + (ZOOM - 1) * e;
            const f = { x: centro.x + (meio.x - centro.x) * e, y: centro.y + (meio.y - centro.y) * e };
            return { s, tx: centro.x - s * f.x, ty: centro.y - s * f.y };
        };
        const naTela = (p: Pt, c: { s: number; tx: number; ty: number }): Pt => ({ x: c.tx + c.s * p.x, y: c.ty + c.s * p.y });

        const tick = (agora: number) => {
            // Só em dev: `window.__uvTempo = 600` congela o quadro em 600 ms (prints da documentação).
            const congelado = import.meta.env.DEV ? (window as unknown as { __uvTempo?: number }).__uvTempo : undefined;
            const t = typeof congelado === 'number' ? congelado : agora - inicio;
            const el = raiz.current;
            if (!el) return;

            // Overlay
            const opac = t < T.sai[0] ? easeOutCubic(fase(t, T.entra)) : 1 - easeInOutCubic(fase(t, T.sai));
            el.style.opacity = String(opac);

            // Câmera
            const c = camera(easeInOutCubic(fase(t, T.zoom)));
            mapa.current?.setAttribute('transform', `translate(${c.tx} ${c.ty}) scale(${c.s})`);

            // Arco do voo (Bézier quadrática, curvando para o norte), em coordenadas de tela.
            const A = naTela(CIDADE[origem], c), B = naTela(CIDADE[destino], c);
            const dx = B.x - A.x, dy = B.y - A.y, dist = Math.hypot(dx, dy) || 1;
            let nx = -dy / dist, ny = dx / dist;
            if (ny > 0) { nx = -nx; ny = -ny; }               // normal sempre "para cima"
            const C = { x: (A.x + B.x) / 2 + nx * dist * 0.45, y: (A.y + B.y) / 2 + ny * dist * 0.45 };
            const ponto = (u: number): Pt => ({
                x: (1 - u) * (1 - u) * A.x + 2 * (1 - u) * u * C.x + u * u * B.x,
                y: (1 - u) * (1 - u) * A.y + 2 * (1 - u) * u * C.y + u * u * B.y,
            });

            const f = easeInOutSine(fase(t, T.voo));
            const P = ponto(f);
            const tg = { x: 2 * (1 - f) * (C.x - A.x) + 2 * f * (B.x - C.x), y: 2 * (1 - f) * (C.y - A.y) + 2 * f * (B.y - C.y) };
            const ang = Math.atan2(tg.y, tg.x) * 180 / Math.PI;
            if (aviao.current) {
                const visivel = t >= T.voo[0] && t <= T.voo[1] + 60;
                const fadeIn = fase(t, [T.voo[0], T.voo[0] + 90]);
                const fadeOut = 1 - fase(t, [T.voo[1] - 60, T.voo[1] + 40]);
                // Sobe um pouco no meio do trecho: sensação de altitude.
                const escala = 1.05 + 0.3 * Math.sin(Math.PI * f);
                aviao.current.setAttribute('transform', `translate(${P.x} ${P.y}) rotate(${ang}) scale(${escala})`);
                aviao.current.style.opacity = visivel ? String(Math.min(fadeIn, fadeOut)) : '0';
            }
            if (rastro.current) {
                const passos = 28, pts: string[] = [];
                for (let i = 0; i <= passos; i++) {
                    const q = ponto((f * i) / passos);
                    pts.push(`${i ? 'L' : 'M'}${q.x.toFixed(1)} ${q.y.toFixed(1)}`);
                }
                rastro.current.setAttribute('d', f > 0 ? pts.join('') : '');
                // Rumo ao Consolidado, o rastro cede lugar à linha sólida RJ–SP.
                rastro.current.style.opacity = consolidadoNoFim ? String(1 - fase(t, [T.voo[1] - 20, T.voo[1] + 180])) : '1';
            }

            // Pontos das cidades
            const decolou = t >= T.voo[0] + 120, chegou = t >= T.voo[1] - 40;
            const ativo = (u: 'RJ' | 'SP') => {
                if (u === origem) return consolidadoNoFim || !decolou;     // origem apaga ao decolar (exceto rumo ao Consolidado)
                return chegou || consolidadoNoInicio && !decolou;           // destino acende ao pousar
            };
            (['RJ', 'SP'] as const).forEach(u => {
                const pt = naTela(CIDADE[u], c);
                const d = pontos.current[u];
                if (d) {
                    d.setAttribute('cx', String(pt.x)); d.setAttribute('cy', String(pt.y));
                    d.classList.toggle('ativo', ativo(u));
                }
                const p = pulsos.current[u];
                if (p) {
                    p.setAttribute('cx', String(pt.x)); p.setAttribute('cy', String(pt.y));
                    const pulsa = u === destino || consolidadoNoFim;
                    const k = fase(t, T.pulso);
                    p.setAttribute('r', String(5 + 16 * easeOutCubic(k)));
                    p.style.opacity = pulsa && k > 0 && k < 1 ? String(0.55 * (1 - k)) : '0';
                }
            });

            // Linha RJ–SP do Consolidado: some ao decolar (saindo dele) ou se desenha no fim (chegando nele).
            if (ligacao.current) {
                const a = naTela(CIDADE.RJ, c), b = naTela(CIDADE.SP, c);
                let k = 0;
                if (consolidadoNoInicio) k = 1 - fase(t, [T.voo[0], T.voo[0] + 200]);
                if (consolidadoNoFim) k = easeOutCubic(fase(t, [T.voo[1] - 20, T.voo[1] + 220]));
                ligacao.current.setAttribute('x1', String(a.x)); ligacao.current.setAttribute('y1', String(a.y));
                ligacao.current.setAttribute('x2', String(a.x + (b.x - a.x) * k)); ligacao.current.setAttribute('y2', String(a.y + (b.y - a.y) * k));
                ligacao.current.style.opacity = k > 0 ? '1' : '0';
            }

            // Rótulo do destino
            if (rotulo.current) {
                const alvo = consolidadoNoFim
                    ? { x: (naTela(CIDADE.RJ, c).x + naTela(CIDADE.SP, c).x) / 2, y: Math.min(naTela(CIDADE.RJ, c).y, naTela(CIDADE.SP, c).y) }
                    : naTela(CIDADE[destino], c);
                const k = easeOutCubic(fase(t, T.rotulo));
                rotulo.current.setAttribute('transform', `translate(${alvo.x} ${alvo.y - 22 - 6 * (1 - k)})`);
                rotulo.current.style.opacity = String(k);
            }

            if (t >= T.total && typeof congelado !== 'number') { encerrar(); return; }
            raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);

        // Qualquer tecla ou clique encerra; a troca de unidade já aconteceu.
        const onKey = () => encerrar();
        window.addEventListener('keydown', onKey, true);
        return () => {
            encerrado = true;
            cancelAnimationFrame(raf);
            window.removeEventListener('keydown', onKey, true);
        };
    }, [origem, destino, consolidadoNoFim, consolidadoNoInicio]);

    return createPortal(
        <div ref={raiz} className="unidade-voo" style={{ opacity: 0 }} onPointerDown={() => onFimRef.current()} aria-hidden="true">
            <svg className="unidade-voo-svg" viewBox={`0 0 ${VB} ${VB}`} role="presentation">
                <defs>
                    {/* Esfuma as bordas do quadro quando a câmera aproxima. */}
                    <radialGradient id="uv-fade" cx="50%" cy="50%" r="50%">
                        <stop offset="74%" stopColor="#fff" />
                        <stop offset="100%" stopColor="#000" />
                    </radialGradient>
                    <mask id="uv-mask"><rect width={VB} height={VB} fill="url(#uv-fade)" /></mask>
                </defs>
                <g mask="url(#uv-mask)">
                    <g ref={mapa}>
                        <path className="uv-brasil" d={PATH_BRASIL} />
                    </g>
                </g>
                <line ref={ligacao} className="uv-ligacao" />
                <path ref={rastro} className="uv-rastro" />
                {(['RJ', 'SP'] as const).map(u => <g key={u}>
                    <circle ref={el => { pulsos.current[u] = el; }} className="uv-pulso" r="5" />
                    <circle ref={el => { pontos.current[u] = el; }} className="uv-ponto" r="4.5" />
                </g>)}
                <g ref={aviao} className="uv-aviao" style={{ opacity: 0 }}>
                    <path d="M12 0C12-1 10-1.6 8-1.6H3L-3-9h-2.5l4 7.4H-7L-9-4.5h-1.5L-9 0l-1.5 4.5H-9L-7 1.6h5.5l-4 7.4H-3L3 1.6h5C10 1.6 12 1 12 0Z" />
                </g>
                <g ref={rotulo} className="uv-rotulo" style={{ opacity: 0 }}>
                    <text textAnchor="middle" className="uv-rotulo-sub" y="-15">Unidade</text>
                    <text textAnchor="middle" className="uv-rotulo-nome">{ROTULO_DESTINO[para]}</text>
                </g>
            </svg>
        </div>,
        document.body,
    );
}

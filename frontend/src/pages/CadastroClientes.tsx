import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import axios from 'axios';
import {
    AlertTriangle, ChevronLeft, ChevronRight, Contact, Download, FileX2, Loader2, MapPinOff,
    RefreshCw, Search, UsersRound, X,
} from 'lucide-react';
import { useUnidade, ROTULO_UNIDADE } from '@/context/UnidadeContext';
import { TagUnidade } from '@/components/UnidadeSelector';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import '../components/SoftUI.css';
import './CadastroClientes.css';

/** Contrato combinado com o backend — ver docs/cadastro-clientes.md. */
interface ClienteCadastro {
    id: string;
    unidade: 'RJ' | 'SP';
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

interface CadastroResposta {
    unidade: string;
    sincronizadoEm: string | null;
    total: number;
    clientes: ClienteCadastro[];
}

type Incompleto = 'semEndereco' | 'semDocumento' | null;
type Tipo = 'todos' | 'PJ' | 'PF';
type Situacao = 'todos' | 'ativos' | 'inativos';

const POR_PAGINA = 50;
const nf = new Intl.NumberFormat('pt-BR');

function normalizar(s: string | null | undefined): string {
    return (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}
function digitos(s: string | null | undefined): string {
    return (s || '').replace(/\D/g, '');
}
function tipoDe(c: ClienteCadastro): 'PJ' | 'PF' | null {
    const d = digitos(c.documento);
    if (d.length === 14) return 'PJ';
    if (d.length === 11) return 'PF';
    const t = normalizar(c.tipoPessoa);
    if (t.startsWith('jur')) return 'PJ';
    if (t.startsWith('fis')) return 'PF';
    return null;
}
function fmtDataHora(iso: string | null): string {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function enderecoLinha(c: ClienteCadastro): string {
    const rua = [c.logradouro, c.numero].filter(Boolean).join(', ');
    return [rua, c.complemento, c.bairro].filter(Boolean).join(' · ');
}
function nomeArquivoDoHeader(header: string | undefined, fallback: string): string {
    if (!header) return fallback;
    const utf = /filename\*=UTF-8''([^;]+)/i.exec(header);
    if (utf) return decodeURIComponent(utf[1]);
    const simples = /filename="?([^";]+)"?/i.exec(header);
    return simples ? simples[1] : fallback;
}

export default function CadastroClientes() {
    const { unidade } = useUnidade();
    const consolidado = unidade === 'TODAS';

    const [dados, setDados] = useState<CadastroResposta | null>(null);
    const [carregando, setCarregando] = useState(true);
    const [erro, setErro] = useState<string | null>(null);
    const [exportando, setExportando] = useState(false);
    const [erroExport, setErroExport] = useState<string | null>(null);

    const [busca, setBusca] = useState('');
    const [uf, setUf] = useState('');
    const [cidade, setCidade] = useState('');
    const [tipo, setTipo] = useState<Tipo>('todos');
    const [situacao, setSituacao] = useState<Situacao>('todos');
    const [incompleto, setIncompleto] = useState<Incompleto>(null);
    const [pagina, setPagina] = useState(1);

    const carregar = async () => {
        setCarregando(true); setErro(null);
        try {
            const r = await axios.get<CadastroResposta>('/api/clientes/cadastro');
            setDados(r.data);
        } catch (e: any) {
            setErro(e.response?.data?.message || 'Não foi possível carregar o cadastro de clientes.');
        } finally { setCarregando(false); }
    };
    useEffect(() => { void carregar(); }, []);

    const clientes = dados?.clientes ?? [];

    const contadores = useMemo(() => ({
        total: clientes.length,
        semEndereco: clientes.filter(c => c.semEndereco).length,
        semDocumento: clientes.filter(c => c.semDocumento).length,
        inativos: clientes.filter(c => !c.ativo).length,
    }), [clientes]);

    const ufs = useMemo(() => [...new Set(clientes.map(c => (c.uf || '').toUpperCase()).filter(Boolean))].sort(), [clientes]);
    const cidades = useMemo(() => {
        const base = uf ? clientes.filter(c => (c.uf || '').toUpperCase() === uf) : clientes;
        const mapa = new Map<string, string>();
        for (const c of base) if (c.cidade) mapa.set(normalizar(c.cidade), c.cidade);
        return [...mapa.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([chave, rotulo]) => ({ chave, rotulo }));
    }, [clientes, uf]);

    const filtrados = useMemo(() => {
        const termo = normalizar(busca.trim());
        const termoDig = digitos(busca);
        return clientes.filter(c => {
            if (incompleto && !c[incompleto]) return false;
            if (uf && (c.uf || '').toUpperCase() !== uf) return false;
            if (cidade && normalizar(c.cidade) !== cidade) return false;
            if (tipo !== 'todos' && tipoDe(c) !== tipo) return false;
            if (situacao === 'ativos' && !c.ativo) return false;
            if (situacao === 'inativos' && c.ativo) return false;
            if (termo) {
                const texto = normalizar(`${c.nome} ${c.nomeEmpresa ?? ''} ${c.cidade ?? ''} ${c.documento ?? ''}`);
                const porTexto = texto.includes(termo);
                const porDoc = termoDig.length >= 3 && digitos(c.documento).includes(termoDig);
                if (!porTexto && !porDoc) return false;
            }
            return true;
        });
    }, [clientes, busca, uf, cidade, tipo, situacao, incompleto]);

    useEffect(() => { setPagina(1); }, [busca, uf, cidade, tipo, situacao, incompleto]);

    const totalPaginas = Math.max(1, Math.ceil(filtrados.length / POR_PAGINA));
    const paginaAtual = Math.min(pagina, totalPaginas);
    const visiveis = filtrados.slice((paginaAtual - 1) * POR_PAGINA, paginaAtual * POR_PAGINA);

    const temFiltro = Boolean(busca || uf || cidade || tipo !== 'todos' || situacao !== 'todos' || incompleto);
    const limparFiltros = () => {
        setBusca(''); setUf(''); setCidade(''); setTipo('todos'); setSituacao('todos'); setIncompleto(null);
    };

    const exportar = async () => {
        setExportando(true); setErroExport(null);
        try {
            const r = await axios.get('/api/clientes/cadastro/exportar', { responseType: 'blob' });
            const hoje = new Date().toISOString().slice(0, 10);
            const nome = nomeArquivoDoHeader(r.headers['content-disposition'], `clientes-${unidade}-${hoje}.xlsx`);
            const url = URL.createObjectURL(r.data as Blob);
            const a = document.createElement('a');
            a.href = url; a.download = nome;
            document.body.appendChild(a); a.click(); a.remove();
            window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (e: any) {
            let msg = 'Não foi possível gerar a planilha.';
            const blob = e.response?.data;
            if (blob instanceof Blob) {
                try { msg = JSON.parse(await blob.text()).message || msg; } catch { /* resposta não-JSON */ }
            }
            setErroExport(msg);
        } finally { setExportando(false); }
    };

    const rotuloUnidade = ROTULO_UNIDADE[unidade];
    const semCadastro = !carregando && !erro && clientes.length === 0;

    return (
        <TooltipProvider delayDuration={200}>
            <div className="cadastro-page fade-in su-shell">
                <section className="cadastro-intro">
                    <div>
                        <h2>Cadastro de clientes</h2>
                        <p>
                            Nome, CNPJ/CPF, endereço e contato de cada cliente cadastrado no Conta Azul
                            {consolidado ? ' do Rio e de São Paulo' : unidade === 'SP' ? ' de São Paulo' : ' do Rio de Janeiro'}.
                        </p>
                    </div>
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <span className="inline-flex">
                                <Button onClick={exportar} disabled={exportando || clientes.length === 0}>
                                    {exportando ? <Loader2 className="animate-spin" /> : <Download />}
                                    {exportando ? 'Gerando planilha…' : `Exportar para Excel (${nf.format(contadores.total)})`}
                                </Button>
                            </span>
                        </TooltipTrigger>
                        <TooltipContent side="bottom" className="max-w-[280px] leading-snug">
                            Baixa <strong>todos</strong> os {nf.format(contadores.total)} clientes de {rotuloUnidade}, com o endereço completo.
                            Os filtros e a busca da tela não entram na planilha.
                        </TooltipContent>
                    </Tooltip>
                </section>

                {erroExport && <div className="cadastro-feedback error"><AlertTriangle size={16} /> {erroExport}</div>}

                <section className="cadastro-kpis" aria-label="Resumo do cadastro">
                    <article className="cadastro-kpi">
                        <span className="cadastro-kpi-icon"><UsersRound size={18} /></span>
                        <div>
                            <small>Clientes cadastrados</small>
                            <strong className="tabular-nums">{carregando ? '…' : nf.format(contadores.total)}</strong>
                            <span className="cadastro-kpi-sub">
                                {contadores.total === 0 ? 'nenhum cadastro' : contadores.inativos > 0 ? `${nf.format(contadores.inativos)} inativo${contadores.inativos === 1 ? '' : 's'}` : 'todos ativos'}
                            </span>
                        </div>
                    </article>
                    <button
                        type="button"
                        className={cn('cadastro-kpi cadastro-kpi-filtro', incompleto === 'semEndereco' && 'ativo', contadores.semEndereco > 0 && 'alerta')}
                        onClick={() => setIncompleto(v => v === 'semEndereco' ? null : 'semEndereco')}
                        aria-pressed={incompleto === 'semEndereco'}
                        disabled={carregando || contadores.semEndereco === 0}
                    >
                        <span className="cadastro-kpi-icon"><MapPinOff size={18} /></span>
                        <div>
                            <small>Sem endereço</small>
                            <strong className="tabular-nums">{carregando ? '…' : nf.format(contadores.semEndereco)}</strong>
                            <span className="cadastro-kpi-sub">
                                {incompleto === 'semEndereco' ? 'filtro aplicado · clique para tirar' : contadores.semEndereco ? 'sem rua ou sem CEP · clique para ver' : 'nenhum pendente'}
                            </span>
                        </div>
                    </button>
                    <button
                        type="button"
                        className={cn('cadastro-kpi cadastro-kpi-filtro', incompleto === 'semDocumento' && 'ativo', contadores.semDocumento > 0 && 'alerta')}
                        onClick={() => setIncompleto(v => v === 'semDocumento' ? null : 'semDocumento')}
                        aria-pressed={incompleto === 'semDocumento'}
                        disabled={carregando || contadores.semDocumento === 0}
                    >
                        <span className="cadastro-kpi-icon"><FileX2 size={18} /></span>
                        <div>
                            <small>Sem CNPJ/CPF</small>
                            <strong className="tabular-nums">{carregando ? '…' : nf.format(contadores.semDocumento)}</strong>
                            <span className="cadastro-kpi-sub">
                                {incompleto === 'semDocumento' ? 'filtro aplicado · clique para tirar' : contadores.semDocumento ? 'clique para ver' : 'nenhum pendente'}
                            </span>
                        </div>
                    </button>
                    <article className="cadastro-kpi">
                        <span className="cadastro-kpi-icon"><RefreshCw size={18} /></span>
                        <div>
                            <small>Última sincronização</small>
                            <strong className="cadastro-kpi-data tabular-nums">{carregando ? '…' : fmtDataHora(dados?.sincronizadoEm ?? null)}</strong>
                            <span className="cadastro-kpi-sub">cadastro lido do Conta Azul</span>
                        </div>
                    </article>
                </section>

                {erro && <div className="cadastro-feedback error"><AlertTriangle size={16} /> {erro}</div>}

                {semCadastro ? (
                    <section className="cadastro-vazio">
                        <span className="cadastro-vazio-icon"><Contact size={26} /></span>
                        <h3>Nenhum cliente sincronizado {consolidado ? 'ainda' : `para ${rotuloUnidade}`}</h3>
                        <p>
                            O cadastro vem do Conta Azul. Para trazê-lo, abra <strong>Clientes &amp; Grupos</strong> e
                            clique em <strong>Sincronizar cadastros</strong>. Depois volte aqui.
                        </p>
                        <Button asChild variant="outline"><Link to="/clientes"><RefreshCw /> Ir para Clientes &amp; Grupos</Link></Button>
                    </section>
                ) : (
                    <section className="cadastro-tabela-card">
                        <div className="cadastro-toolbar" aria-label="Busca e filtros">
                            <label className="cadastro-busca">
                                <Search size={16} />
                                <input
                                    value={busca}
                                    onChange={e => setBusca(e.target.value)}
                                    placeholder="Buscar nome, razão social, CNPJ/CPF ou cidade"
                                    aria-label="Buscar cliente"
                                />
                                {busca && <button type="button" onClick={() => setBusca('')} aria-label="Limpar busca"><X size={14} /></button>}
                            </label>
                            <select value={uf} onChange={e => { setUf(e.target.value); setCidade(''); }} aria-label="Filtrar por UF">
                                <option value="">Todas as UFs</option>
                                {ufs.map(u => <option key={u} value={u}>{u}</option>)}
                            </select>
                            <select value={cidade} onChange={e => setCidade(e.target.value)} aria-label="Filtrar por cidade" className="cadastro-select-cidade">
                                <option value="">Todas as cidades</option>
                                {cidades.map(c => <option key={c.chave} value={c.chave}>{c.rotulo}</option>)}
                            </select>
                            <select value={tipo} onChange={e => setTipo(e.target.value as Tipo)} aria-label="Filtrar por tipo">
                                <option value="todos">PJ e PF</option>
                                <option value="PJ">Pessoa jurídica</option>
                                <option value="PF">Pessoa física</option>
                            </select>
                            <select value={situacao} onChange={e => setSituacao(e.target.value as Situacao)} aria-label="Filtrar por situação">
                                <option value="todos">Ativos e inativos</option>
                                <option value="ativos">Só ativos</option>
                                <option value="inativos">Só inativos</option>
                            </select>
                        </div>

                        <div className="cadastro-resumo-filtro">
                            <span className="tabular-nums">
                                {temFiltro
                                    ? <>Mostrando <strong>{nf.format(filtrados.length)}</strong> de {nf.format(contadores.total)} clientes</>
                                    : <><strong>{nf.format(contadores.total)}</strong> clientes</>}
                                {incompleto && <> · {incompleto === 'semEndereco' ? 'só cadastros sem endereço' : 'só cadastros sem CNPJ/CPF'}</>}
                            </span>
                            {temFiltro && <Button variant="ghost" size="sm" onClick={limparFiltros}><X /> Limpar filtros</Button>}
                        </div>

                        <div className="cadastro-tabela-wrap">
                            <table className="cadastro-tabela">
                                <thead>
                                    <tr>
                                        <th>Cliente</th>
                                        <th>CNPJ/CPF</th>
                                        <th>Endereço</th>
                                        <th>Cidade/UF</th>
                                        <th>CEP</th>
                                        <th>Contato</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {carregando && <tr><td colSpan={6} className="cadastro-celula-msg"><Loader2 size={16} className="animate-spin" /> Carregando cadastro…</td></tr>}
                                    {!carregando && visiveis.length === 0 && (
                                        <tr><td colSpan={6} className="cadastro-celula-msg">Nenhum cliente encontrado com esses filtros.</td></tr>
                                    )}
                                    {!carregando && visiveis.map(c => {
                                        const endereco = enderecoLinha(c);
                                        const razao = c.nomeEmpresa && normalizar(c.nomeEmpresa) !== normalizar(c.nome) ? c.nomeEmpresa : null;
                                        return (
                                            <tr key={`${c.unidade}-${c.id}`} className={cn(!c.ativo && 'inativo')}>
                                                <td className="col-nome">
                                                    <div className="cadastro-nome">
                                                        {consolidado && <TagUnidade unidade={c.unidade} />}
                                                        <strong>{c.nome}</strong>
                                                        {!c.ativo && <span className="cadastro-badge">inativo</span>}
                                                    </div>
                                                    {razao && <small>{razao}</small>}
                                                </td>
                                                <td className="col-doc tabular-nums">
                                                    {c.documento || <span className="cadastro-falta">sem CNPJ/CPF</span>}
                                                </td>
                                                <td className="col-endereco">
                                                    {c.semEndereco && !endereco
                                                        ? <span className="cadastro-falta">sem endereço</span>
                                                        : <>{endereco || '—'}{c.semEndereco && <span className="cadastro-falta inline">incompleto</span>}</>}
                                                </td>
                                                <td className="col-cidade">{[c.cidade, c.uf].filter(Boolean).join('/') || '—'}</td>
                                                <td className="col-cep tabular-nums">{c.cep || <span className="text-subtle">—</span>}</td>
                                                <td className="col-contato">
                                                    {c.email && <a href={`mailto:${c.email}`}>{c.email}</a>}
                                                    {c.telefone && <span className="tabular-nums">{c.telefone}</span>}
                                                    {!c.email && !c.telefone && <span className="text-subtle">—</span>}
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>

                        {!carregando && filtrados.length > POR_PAGINA && (
                            <nav className="cadastro-paginacao" aria-label="Paginação">
                                <span className="tabular-nums">
                                    {nf.format((paginaAtual - 1) * POR_PAGINA + 1)}–{nf.format(Math.min(paginaAtual * POR_PAGINA, filtrados.length))} de {nf.format(filtrados.length)}
                                </span>
                                <div>
                                    <Button variant="outline" size="sm" onClick={() => setPagina(paginaAtual - 1)} disabled={paginaAtual <= 1}><ChevronLeft /> Anterior</Button>
                                    <span className="tabular-nums">Página {paginaAtual} de {totalPaginas}</span>
                                    <Button variant="outline" size="sm" onClick={() => setPagina(paginaAtual + 1)} disabled={paginaAtual >= totalPaginas}>Próxima <ChevronRight /></Button>
                                </div>
                            </nav>
                        )}
                    </section>
                )}
            </div>
        </TooltipProvider>
    );
}

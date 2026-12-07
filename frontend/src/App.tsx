import { useEffect, useState } from 'react';
import { BrowserRouter, Routes, Route, Navigate, NavLink, Outlet, useLocation } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext';
import { GlobalPeriodProvider } from './context/GlobalPeriodContext';
import { UnidadeProvider, useUnidade } from './context/UnidadeContext';
import { AvisoSoRio, UnidadeSelector } from './components/UnidadeSelector';
import { ProtectedRoute } from './components/ProtectedRoute';
import { Login } from './pages/Login';
import VistaoGeral from './pages/VistaoGeral';
import Inadimplencia from './pages/Inadimplencia';
import Importacao from './pages/Importacao';
import Despesas from './pages/Despesas';
import EvolucaoMensal from './pages/EvolucaoMensal';
import Configuracoes from './pages/Configuracoes';
import DocumentacaoKPIs from './pages/DocumentacaoKPIs';
import ApiContaAzul from './pages/ApiContaAzul';
import HistoricoImportacoes from './pages/HistoricoImportacoes';
import ResultadosDiretoria from './pages/ResultadosDiretoria';
import Indices from './pages/Indices';
import RelatorioAnual from './pages/RelatorioAnual';
import Clientes from './pages/Clientes';
import CadastroClientes from './pages/CadastroClientes';
import CustosLaboratorio from './pages/custos/CustosLaboratorio';
import {
    LayoutDashboard, AlertTriangle, TrendingDown,
    LogOut, UploadCloud, LineChart, Settings, BookOpen,
    PanelLeftClose, PanelLeftOpen, Plug, History, Presentation, Gauge, FileText, UsersRound, FlaskConical, Contact
} from 'lucide-react';
import './index.css';

const SIDEBAR_COLLAPSED_KEY = 'ca-bi:sidebar-collapsed';

const NAV_ITEMS = [
    { to: '/',              label: 'Visão Geral',      Icon: LayoutDashboard },
    { to: '/inadimplencia', label: 'Inadimplência',    Icon: AlertTriangle },
    { to: '/despesas',      label: 'Custos & Despesas',Icon: TrendingDown },
    { to: '/custos-lab',    label: 'Custeio Analítico',Icon: FlaskConical },
    { to: '/resultados',    label: 'Resultados (Diretoria)', Icon: Presentation },
    { to: '/indices',       label: 'Índices Gerenciais', Icon: Gauge },
    { to: '/relatorio',     label: 'Relatório Anual',   Icon: FileText },
    { to: '/clientes',      label: 'Clientes & Grupos', Icon: UsersRound },
    { to: '/cadastro-clientes', label: 'Cadastro de clientes', Icon: Contact },
    { to: '/evolucao',      label: 'Análise Avançada', Icon: LineChart },
    { to: '/api-conta-azul', label: 'API',              Icon: Plug },
    { to: '/importacao',    label: 'Importação CSV',   Icon: UploadCloud },
    { to: '/historico',     label: 'Histórico',        Icon: History },
    { to: '/configuracoes', label: 'Configurações',    Icon: Settings },
    { to: '/kpis',          label: 'Doc. KPIs',        Icon: BookOpen },
];

const PAGE_TITLES: Record<string, string> = {
    '/':               'Visão Geral',
    '/inadimplencia':  'Inadimplência',
    '/despesas':       'Custos & Despesas',
    '/custos-lab':     'Custeio Analítico (Laboratório)',
    '/resultados':     'Resultados (Diretoria)',
    '/indices':        'Índices Gerenciais',
    '/relatorio':      'Relatório Anual',
    '/clientes':       'Clientes & Grupos',
    '/cadastro-clientes': 'Cadastro de clientes',
    '/evolucao':       'Análise Avançada',
    '/api-conta-azul': 'Indicadores via API',
    '/importacao':     'Sincronização',
    '/historico':      'Histórico de Importações',
    '/configuracoes':  'Configurações',
    '/kpis':           'Documentação de KPIs',
};

// Telas cujos dados existem só para o Rio (não leem `unidade` no backend).
// O aviso aparece no topo da tela quando a unidade é SP ou Consolidado.
const AVISO_ROTA_SO_RIO: Record<string, { oQue: string; comSaoPaulo: string; comConsolidado: string }> = {
    '/custos-lab': {
        oQue: 'O custeio laboratorial',
        comSaoPaulo: 'O custeio laboratorial (Allims) está disponível só para o Rio de Janeiro. Os números abaixo são do Rio.',
        comConsolidado: 'No Consolidado, o custeio laboratorial (Allims) é só do Rio de Janeiro.',
    },
    '/historico': {
        oQue: 'O histórico de importações CSV',
        comSaoPaulo: 'A importação de CSV existe só para o Rio de Janeiro. O histórico abaixo é do Rio.',
        comConsolidado: 'A importação de CSV existe só para o Rio de Janeiro. O histórico abaixo é do Rio.',
    },
};

function MainLayout() {
    const { logout, user } = useAuth();
    const location = useLocation();
    const title = PAGE_TITLES[location.pathname] ?? 'Painel';
    const { unidade } = useUnidade();
    const avisoRota = AVISO_ROTA_SO_RIO[location.pathname];

    const [collapsed, setCollapsed] = useState(
        () => localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1'
    );

    useEffect(() => {
        localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0');
    }, [collapsed]);

    return (
        <div className={`dashboard-container${collapsed ? ' sidebar-collapsed' : ''}`}>
            <aside className="sidebar">
                <div className="logo">
                    <img src="/brand/logo_mattos.png" alt="Laboratório Mattos & Mattos" className="brand-logo-full" />
                    <img src="/favicon.ico" alt="Laboratório Mattos & Mattos" className="brand-logo-mark" />
                    <button
                        className="sidebar-toggle"
                        onClick={() => setCollapsed(c => !c)}
                        title={collapsed ? 'Expandir menu' : 'Recolher menu'}
                    >
                        {collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
                    </button>
                </div>
                <nav>
                    <ul>
                        {NAV_ITEMS.map(({ to, label, Icon }) => (
                            <li key={to}>
                                <NavLink
                                    to={to}
                                    end={to === '/'}
                                    className={({ isActive }) => isActive ? 'active' : ''}
                                    title={label}
                                >
                                    <Icon size={16} />
                                    <span>{label}</span>
                                </NavLink>
                            </li>
                        ))}
                        <li>
                            <a href="#" onClick={e => { e.preventDefault(); logout(); }} title="Sair">
                                <LogOut size={16} />
                                <span>Sair</span>
                            </a>
                        </li>
                    </ul>
                </nav>
            </aside>

            <main className="main-content">
                <header className="topbar">
                    <h1>{title}</h1>
                    <div className="topbar-actions">
                        <UnidadeSelector />
                        <div className="user-profile">
                            <span>{user?.name || user?.email?.split('@')[0] || 'Gestor'}</span>
                        </div>
                    </div>
                </header>
                <section className="content">
                    <GlobalPeriodProvider>
                        {avisoRota && <AvisoSoRio {...avisoRota} />}
                        {/* key: trocar a unidade remonta a tela e refaz todas as leituras
                            com o parâmetro novo; o período global fica preservado acima. */}
                        <Outlet key={unidade} />
                    </GlobalPeriodProvider>
                </section>
            </main>
        </div>
    );
}

function App() {
    return (
        <AuthProvider>
            <UnidadeProvider>
            <BrowserRouter>
                <Routes>
                    <Route path="/login" element={<Login />} />
                    <Route element={<ProtectedRoute />}>
                        <Route element={<MainLayout />}>
                            <Route path="/"             element={<VistaoGeral />} />
                            <Route path="/inadimplencia" element={<Inadimplencia />} />
                            <Route path="/importacao"   element={<Importacao />} />
                            <Route path="/historico"    element={<HistoricoImportacoes />} />
                            <Route path="/despesas"     element={<Despesas />} />
                            <Route path="/custos-lab"   element={<CustosLaboratorio />} />
                            <Route path="/resultados"   element={<ResultadosDiretoria />} />
                            <Route path="/indices"      element={<Indices />} />
                            <Route path="/relatorio"    element={<RelatorioAnual />} />
                            <Route path="/clientes"     element={<Clientes />} />
                            <Route path="/cadastro-clientes" element={<CadastroClientes />} />
                            <Route path="/evolucao"       element={<EvolucaoMensal />} />
                            <Route path="/api-conta-azul" element={<ApiContaAzul />} />
                            <Route path="/configuracoes" element={<Configuracoes />} />
                            <Route path="/kpis"          element={<DocumentacaoKPIs />} />
                            <Route path="*"              element={<Navigate to="/" replace />} />
                        </Route>
                    </Route>
                </Routes>
            </BrowserRouter>
            </UnidadeProvider>
        </AuthProvider>
    );
}

export default App;

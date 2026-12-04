import { Router, Request, Response } from 'express';
import axios from 'axios';
import { PrismaClient } from '@prisma/client';
import { authMiddleware } from '../middlewares/authMiddleware';
import { chavesToken, credenciaisApp, gravarTokens } from '../services/contaAzulSyncService';
import { ehUnidade, Unidade, unidadeDaQuery, UNIDADES } from '../utils/unidade';

const router = Router();
const prisma = new PrismaClient();

// Redirect configurável: em produção aponta para /api/oauth/callback do próprio domínio
// (fluxo automático). Em dev pode ser https://contaazul.com (fluxo manual com colar código).
// O mesmo REDIRECT_URI serve às duas unidades: a unidade viaja no `state`.
const REDIRECT_URI  = process.env.CONTA_AZUL_REDIRECT_URI || 'https://contaazul.com';
// Troca de código e renovação de token seguem em auth.contaazul.com/oauth2/token.
const AUTH_BASE     = 'https://auth.contaazul.com';
// Tela de login/autorização: desde 01/10/2026 o Conta Azul trocou
// auth.contaazul.com/login por login.contaazul.com/#/oauth/authorize (changelog
// oficial). O endereço antigo mostra "Login pages unavailable".
const AUTHORIZE_URL = 'https://login.contaazul.com/#/oauth/authorize';

// state = "<UNIDADE>.<aleatório>" (ex.: "SP.k3j9x2"). State sem prefixo
// reconhecido (links gerados antes desta versão) = RJ.
function montarState(unidade: Unidade): string {
    return `${unidade}.${Math.random().toString(36).substring(7)}`;
}

function unidadeDoState(state: unknown): Unidade {
    const prefixo = typeof state === 'string' ? state.split('.')[0] : '';
    return ehUnidade(prefixo) ? prefixo : 'RJ';
}

// Troca o authorization_code por tokens e salva no AppConfig, nas chaves da unidade
async function trocarCodePorTokens(code: string, unidade: Unidade): Promise<void> {
    const { clientId, clientSecret } = credenciaisApp(unidade);
    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const params = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
    });

    const tokenRes = await axios.post(`${AUTH_BASE}/oauth2/token`, params.toString(), {
        headers: {
            Authorization: `Basic ${basicAuth}`,
            'Content-Type': 'application/x-www-form-urlencoded',
        },
    });

    const { access_token, refresh_token } = tokenRes.data;
    await gravarTokens(unidade, access_token, refresh_token);
}

// GET /api/oauth/url?unidade=RJ|SP — gera a URL de autorização (padrão RJ)
router.get('/url', authMiddleware, (req: Request, res: Response) => {
    const unidade = unidadeDaQuery(req);
    const state = montarState(unidade);
    const params = new URLSearchParams({
        response_type: 'code',
        client_id: credenciaisApp(unidade).clientId,
        redirect_uri: REDIRECT_URI,
        state,
        scope: 'openid profile aws.cognito.signin.user.admin',
    });
    const url = `${AUTHORIZE_URL}?${params.toString()}`;
    // Indica ao frontend se o fluxo é automático (redirect para nosso domínio) ou manual
    const automatico = REDIRECT_URI.includes('/api/oauth/callback');
    res.json({ url, state, automatico, unidade });
});

// GET /api/oauth/callback — a Conta Azul redireciona pra cá após o login (fluxo automático).
// SEM authMiddleware: é uma navegação do navegador, não uma chamada autenticada.
router.get('/callback', async (req: Request, res: Response): Promise<void> => {
    const code = req.query.code as string | undefined;
    const unidade = unidadeDoState(req.query.state);
    // RJ mantém o redirect de antes (sem parâmetro novo).
    const sufixo = unidade === 'RJ' ? '' : `&unidade=${unidade}`;
    if (!code) {
        res.redirect(`/configuracoes?oauth=error&msg=sem_codigo${sufixo}`);
        return;
    }
    try {
        await trocarCodePorTokens(code, unidade);
        res.redirect(`/configuracoes?oauth=success${sufixo}`);
    } catch (err: any) {
        const msg = err.response?.data?.error || err.message || 'erro';
        res.redirect(`/configuracoes?oauth=error&msg=${encodeURIComponent(msg)}${sufixo}`);
    }
});

// POST /api/oauth/exchange — fluxo manual (colar código). Mantido como fallback.
// Unidade em body.unidade, ?unidade= ou no state colado junto; padrão RJ.
router.post('/exchange', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    const { code, unidade: unidadeBody, state } = req.body;
    if (!code) { res.status(400).json({ error: 'code é obrigatório' }); return; }
    const pedida = typeof unidadeBody === 'string' ? unidadeBody.trim().toUpperCase() : undefined;
    if (pedida !== undefined && !ehUnidade(pedida)) {
        res.status(400).json({ error: 'unidade inválida: use RJ ou SP' });
        return;
    }
    const unidade: Unidade = pedida ?? (req.query.unidade ? unidadeDaQuery(req) : unidadeDoState(state));
    try {
        await trocarCodePorTokens(code, unidade);
        res.json({ success: true, message: 'Conexão estabelecida com sucesso!', unidade });
    } catch (err: any) {
        const msg = err.response?.data?.error_description || err.response?.data?.error || err.message;
        res.status(400).json({ error: `Falha ao trocar o código: ${msg}` });
    }
});

// GET /api/oauth/status — verifica se há tokens salvos. Topo = RJ (formato
// de antes, que a tela de Configurações lê); `unidades` traz RJ e SP.
router.get('/status', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    const unidades: Record<string, { connected: boolean; updatedAt: Date | null }> = {};
    for (const u of UNIDADES) {
        try {
            const cfg = await prisma.appConfig.findUnique({ where: { key: chavesToken(u).access } });
            unidades[u] = { connected: !!cfg?.value, updatedAt: cfg?.updatedAt ?? null };
        } catch {
            unidades[u] = { connected: false, updatedAt: null };
        }
    }
    res.json({ ...unidades.RJ, unidades });
});

export default router;

import { Router, Request, Response } from 'express';
import { authMiddleware } from '../middlewares/authMiddleware';
import { runIncrementalSync, runFullSync, runCustomSync, getSyncStatus, getUltimoSyncOk } from '../services/contaAzulSyncService';
import { unidadeOpcionalDaQuery, UNIDADES } from '../utils/unidade';

// `?unidade=RJ|SP` sincroniza só aquela conta; sem o parâmetro, todas as
// conectadas (SP sem token é pulada) — em série, sob a mesma trava.

const router = Router();

// Status do sync em andamento (a UI faz polling nisso pra mostrar progresso/tempo
// estimado) + quando foi o ultimo sync bem-sucedido, para a Visao Geral avisar
// quando os dados estao velhos.
router.get('/sync/status', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    // `ultimoSync` segue sendo o do RJ (o que a Visão Geral atual lê).
    const porUnidade: Record<string, Awaited<ReturnType<typeof getUltimoSyncOk>>> = {};
    for (const u of UNIDADES) porUnidade[u] = await getUltimoSyncOk(u);
    res.json({ ...getSyncStatus(), ultimoSync: porUnidade.RJ, ultimoSyncPorUnidade: porUnidade });
});

// Incremental: últimos 60 dias + próximos 90 — rápido, para uso diário
router.post('/sync', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    const result = await runIncrementalSync(unidadeOpcionalDaQuery(req));
    res.status(result.success ? 200 : 500).json(result);
});

// Full: 2 anos completos — para carga inicial ou reprocessamento histórico
router.post('/sync/full', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    const result = await runFullSync(unidadeOpcionalDaQuery(req));
    res.status(result.success ? 200 : 500).json(result);
});

// Período específico: janela livre (ex.: reprocessar um mês após corrigir dados no Conta Azul)
router.post('/sync/custom', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    const { de, ate } = req.query;
    if (!de || !ate || typeof de !== 'string' || typeof ate !== 'string') {
        res.status(400).json({ success: false, message: 'Informe "de" e "ate" (YYYY-MM-DD).' });
        return;
    }
    if (de > ate) {
        res.status(400).json({ success: false, message: 'A data inicial não pode ser depois da data final.' });
        return;
    }
    const result = await runCustomSync(de, ate, unidadeOpcionalDaQuery(req));
    res.status(result.success ? 200 : 500).json(result);
});

export default router;

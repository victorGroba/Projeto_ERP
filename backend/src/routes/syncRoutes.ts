import { Router, Request, Response } from 'express';
import { authMiddleware } from '../middlewares/authMiddleware';
import { runIncrementalSync, runFullSync, runCustomSync, getSyncStatus, getUltimoSyncOk } from '../services/contaAzulSyncService';
import { unidadeOpcionalDaQuery, UNIDADES } from '../utils/unidade';
import { getHistoricoNfseStatus, iniciarHistoricoNfseApi } from '../services/nfseApiSyncService';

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

// Carga única do histórico de NFS-e da API (o sync de 2h só relê 75 dias), com o
// enriquecimento (bruto + itens da venda). Só SP: o RJ tem o CSV da prefeitura.
// Roda em segundo plano sob a trava dos syncs; acompanhar pelo /status.
router.post('/sync/nfse-historico', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    const unidade = unidadeOpcionalDaQuery(req) ?? 'SP';
    if (unidade !== 'SP') {
        res.status(400).json({ success: false, message: 'A carga do histórico de NFS-e da API é só para SP (o RJ usa o CSV da prefeitura).' });
        return;
    }
    const desde = typeof req.query.desde === 'string' && req.query.desde ? req.query.desde : '2025-01-01';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || Number.isNaN(Date.parse(desde)) || desde > new Date().toISOString().slice(0, 10)) {
        res.status(400).json({ success: false, message: 'Informe "desde" como YYYY-MM-DD, no passado.' });
        return;
    }
    const r = iniciarHistoricoNfseApi(unidade, desde);
    res.status(r.iniciado ? 202 : 409).json({ success: r.iniciado, message: r.message, ...getHistoricoNfseStatus() });
});

router.get('/sync/nfse-historico/status', authMiddleware, (_req: Request, res: Response): void => {
    res.json(getHistoricoNfseStatus());
});

export default router;

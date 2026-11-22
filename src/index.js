/**
 * src/index.js
 *
 * Punto de entrada HTTP para EventDriven-Knowledge-Graph.
 */

const crypto = require('crypto');
const express = require('express');
const { PORT, API_KEY, VAULT_PATH } = require('./core/env');
const { ensureVaultStructure } = require('./core/vaultFs');
const { sincronizarVaultIncremental, logResumenSync } = require('./modules/memory/memoryService');
const { iniciarInfraEventWatchers } = require('./modules/infra/infraWatcherService');
const {
    preInvocationController,
    syncTurnController,
    queryContextController,
    syncVaultController,
    statusMemoryController,
    searchVaultController,
    runBrainCycleController,
    infraEventController,
    listProspectiveController,
    resolveProspectiveController,
    evaluateLifecycleController
} = require('./modules/memory/memoryController');

ensureVaultStructure(VAULT_PATH);

const app = express();
app.use(express.json({ limit: '10mb' }));

/**
 * Comparación en tiempo constante usando digest SHA-256 para evitar leaks de longitud.
 */
function safeTokenMatch(provided, expected) {
    if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
    const h1 = crypto.createHash('sha256').update(provided, 'utf8').digest();
    const h2 = crypto.createHash('sha256').update(expected, 'utf8').digest();
    return crypto.timingSafeEqual(h1, h2);
}

function authGuard(req, res, next) {
    const activeKey = (process.env.API_KEY !== undefined ? process.env.API_KEY : API_KEY).trim();
    if (!activeKey) {
        return res.status(503).json({ error: 'Service misconfigured: API_KEY is required.' });
    }

    const clientKey = String(req.headers['x-arturo-key'] || req.headers['authorization'] || '');
    if (safeTokenMatch(clientKey, activeKey) || safeTokenMatch(clientKey, `Bearer ${activeKey}`)) {
        return next();
    }
    return res.status(401).json({ error: 'Unauthorized: Invalid API key.' });
}

app.get('/health', (req, res) => {
    res.status(200).json({ status: 'ok', service: 'EventDriven-Knowledge-Graph' });
});

app.post('/api/v1/memory/pre-invocation', authGuard, preInvocationController);
app.post('/api/v1/memory/sync-turn', authGuard, syncTurnController);
app.get('/api/v1/memory/context', authGuard, queryContextController);
app.post('/api/v1/memory/sync-vault', authGuard, syncVaultController);
app.post('/api/v1/memory/brain-cycle', authGuard, runBrainCycleController);
app.post('/api/v1/memory/infra-event', authGuard, infraEventController);
app.get('/api/v1/memory/status', authGuard, statusMemoryController);
app.get('/api/v1/memory/prospective', authGuard, listProspectiveController);
app.post('/api/v1/memory/prospective/:id/resolve', authGuard, resolveProspectiveController);
app.post('/api/v1/memory/lifecycle/evaluate', authGuard, evaluateLifecycleController);
app.post('/api/v1/memory/search', authGuard, searchVaultController);
app.get('/api/v1/memory/search', authGuard, searchVaultController);

if (require.main === module) {
    app.listen(PORT, () => {
        console.log(`\n======================================================`);
        console.log(`🧠 EventDriven-Knowledge-Graph active on port ${PORT}`);
        console.log(`📂 Active Vault: ${VAULT_PATH}`);
        console.log(`======================================================\n`);
        try {
            const { leerVaultRecursivo } = require('./core/vaultFs');
            const cognitiveStore = require('./modules/memory/cognitiveStore');
            const db = cognitiveStore.getCognitiveDb();
            const notas = leerVaultRecursivo(undefined, undefined, true);
            const bf = cognitiveStore.backfillFtsFromVault(db, notas);
            if (bf.inserted > 0) {
                console.log(`[CEREBRO:FTS5] Backfill arranque +${bf.inserted} notas (total=${bf.totalFts})`);
            }
        } catch (bfErr) {
            console.warn(`[CEREBRO:FTS5] Aviso en backfill inicial: ${bfErr.message}`);
        }
        iniciarInfraEventWatchers();
    });

    // Sincronización incremental autónoma silenciosa cada 45s (solo imprime si hay cambios reales)
    let isSyncRunning = false;
    setInterval(async () => {
        if (isSyncRunning) return;
        isSyncRunning = true;
        try {
            const res = await sincronizarVaultIncremental({ maxFilesPerRun: 50 });
            logResumenSync(res, 'auto');
        } catch (err) {
            console.warn(`[CEREBRO:SYNC_ERROR] ${err.message}`);
        } finally {
            isSyncRunning = false;
        }
    }, 45000);
}

app.authGuard = authGuard;
app.safeTokenMatch = safeTokenMatch;

module.exports = app;

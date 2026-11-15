/**
 * src/index.js
 *
 * Punto de entrada HTTP para EventDriven-Knowledge-Graph.
 */

const express = require('express');
const { PORT, API_KEY, VAULT_PATH } = require('./config/env');
const { ensureVaultStructure } = require('./services/vaultBootstrap');
const { sincronizarVaultIncremental } = require('./services/vaultIndexerService');
const { iniciarInfraEventWatchers } = require('./services/infraEventWatcherService');
const {
    preInvocationController,
    syncTurnController,
    queryContextController,
    syncVaultController,
    statusMemoryController,
    searchVaultController,
    runBrainCycleController,
    infraEventController
} = require('./controllers/memoryController');

ensureVaultStructure(VAULT_PATH);

const app = express();
app.use(express.json({ limit: '10mb' }));

function authGuard(req, res, next) {
    if (!API_KEY) return next();
    const clientKey = req.headers['x-arturo-key'] || req.headers['authorization'];
    if (!clientKey || clientKey === API_KEY || clientKey === `Bearer ${API_KEY}`) {
        return next();
    }
    return res.status(401).json({ error: 'Unauthorized: Invalid API key.' });
}

app.get('/health', (req, res) => {
    res.status(200).json({ status: 'ok', service: 'EventDriven-Knowledge-Graph', vault: VAULT_PATH });
});

app.post('/api/v1/memory/pre-invocation', authGuard, preInvocationController);
app.post('/api/v1/memory/sync-turn', authGuard, syncTurnController);
app.get('/api/v1/memory/context', authGuard, queryContextController);
app.post('/api/v1/memory/sync-vault', authGuard, syncVaultController);
app.post('/api/v1/memory/brain-cycle', authGuard, runBrainCycleController);
app.post('/api/v1/memory/infra-event', authGuard, infraEventController);
app.get('/api/v1/memory/status', authGuard, statusMemoryController);
app.post('/api/v1/memory/search', authGuard, searchVaultController);
app.get('/api/v1/memory/search', authGuard, searchVaultController);

if (require.main === module) {
    app.listen(PORT, () => {
        console.log(`\n======================================================`);
        console.log(`🧠 EventDriven-Knowledge-Graph active on port ${PORT}`);
        console.log(`📂 Active Vault: ${VAULT_PATH}`);
        console.log(`======================================================\n`);
        iniciarInfraEventWatchers();
    });

    // Sincronización incremental autónoma silenciosa cada 45s (solo imprime si hay cambios reales)
    let isSyncRunning = false;
    setInterval(async () => {
        if (isSyncRunning) return;
        isSyncRunning = true;
        try {
            const res = await sincronizarVaultIncremental({ maxFilesPerRun: 50 });
            if (res.processed_notes > 0 || res.deleted_notes > 0) {
                console.log(`[CEREBRO:SYNC] actualizadas=${res.processed_notes} (${res.chunks_indexed} chunks) | borradas=${res.deleted_notes} | total=${res.total_vault_notes} | ${res.elapsed_ms}ms`);
            }
        } catch (err) {
            console.warn(`[CEREBRO:SYNC_ERROR] ${err.message}`);
        } finally {
            isSyncRunning = false;
        }
    }, 45000);
}

module.exports = app;

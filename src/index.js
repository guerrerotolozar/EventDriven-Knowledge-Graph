/**
 * src/index.js
 *
 * Punto de entrada HTTP para EventDriven-Knowledge-Graph.
 */

const crypto = require('crypto');
const express = require('express');
const { PORT, API_KEY, VAULT_PATH } = require('./core/env');
const { ensureVaultStructure } = require('./core/vaultFs');
const { setGpuLock, isGpuLocked, getGpuLockState, liberarEmbeddingVram } = require('./core/vectorStore');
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
    evaluateLifecycleController,
    evolveProfileController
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
app.post('/api/v1/memory/profile/evolve', authGuard, evolveProfileController);
app.post('/api/v1/memory/search', authGuard, searchVaultController);
app.get('/api/v1/memory/search', authGuard, searchVaultController);
app.get('/api/v1/memory/gpu-lock', authGuard, (req, res) => {
    res.status(200).json({ status: 'ok', data: getGpuLockState() });
});
app.post('/api/v1/memory/gpu-lock', authGuard, (req, res) => {
    const prev = getGpuLockState();
    const locked = req.body?.locked === true;
    const owner = locked ? (req.body?.owner || 'external') : null;
    const ttlMs = Number(req.body?.ttl_ms || 3600000);
    const state = setGpuLock(owner, ttlMs);
    const changed = prev.locked !== state.locked || prev.owner !== state.owner;
    if (locked) {
        if (changed) {
            console.log(`[CEREBRO:GPU_LOCK] 🔒 Embeddings pausados por ${state.owner}`);
        }
        liberarEmbeddingVram().catch(() => {});
    } else if (changed) {
        console.log(`[CEREBRO:GPU_LOCK] 🔓 Embeddings reanudados`);
    }
    res.status(200).json({ status: 'ok', data: state });
});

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

    // Consultar estado de gpu_queue en Arturo-Api para no competir por VRAM durante tareas en cola o juegos
    const API_INTERNAL_URL = (process.env.API_INTERNAL_URL || 'http://api:3000').replace(/\/+$/, '');
    async function isApiGpuQueueBusy() {
        try {
            const headers = {};
            if (API_KEY) headers['x-arturo-key'] = API_KEY;
            const res = await fetch(`${API_INTERNAL_URL}/api/gpu/status`, {
                headers,
                signal: AbortSignal.timeout(1500)
            });
            if (!res.ok) return false;
            const data = await res.json();
            return data.status === 'BUSY'
                || (data.active_engine && data.active_engine !== 'idle')
                || (data.queue && (data.queue.running > 0 || data.queue.pending > 0));
        } catch {
            return false; // Si la API está reiniciando, no bloquear el sync local
        }
    }

    // Sincronización incremental autónoma silenciosa cada 45s (con backoff cuando Ollama está offline)
    let isSyncRunning = false;
    let syncOllamaOffline = false;
    let nextOfflineProbeAt = 0;
    setInterval(async () => {
        if (isSyncRunning || isGpuLocked()) return;
        if (syncOllamaOffline && Date.now() < nextOfflineProbeAt) return;
        if (await isApiGpuQueueBusy()) return;
        isSyncRunning = true;
        try {
            const res = await sincronizarVaultIncremental({ maxFilesPerRun: 50 });
            if (syncOllamaOffline) {
                syncOllamaOffline = false;
                nextOfflineProbeAt = 0;
                console.log('[CEREBRO:SYNC] Ollama nuevamente en línea — sincronización vectorial reanudada.');
            }
            logResumenSync(res, 'auto');
        } catch (err) {
            const msg = String(err?.message || '');
            if (/OLLAMA_OFFLINE|fetch failed|TimeoutError|AbortError|ECONNREFUSED|EHOSTUNREACH/i.test(msg)) {
                nextOfflineProbeAt = Date.now() + 180000;
                if (!syncOllamaOffline) {
                    syncOllamaOffline = true;
                    console.warn('[CEREBRO:SYNC] Ollama offline — sincronización vectorial en pausa (FTS5 activo; reintento automático cada 3 min).');
                }
            } else {
                console.warn(`[CEREBRO:SYNC_ERROR] ${msg}`);
            }
        } finally {
            isSyncRunning = false;
        }
    }, 45000);
}

app.authGuard = authGuard;
app.safeTokenMatch = safeTokenMatch;

module.exports = app;

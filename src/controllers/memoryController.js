/**
 * src/controllers/memoryController.js
 *
 * Thin Controller para:
 * - POST /api/v1/memory/sync-turn (COMMIT | UNDO determinista por step_id)
 * - GET  /api/v1/memory/context   (Time-Decay + Cruce de inspiración Media/)
 * - POST /api/v1/memory/sync-vault (Sincronización incremental de la Bóveda Markdown)
 * - GET  /api/v1/memory/status    (Estado de tablas en LanceDB)
 */

const fs = require('fs');
const path = require('path');
const { LANCEDB_PATH } = require('../config/env');
const { procesarCommit, procesarUndo } = require('../services/episodicMemoryService');
const { recuperarContextoHibrido } = require('../services/retrievalService');
const { sincronizarVaultIncremental } = require('../services/vaultIndexerService');
const { ejecutarCicloCerebro } = require('../services/brainDaemonService');
const { procesarEventoHostFeeder } = require('../services/infraEventWatcherService');
const {
    obtenerEstadisticas,
    obtenerMaxStepId,
    buscarEnVaultCompatible
} = require('../repositories/vectorRepository');

async function preInvocationController(req, res) {
    try {
        const body = req.body || {};
        const chatUuid = body.chat_uuid || body.conversationId;
        const projectName = body.project_name || 'Arturo';
        const maxStep = Number(body.max_step || 0);
        const invocationNum = Number(body.invocation_num || 1);
        const rawPrompt = String(body.prompt || '').trim();

        if (chatUuid && maxStep > 0) {
            const dbMaxStep = await obtenerMaxStepId(chatUuid);
            if (dbMaxStep > maxStep) {
                await procesarUndo({
                    chat_uuid: chatUuid,
                    rollback_step: maxStep,
                    project_name: projectName
                });
            }
        }

        const trivialRe = /^(continue|continuar|ok|okay|si|sí|dale|listo|gracias|hola(\s+como\s+(vas|estas|estás))?|buenas(\s+(tardes|noches|dias|días))?|todo\s+bien|perfecto)[?!.]*$/i;
        if (invocationNum > 1 || rawPrompt.length < 10 || trivialRe.test(rawPrompt)) {
            return res.status(200).json({ injectSteps: [] });
        }

        // Disparar en segundo plano en el servidor la sincronización incremental si han pasado > 3 min
        try {
            const cacheFile = path.join(LANCEDB_PATH, 'vault_substance_cache.json');
            let shouldSync = true;
            if (fs.existsSync(cacheFile)) {
                const ageMs = Date.now() - fs.statSync(cacheFile).mtimeMs;
                if (ageMs < 180000) shouldSync = false;
            }
            if (shouldSync) {
                setImmediate(() => {
                    sincronizarVaultIncremental({ maxFilesPerRun: 15 }).catch(err => {
                        console.warn(`[ASYNC_VAULT_SYNC] ${err.message}`);
                    });
                });
            }
        } catch {}

        const ctx = await recuperarContextoHibrido(rawPrompt, {
            topK: 5,
            excludeChatUuid: chatUuid
        });

        if (!ctx.formatted_prompt_block) {
            return res.status(200).json({ injectSteps: [] });
        }

        return res.status(200).json({
            injectSteps: [
                {
                    ephemeralMessage: ctx.formatted_prompt_block
                }
            ]
        });
    } catch (err) {
        console.error(`[PRE_INVOCATION_ERROR] ${err.message}`);
        return res.status(200).json({ injectSteps: [] });
    }
}

async function syncTurnController(req, res) {
    try {
        const body = req.body || {};
        const action = String(body.action || '').toUpperCase();
        const chat_uuid = body.chat_uuid || body.uuid;

        if (!action || !chat_uuid) {
            return res.status(400).json({
                error: 'Se requieren los campos "action" (COMMIT | UNDO) y "chat_uuid" (o "uuid").'
            });
        }

        if (action === 'COMMIT') {
            const payload = {
                chat_uuid,
                step_id: body.step_id,
                files_touched: body.files_touched || [],
                user_prompt: body.user_prompt || '',
                assistant_summary: body.assistant_summary || body.content || '',
                project_name: body.project_name || 'General',
                category: body.category || 'OPERACIONES',
                importance: body.importance ?? 0.65
            };
            const result = await procesarCommit(payload);
            console.log(`[CEREBRO:TURN] ${action} | proy=${payload.project_name} | step=${payload.step_id} | files=${(payload.files_touched || []).length}`);

            // Ejecutar el ciclo cerebral en segundo plano dentro del servidor Linux (0 bloqueo al cliente)
            if (body.trigger_brain_cycle !== false) {
                const candidatosRemotos = Array.isArray(body.candidates) ? body.candidates : null;
                setImmediate(() => {
                    ejecutarCicloCerebro({
                        maxVaultFiles: 15,
                        candidatosRemotos,
                        chatEspecifico: chat_uuid
                    }).catch(err => {
                        console.error(`[ASYNC_BRAIN_CYCLE] ${err.message}`);
                    });
                });
            }

            return res.status(200).json({ status: 'committed', data: result });
        }

        if (action === 'UNDO') {
            const rollback_step = body.rollback_step ?? body.step_id;
            const result = await procesarUndo({
                chat_uuid,
                rollback_step,
                project_name: body.project_name
            });
            console.log(`[CEREBRO:TURN] ${action} | proy=${body.project_name || 'General'} | step=${rollback_step} | files=0`);
            return res.status(200).json({ status: 'undone', data: result });
        }

        return res.status(400).json({ error: `Acción desconocida "${action}". Usa COMMIT o UNDO.` });
    } catch (err) {
        console.error(`[SYNC_TURN_ERROR] ${err.message}`);
        return res.status(500).json({ error: err.message });
    }
}

async function queryContextController(req, res) {
    try {
        const { query, top_k, media_threshold } = req.query;
        if (!query) {
            return res.status(400).json({ error: 'Se requiere el parámetro "query".' });
        }

        const topK = parseInt(top_k || '5', 10);
        const mediaThreshold = media_threshold ? parseFloat(media_threshold) : undefined;
        const result = await recuperarContextoHibrido(query, { topK, mediaThreshold });

        return res.status(200).json(result);
    } catch (err) {
        console.error(`[QUERY_CONTEXT_ERROR] ${err.message}`);
        return res.status(500).json({ error: err.message });
    }
}

async function syncVaultController(req, res) {
    try {
        const maxFilesPerRun = parseInt(req.body?.max_files || '50', 10);
        const result = await sincronizarVaultIncremental({ maxFilesPerRun });
        return res.status(200).json({ status: 'synced', data: result });
    } catch (err) {
        console.error(`[SYNC_VAULT_ERROR] ${err.message}`);
        return res.status(500).json({ error: err.message });
    }
}

async function statusMemoryController(req, res) {
    try {
        const stats = await obtenerEstadisticas();
        return res.status(200).json({ status: 'ok', data: stats });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
}

async function searchVaultController(req, res) {
    try {
        const query = req.body?.query || req.query?.q || req.query?.query || '';
        if (!query) {
            return res.status(400).json({ exito: false, error: 'Se requiere query' });
        }

        const topK = parseInt(req.body?.topK || req.query?.top_k || '5', 10);
        const opciones = req.body?.opciones || {
            excluirMedia: req.query?.excluirMedia === 'true',
            soloProyectos: req.query?.soloProyectos === 'true'
        };

        const resultados = await buscarEnVaultCompatible(query, {
            topK,
            excluirMedia: Boolean(opciones.excluirMedia),
            soloProyectos: Boolean(opciones.soloProyectos)
        });

        return res.status(200).json({ exito: true, query, resultados });
    } catch (err) {
        console.error(`[SEARCH_VAULT_ERROR] ${err.message}`);
        return res.status(500).json({ exito: false, error: err.message });
    }
}

async function runBrainCycleController(req, res) {
    try {
        const maxVaultFiles = parseInt(req.body?.max_files || '40', 10);
        const force = Boolean(req.body?.force ?? true);
        const result = await ejecutarCicloCerebro({ maxVaultFiles, force });
        return res.status(200).json(result);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
}

async function infraEventController(req, res) {
    try {
        const payload = req.body || {};
        const result = await procesarEventoHostFeeder(payload);
        return res.status(200).json({ status: 'ok', ...result });
    } catch (err) {
        console.error(`[INFRA_EVENT_ERROR] ${err.message}`);
        return res.status(500).json({ error: err.message });
    }
}

module.exports = {
    preInvocationController,
    syncTurnController,
    queryContextController,
    syncVaultController,
    statusMemoryController,
    searchVaultController,
    runBrainCycleController,
    infraEventController
};

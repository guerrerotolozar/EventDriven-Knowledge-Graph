/**
 * src/modules/memory/memoryController.js
 *
 * Controladores HTTP para el Micro-Monolito de Memoria y endpoints de Cerebro.
 */

const fs = require('fs');
const path = require('path');
const { LANCEDB_PATH, OLLAMA_EMBED_KEEP_ALIVE } = require('../../core/env');
const {
    obtenerEstadisticas,
    obtenerMaxStepId,
    buscarEnVaultCompatible,
    assertSafeChatUuid,
    isGpuLocked
} = require('../../core/vectorStore');
const {
    procesarCommit,
    procesarUndo,
    recuperarContextoHibrido,
    sincronizarVaultIncremental,
    evolveUserProfile,
    logResumenSync
} = require('./memoryService');
const { ejecutarCicloCerebro } = require('../reconciler/reconcilerService');
const { procesarEventoHostFeeder } = require('../infra/infraWatcherService');
const cognitiveStore = require('./cognitiveStore');
const {
    evaluarCicloVidaProyectos,
    resolveProjectDecision,
    consumeEphemeralLifecycleNotice
} = require('../reconciler/projectLifecycleService');
const {
    runVaultHealthCheck,
    getLastHealthReport,
    setLastHealthReport
} = require('../reconciler/vaultHealthService');

async function preInvocationController(req, res) {
    try {
        const body = req.body || {};
        const chatUuid = body.chat_uuid || body.conversationId;
        if (chatUuid) {
            try {
                assertSafeChatUuid(chatUuid);
            } catch {
                return res.status(400).json({ error: 'Formato de chat_uuid inválido.' });
            }
        }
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
        if (invocationNum > 1 || rawPrompt.length < 10 || trivialRe.test(rawPrompt) || isGpuLocked()) {
            return res.status(200).json({ injectSteps: [] });
        }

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

        const tRag = Date.now();
        const ctx = await recuperarContextoHibrido(rawPrompt, {
            topK: 5,
            excludeChatUuid: chatUuid,
            chatUuid,
            contextMode: body.context_mode || 'coding'
        });
        console.log(
            `[CEREBRO:RAG] pre-invocation | proy=${projectName} | ` +
            `memorias=${(ctx.memories || []).length} | media=${(ctx.media_suggestions || []).length} | ` +
            `keep_alive=${OLLAMA_EMBED_KEEP_ALIVE} | ${Date.now() - tRag}ms`
        );

        const injectSteps = [];
        if (ctx.formatted_prompt_block) {
            injectSteps.push({
                ephemeralMessage: ctx.formatted_prompt_block
            });
        }

        try {
            const db = cognitiveStore.getCognitiveDb();
            const lifecycleNotice = consumeEphemeralLifecycleNotice(db);
            if (lifecycleNotice) {
                injectSteps.push({
                    ephemeralMessage: lifecycleNotice
                });
            }
        } catch (lcNoticeErr) {
            console.warn(`[CEREBRO:LIFECYCLE_NOTICE] ${lcNoticeErr.message}`);
        }

        return res.status(200).json({ injectSteps });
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

        try {
            assertSafeChatUuid(chat_uuid);
        } catch {
            return res.status(400).json({ error: 'Formato de chat_uuid inválido.' });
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

            if (body.trigger_brain_cycle === true) {
                setImmediate(() => {
                    ejecutarCicloCerebro({
                        maxVaultFiles: 15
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
        const { query, top_k, media_threshold, allow_fts_fallback, context_mode } = req.query;
        if (!query) {
            return res.status(400).json({ error: 'Se requiere el parámetro "query".' });
        }

        const topK = parseInt(top_k || '5', 10);
        const mediaThreshold = media_threshold ? parseFloat(media_threshold) : undefined;
        const result = await recuperarContextoHibrido(query, {
            topK,
            mediaThreshold,
            contextMode: context_mode || 'all'
        });

        return res.status(200).json(result);
    } catch (err) {
        const isLocked = String(err.message || '').startsWith('GPU_LOCKED_BY_');
        const isOllamaOffline = /OLLAMA_OFFLINE|fetch failed|TimeoutError|ECONNREFUSED/i.test(String(err?.message || ''));
        if (isOllamaOffline || isLocked) {
            try {
                const db = cognitiveStore.getCognitiveDb();
                const topK = Math.min(5, Math.max(1, parseInt(req.query.top_k || '4', 10)));
                const ftsRows = cognitiveStore.searchFtsNotes(db, String(req.query.query || ''), topK);
                const memories = ftsRows.map((row) => ({
                    source: 'vault_fts5',
                    note_id: row.note_id,
                    title: row.title,
                    content: String(row.content || '').slice(0, 700)
                }));
                const formatted = memories.length > 0
                    ? '[MEMORIA ACTIVA DEL CEREBRO (FTS5 CPU — SOLO REFERENCIA)]:\n' +
                      memories.map((m) => `- [${m.title || m.note_id}]: ${m.content}`).join('\n')
                    : '';
                return res.status(200).json({
                    query: req.query.query,
                    memories,
                    media_suggestions: [],
                    formatted_prompt_block: formatted,
                    fallback_mode: 'fts5_cpu'
                });
            } catch (ftsErr) {
                console.warn(`[QUERY_CONTEXT_FTS_FALLBACK] ${ftsErr.message}`);
            }
        }
        if (!isLocked) console.error(`[QUERY_CONTEXT_ERROR] ${err.message}`);
        return res.status(isLocked ? 503 : 500).json({ error: err.message, locked: isLocked });
    }
}

async function syncVaultController(req, res) {
    try {
        const maxFilesPerRun = parseInt(req.body?.max_files || '50', 10);
        const result = await sincronizarVaultIncremental({ maxFilesPerRun });
        logResumenSync(result, 'manual');
        return res.status(200).json({ status: 'synced', data: result });
    } catch (err) {
        console.error(`[SYNC_VAULT_ERROR] ${err.message}`);
        return res.status(500).json({ error: err.message });
    }
}

async function statusMemoryController(req, res) {
    try {
        const stats = await obtenerEstadisticas();
        let vaultHealth = getLastHealthReport();
        if (vaultHealth === null) {
            vaultHealth = runVaultHealthCheck();
            setLastHealthReport(vaultHealth);
        }
        return res.status(200).json({ status: 'ok', data: stats, vault_health: vaultHealth });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
}

async function searchVaultController(req, res) {
    const query = req.body?.query || req.query?.q || req.query?.query || '';
    if (!query) {
        return res.status(400).json({ exito: false, error: 'Se requiere query' });
    }

    const topK = Math.max(1, parseInt(req.body?.topK || req.query?.top_k || req.query?.limit || '5', 10));
    const opciones = req.body?.opciones || {
        excluirMedia: req.query?.excluirMedia === 'true',
        soloProyectos: req.query?.soloProyectos === 'true'
    };

    try {
        const resultados = await buscarEnVaultCompatible(query, {
            topK,
            excluirMedia: Boolean(opciones.excluirMedia),
            soloProyectos: Boolean(opciones.soloProyectos)
        });

        return res.status(200).json({ exito: true, query, resultados });
    } catch (err) {
        const isLocked = String(err.message || '').startsWith('GPU_LOCKED_BY_');
        const isOllamaOffline = /OLLAMA_OFFLINE|fetch failed|TimeoutError|ECONNREFUSED/i.test(String(err?.message || ''));
        if (isLocked || isOllamaOffline) {
            try {
                const db = cognitiveStore.getCognitiveDb();
                let ftsRows = cognitiveStore.searchFtsNotes(db, String(query), Math.min(25, topK * 3));
                if (opciones.excluirMedia) {
                    ftsRows = ftsRows.filter(r => !/(^|\/)Media\//i.test(String(r.note_id || '')));
                }
                if (opciones.soloProyectos) {
                    ftsRows = ftsRows.filter(r => /(Proyectos|Finanzas|Infraestructura)\//i.test(String(r.note_id || '')));
                }
                const resultados = ftsRows.slice(0, topK).map((r) => {
                    const ruta = String(r.note_id || '');
                    const dist = Number((1 - Math.min(0.99, Number(r.fts_score || 0.5))).toFixed(4));
                    return {
                        id: ruta,
                        texto: String(r.content || '').slice(0, 900),
                        metadata: {
                            fuente: r.title || r.project_name || ruta,
                            ruta,
                            carpeta: ruta.split(/[/\\]/)[0] || 'raiz',
                            tags: 'fts5_cpu',
                            sincronizado: null
                        },
                        distancia: dist,
                        _distance: dist
                    };
                });
                return res.status(200).json({
                    exito: true,
                    query,
                    resultados,
                    fallback_mode: 'fts5_cpu',
                    reason: isLocked ? err.message : 'OLLAMA_OFFLINE'
                });
            } catch (ftsErr) {
                console.warn(`[SEARCH_VAULT_FTS_FALLBACK] ${ftsErr.message}`);
            }
        }
        if (!isLocked) console.error(`[SEARCH_VAULT_ERROR] ${err.message}`);
        return res.status(isLocked ? 503 : 500).json({ exito: false, locked: isLocked, error: err.message });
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

async function listProspectiveController(req, res) {
    try {
        const db = cognitiveStore.getCognitiveDb();
        const status = req.query?.status || null;
        const triggerType = req.query?.trigger_type || null;
        const limit = parseInt(req.query?.limit || '20', 10);
        const items = cognitiveStore.listProspectiveItems(db, { status, triggerType, limit });
        return res.status(200).json({ status: 'ok', count: items.length, items });
    } catch (err) {
        console.error(`[LIST_PROSPECTIVE_ERROR] ${err.message}`);
        return res.status(500).json({ error: err.message });
    }
}

async function resolveProspectiveController(req, res) {
    try {
        const id = parseInt(req.params?.id, 10);
        const decision = req.body?.decision;
        if (!Number.isFinite(id) || id <= 0) {
            return res.status(400).json({ error: 'Parámetro :id inválido.' });
        }
        if (!decision) {
            return res.status(400).json({
                error: 'Se requiere "decision" (approve_purge | keep_alive | extract_concepts_only).'
            });
        }
        const db = cognitiveStore.getCognitiveDb();
        const result = resolveProjectDecision(db, id, decision);
        return res.status(200).json({ status: 'resolved', data: result });
    } catch (err) {
        const statusCode = /no encontrado/i.test(err.message)
            ? 404
            : (/inválida|protección ontológica/i.test(err.message) ? 400 : 500);
        console.error(`[RESOLVE_PROSPECTIVE_ERROR] ${err.message}`);
        return res.status(statusCode).json({ error: err.message });
    }
}

async function evaluateLifecycleController(req, res) {
    try {
        const dryRun = Boolean(req.body?.dry_run ?? req.query?.dry_run === 'true');
        const db = cognitiveStore.getCognitiveDb();
        const result = await evaluarCicloVidaProyectos({ db, dryRun });
        return res.status(200).json({ status: 'ok', data: result });
    } catch (err) {
        console.error(`[EVALUATE_LIFECYCLE_ERROR] ${err.message}`);
        return res.status(500).json({ error: err.message });
    }
}

async function evolveProfileController(req, res) {
    try {
        const body = req.body || {};
        const result = await evolveUserProfile({
            action: body.action || 'upsert',
            category: body.category || 'workflow',
            trait: body.trait || '',
            removePattern: body.remove_pattern || ''
        });
        return res.status(200).json({ status: 'ok', data: result });
    } catch (err) {
        const code = /inválid|requiere|al menos/i.test(err.message) ? 400 : 500;
        console.error(`[EVOLVE_PROFILE_ERROR] ${err.message}`);
        return res.status(code).json({ error: err.message });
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
    infraEventController,
    listProspectiveController,
    resolveProspectiveController,
    evaluateLifecycleController,
    evolveProfileController
};

#!/usr/bin/env node
/**
 * src/mcp/server.js
 *
 * Servidor MCP (Model Context Protocol) sobre Stdio (JSON-RPC 2.0) — Cliente HTTP Puro.
 * Delega 100% de las operaciones al contenedor `Arturo-Cerebro` vía `CEREBRO_API_URL`,
 * sin ejecutar fallbacks locales sobre LanceDB en Windows.
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { VAULT_PATH, CEREBRO_API_URL, API_KEY } = require('../core/env');
const { readRetryQueue, drainRetryQueue } = require('../hooks/agyLifecycleHook');

const SANDBOX_APP_URI = 'ui://cerebro/sandbox.html';
const SANDBOX_CHAT_UUID = '00000000-0000-4000-8000-000000000000';
const SANDBOX_PROJECT_NAME = 'SandboxLab';
const SANDBOX_UI_META = {
    ui: {
        prefersBorder: true,
        csp: {
            resourceDomains: ['https://www.gstatic.com']
        }
    }
};

function stripRawVectors(ctx) {
    if (!ctx || typeof ctx !== 'object') return ctx;
    const cleanItem = (item) => {
        if (!item || typeof item !== 'object') return item;
        const { vector: _v, ...rest } = item;
        return rest;
    };
    return {
        ...ctx,
        memories: Array.isArray(ctx.memories) ? ctx.memories.map(cleanItem) : [],
        media_suggestions: Array.isArray(ctx.media_suggestions) ? ctx.media_suggestions.map(cleanItem) : []
    };
}

// Redirigir console.log a stderr para no contaminar el canal JSON-RPC en stdout
console.log = (...args) => process.stderr.write(args.join(' ') + '\n');

const TOOLS = [
    {
        name: 'memory_retrieve_context',
        description: 'Busca en la Memoria Episódica y en la Bóveda Markdown mediante recuperación híbrida determinista (Vector 4096d + FTS5 + RRF k=60), incluyendo el cruce automático con videos de Media/. Úsalo antes de iniciar o diseñar cambios en un proyecto.',
        inputSchema: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: 'Consulta técnica, nombre del proyecto o tarea actual.'
                },
                top_k: {
                    type: 'integer',
                    description: 'Cantidad máxima de recuerdos a recuperar (por defecto: 5).'
                }
            },
            required: ['query']
        }
    },
    {
        name: 'memory_sync_turn',
        description: 'Sincroniza determinísticamente un turno de Antigravity (COMMIT) o revierte el estado hasta un paso anterior (UNDO) usando chat_uuid y step_id, actualizando LanceDB y la bitácora Dataview en Obsidian.',
        inputSchema: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    enum: ['COMMIT', 'UNDO'],
                    description: 'COMMIT para guardar un hito/turno; UNDO para eliminar todos los pasos > step_id.'
                },
                chat_uuid: {
                    type: 'string',
                    description: 'UUID de la conversación actual de Antigravity.'
                },
                step_id: {
                    type: 'integer',
                    description: 'Paso técnico actual (para COMMIT) o paso al cual retroceder (para UNDO).'
                },
                project_name: {
                    type: 'string',
                    description: 'Nombre del proyecto activo en la bóveda (ej. EventDriven-Knowledge-Graph, CoreAPI).'
                },
                category: {
                    type: 'string',
                    enum: ['OPERACIONES', 'NUCLEO', 'VIDA'],
                    description: 'Categoría en la bóveda (por defecto: OPERACIONES).'
                },
                files_touched: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Lista de archivos creados o modificados en este turno.'
                },
                user_prompt: {
                    type: 'string',
                    description: 'Resumen de la solicitud del usuario.'
                },
                assistant_summary: {
                    type: 'string',
                    description: 'Resumen técnico de los cambios aplicados.'
                },
                importance: {
                    type: 'number',
                    description: 'Peso de importancia entre 0.1 y 1.0 (por defecto: 0.7).'
                }
            },
            required: ['action', 'chat_uuid', 'step_id']
        }
    },
    {
        name: 'memory_sync_vault',
        description: 'Sincroniza incrementalmente las notas .md nuevas o editadas de la Bóveda hacia LanceDB (excluyendo carpetas ignoradas como BotTrading).',
        inputSchema: {
            type: 'object',
            properties: {
                max_files: {
                    type: 'integer',
                    description: 'Máximo de archivos a vectorizar en esta corrida (por defecto: 30).'
                }
            }
        }
    },
    {
        name: 'memory_status',
        description: 'Devuelve las estadísticas actuales de LanceDB (hechos episódicos, chunks de bóveda y ruta activa).',
        inputSchema: {
            type: 'object',
            properties: {}
        }
    },
    {
        name: 'memory_run_brain_cycle',
        description: 'Ejecuta bajo demanda un ciclo de reconciliación del Cerebro (indexación incremental del Vault, catálogo de modelos y auditoría de herramientas).',
        inputSchema: {
            type: 'object',
            properties: {
                max_files: {
                    type: 'integer',
                    description: 'Máximo de notas de Bóveda a re-indexar en este ciclo (por defecto: 40).'
                },
                force_chats: {
                    type: 'boolean',
                    description: 'Forzar evaluación completa aunque el intervalo previo sea reciente (por defecto: true).'
                }
            }
        }
    },
    {
        name: 'memory_prospective_pending',
        description: 'Lista las revisiones prospectivas pendientes (ej. proyectos inactivos detectados por el motor de ciclo de vida) para que Ronald decida.',
        inputSchema: {
            type: 'object',
            properties: {
                status: {
                    type: 'string',
                    description: 'Filtro de estado (por defecto: "pending,notified").'
                },
                limit: {
                    type: 'integer',
                    description: 'Cantidad máxima de ítems a listar (por defecto: 10).'
                }
            }
        }
    },
    {
        name: 'memory_resolve_prospective',
        description: 'Resuelve un ítem prospectivo de proyecto inactivo aplicando la decisión de Ronald: keep_alive (duplica snooze), extract_concepts_only (genera guía en _Reportes) o approve_purge (soft-purge reversible en _Reportes/Archivo_Purgado).',
        inputSchema: {
            type: 'object',
            properties: {
                id: {
                    type: 'integer',
                    description: 'ID numérico del ítem prospectivo a resolver.'
                },
                decision: {
                    type: 'string',
                    enum: ['keep_alive', 'extract_concepts_only', 'approve_purge'],
                    description: 'Decisión aprobada por el usuario.'
                }
            },
            required: ['id', 'decision']
        }
    },
    {
        name: 'memory_evolve_profile',
        description: 'Evoluciona el Perfil Global Vivo de Ronald (`NUCLEO/04_Perfil_Ronald.md`) agregando, actualizando o retirando rasgos aprendidos de su flujo de trabajo (workflow, preferencias, herramientas) para que cualquier agente (Antigravity, OpenCode) los conozca automáticamente.',
        inputSchema: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    enum: ['upsert', 'remove', 'list'],
                    description: 'Acción sobre la sección auto-evolutiva del perfil (por defecto: upsert).'
                },
                category: {
                    type: 'string',
                    description: 'Categoría corta del rasgo (ej. workflow, estilo, arquitectura, herramientas).'
                },
                trait: {
                    type: 'string',
                    description: 'Regla o preferencia concisa aprendida del flujo de trabajo de Ronald.'
                },
                remove_pattern: {
                    type: 'string',
                    description: 'Subcadena para reemplazar (en upsert) o retirar (en remove) un rasgo obsoleto.'
                }
            }
        }
    },
    {
        name: 'memory_sandbox_lab',
        title: 'Cerebro Lab (Sandbox en Vivo)',
        description: 'Abre el Laboratorio interactivo del Cerebro (chat dentro del chat / panel lateral) para simular prompts en vivo, inspeccionar qué recuerdos e inyecciones (ephemeralMessage, Vector, FTS5, LinTS 7D) llegan desde Arturo-Cerebro y probar commits/rollbacks aislados.',
        inputSchema: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: 'Prompt o consulta inicial opcional para simular en el laboratorio.'
                },
                top_k: {
                    type: 'integer',
                    description: 'Cantidad máxima de recuerdos a inspeccionar (por defecto: 5).'
                }
            }
        },
        _meta: {
            ui: {
                resourceUri: SANDBOX_APP_URI,
                visibility: ['model', 'app']
            },
            'com.google.antigravity/ui': {
                entrypoints: [
                    { type: 'aux_pane', title: 'Cerebro Lab' },
                    { type: 'global', title: 'Cerebro Lab' }
                ]
            }
        }
    },
    {
        name: 'cerebro_lab_action',
        title: 'Acción interna del Laboratorio del Cerebro',
        description: 'Herramienta interna para la UI de Cerebro Lab (simular PreInvocation/RAG, probar COMMIT/UNDO en chat_uuid de sandbox o drenar cola local).',
        inputSchema: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    enum: ['snapshot', 'simulate', 'sandbox_commit', 'sandbox_reset', 'drain_queue']
                },
                query: { type: 'string' },
                top_k: { type: 'integer' },
                step_id: { type: 'integer' },
                user_prompt: { type: 'string' },
                assistant_summary: { type: 'string' },
                files_touched: { type: 'array', items: { type: 'string' } }
            }
        },
        _meta: {
            ui: {
                visibility: ['app']
            }
        }
    }
];

function sendJsonRpc(message) {
    process.stdout.write(JSON.stringify(message) + '\n');
}

async function fetchCerebro(method, endpoint, body = null, timeoutMs = 8000) {
    const headers = { 'Content-Type': 'application/json' };
    if (API_KEY) headers['x-arturo-key'] = API_KEY;

    const opts = {
        method,
        headers,
        signal: AbortSignal.timeout(timeoutMs)
    };
    if (body) opts.body = JSON.stringify(body);

    let res;
    try {
        res = await fetch(`${CEREBRO_API_URL}${endpoint}`, opts);
    } catch (err) {
        throw new Error(`Arturo-Cerebro inalcanzable (${CEREBRO_API_URL}${endpoint}): ${err.message}`);
    }
    if (!res.ok) {
        throw new Error(`HTTP ${res.status} en ${endpoint}`);
    }
    return await res.json();
}

async function buildLabSnapshot(query = '', topK = 5) {
    const effectiveQuery = String(query || 'memoria episodica lancedb hooks antigravity').trim();
    const k = Math.max(1, Math.min(10, Number(topK || 5)));

    const t0 = Date.now();
    const [statusRes, gpuRes, prospRes, preRes, ctxRes] = await Promise.all([
        fetchCerebro('GET', '/api/v1/memory/status').catch(err => ({ error: err.message })),
        fetchCerebro('GET', '/api/v1/memory/gpu-lock').catch(() => ({ data: { locked: false } })),
        fetchCerebro('GET', '/api/v1/memory/prospective?status=pending,notified&limit=5').catch(() => ({ count: 0, items: [] })),
        (async () => {
            const tp = Date.now();
            try {
                const data = await fetchCerebro('POST', '/api/v1/memory/pre-invocation', {
                    chat_uuid: SANDBOX_CHAT_UUID,
                    project_name: SANDBOX_PROJECT_NAME,
                    max_step: 0,
                    invocation_num: 1,
                    prompt: effectiveQuery
                });
                return { ms: Date.now() - tp, injectSteps: data.injectSteps || [] };
            } catch (err) {
                return { ms: Date.now() - tp, error: err.message, injectSteps: [] };
            }
        })(),
        (async () => {
            const tc = Date.now();
            try {
                const raw = await fetchCerebro('GET', `/api/v1/memory/context?query=${encodeURIComponent(effectiveQuery)}&top_k=${k}`);
                return { ms: Date.now() - tc, ...stripRawVectors(raw) };
            } catch (err) {
                return { ms: Date.now() - tc, error: err.message, memories: [], media_suggestions: [], formatted_prompt_block: '' };
            }
        })()
    ]);

    const retryItems = readRetryQueue();

    return {
        timestamp: new Date().toISOString(),
        total_ms: Date.now() - t0,
        api_url: CEREBRO_API_URL,
        vault_path: VAULT_PATH,
        sandbox_chat_uuid: SANDBOX_CHAT_UUID,
        status: statusRes.data || statusRes,
        gpu_lock: gpuRes.data || { locked: false },
        prospective: {
            count: prospRes.count || 0,
            items: prospRes.items || []
        },
        retry_queue: {
            count: retryItems.length,
            items: retryItems.slice(-10).map(it => ({
                queued_at: it.queued_at,
                chat_uuid: it.payload?.chat_uuid,
                project_name: it.payload?.project_name,
                step_id: it.payload?.step_id,
                files_touched: it.payload?.files_touched || [],
                user_prompt: String(it.payload?.user_prompt || '').slice(0, 120)
            }))
        },
        simulation: {
            query: effectiveQuery,
            top_k: k,
            pre_ms: preRes.ms,
            rag_ms: ctxRes.ms,
            inject_steps: preRes.injectSteps || [],
            formatted_prompt_block: ctxRes.formatted_prompt_block || '',
            memories: ctxRes.memories || [],
            media_suggestions: ctxRes.media_suggestions || []
        }
    };
}

async function handleToolCall(name, args = {}) {
    switch (name) {
        case 'memory_retrieve_context': {
            const q = encodeURIComponent(args.query || '');
            const topK = args.top_k || 5;
            const raw = await fetchCerebro('GET', `/api/v1/memory/context?query=${q}&top_k=${topK}`);
            const res = stripRawVectors(raw);
            return {
                content: [
                    {
                        type: 'text',
                        text: res.formatted_prompt_block || 'Sin recuerdos relevantes para esta consulta.'
                    }
                ],
                structuredContent: res
            };
        }
        case 'memory_sandbox_lab': {
            const snap = await buildLabSnapshot(args.query, args.top_k || 5);
            const memCount = snap.simulation?.memories?.length || 0;
            const epFacts = snap.status?.episodic_facts ?? '?';
            const vChunks = snap.status?.vault_chunks ?? '?';
            return {
                content: [
                    {
                        type: 'text',
                        text: `Cerebro Lab activo (${snap.api_url}) · Episódicos: ${epFacts} | Bóveda: ${vChunks} | Simulación "${snap.simulation.query}": ${memCount} recuerdos recuperados (${snap.simulation.rag_ms} ms).`
                    }
                ],
                structuredContent: snap
            };
        }
        case 'cerebro_lab_action': {
            const act = String(args.action || 'snapshot').toLowerCase();
            if (act === 'snapshot' || act === 'simulate') {
                const snap = await buildLabSnapshot(args.query, args.top_k || 5);
                return {
                    content: [{ type: 'text', text: 'OK' }],
                    structuredContent: snap
                };
            }
            if (act === 'sandbox_commit') {
                const stepId = Number(args.step_id || 1);
                const commitRes = await fetchCerebro('POST', '/api/v1/memory/sync-turn', {
                    action: 'COMMIT',
                    chat_uuid: SANDBOX_CHAT_UUID,
                    step_id: stepId,
                    project_name: SANDBOX_PROJECT_NAME,
                    category: 'OPERACIONES',
                    files_touched: Array.isArray(args.files_touched) ? args.files_touched : ['sandbox_lab_test.js'],
                    user_prompt: String(args.user_prompt || 'Prueba de memoria episódica desde Cerebro Lab').slice(0, 300),
                    assistant_summary: String(args.assistant_summary || 'Hito de prueba registrado en el chat_uuid aislado de laboratorio.').slice(0, 350),
                    importance: 0.85,
                    trigger_brain_cycle: false
                });
                const snap = await buildLabSnapshot(args.query || args.user_prompt, args.top_k || 5);
                return {
                    content: [{ type: 'text', text: JSON.stringify(commitRes) }],
                    structuredContent: { ...snap, last_action: { type: 'sandbox_commit', step_id: stepId, result: commitRes } }
                };
            }
            if (act === 'sandbox_reset') {
                const undoRes = await fetchCerebro('POST', '/api/v1/memory/sync-turn', {
                    action: 'UNDO',
                    chat_uuid: SANDBOX_CHAT_UUID,
                    step_id: 0,
                    project_name: SANDBOX_PROJECT_NAME
                });
                const snap = await buildLabSnapshot(args.query, args.top_k || 5);
                return {
                    content: [{ type: 'text', text: JSON.stringify(undoRes) }],
                    structuredContent: { ...snap, last_action: { type: 'sandbox_reset', result: undoRes } }
                };
            }
            if (act === 'drain_queue') {
                const drainRes = await drainRetryQueue({ maxBatch: 10, perItemTimeoutMs: 3000, totalBudgetMs: 10000 });
                const snap = await buildLabSnapshot(args.query, args.top_k || 5);
                return {
                    content: [{ type: 'text', text: JSON.stringify(drainRes) }],
                    structuredContent: { ...snap, last_action: { type: 'drain_queue', result: drainRes } }
                };
            }
            throw new Error(`Acción de laboratorio desconocida: ${act}`);
        }
        case 'memory_sync_turn': {
            const res = await fetchCerebro('POST', '/api/v1/memory/sync-turn', args);
            return {
                content: [{ type: 'text', text: JSON.stringify(res, null, 2) }]
            };
        }
        case 'memory_sync_vault': {
            const res = await fetchCerebro('POST', '/api/v1/memory/sync-vault', { max_files: args.max_files || 30 }, 30000);
            return {
                content: [{ type: 'text', text: JSON.stringify(res, null, 2) }]
            };
        }
        case 'memory_status': {
            const stats = await fetchCerebro('GET', '/api/v1/memory/status');
            return {
                content: [{ type: 'text', text: JSON.stringify({ vault_path: VAULT_PATH, ...stats }, null, 2) }]
            };
        }
        case 'memory_run_brain_cycle': {
            const res = await fetchCerebro('POST', '/api/v1/memory/brain-cycle', {
                max_files: args.max_files || 40,
                force: Boolean(args.force_chats ?? true)
            }, 60000);
            return {
                content: [{ type: 'text', text: JSON.stringify(res, null, 2) }]
            };
        }
        case 'memory_prospective_pending': {
            const st = encodeURIComponent(args.status || 'pending,notified');
            const lim = Number(args.limit || 10);
            const res = await fetchCerebro('GET', `/api/v1/memory/prospective?status=${st}&limit=${lim}`);
            return {
                content: [{ type: 'text', text: JSON.stringify(res, null, 2) }]
            };
        }
        case 'memory_resolve_prospective': {
            const itemId = parseInt(args.id, 10);
            const res = await fetchCerebro('POST', `/api/v1/memory/prospective/${itemId}/resolve`, {
                decision: args.decision
            }, 15000);
            return {
                content: [{ type: 'text', text: JSON.stringify(res, null, 2) }]
            };
        }
        case 'memory_evolve_profile': {
            const res = await fetchCerebro('POST', '/api/v1/memory/profile/evolve', {
                action: args.action || 'upsert',
                category: args.category || 'workflow',
                trait: args.trait || '',
                remove_pattern: args.remove_pattern || ''
            }, 15000);
            return {
                content: [{ type: 'text', text: JSON.stringify(res, null, 2) }]
            };
        }
        default:
            throw new Error(`Herramienta MCP desconocida: ${name}`);
    }
}

async function processRequest(req) {
    if (!req || typeof req !== 'object') return;
    const { id, method, params } = req;

    if (id === undefined || id === null) return;

    try {
        if (method === 'initialize') {
            return sendJsonRpc({
                jsonrpc: '2.0',
                id,
                result: {
                    protocolVersion: params?.protocolVersion || '2024-11-05',
                    capabilities: {
                        tools: {},
                        resources: {}
                    },
                    serverInfo: {
                        name: 'event-driven-knowledge-graph',
                        version: '1.1.0'
                    }
                }
            });
        }

        if (method === 'ping') {
            return sendJsonRpc({ jsonrpc: '2.0', id, result: {} });
        }

        if (method === 'resources/list') {
            return sendJsonRpc({
                jsonrpc: '2.0',
                id,
                result: {
                    resources: [
                        {
                            uri: SANDBOX_APP_URI,
                            name: 'Cerebro Lab Sandbox',
                            description: 'Laboratorio interactivo (chat dentro del chat) para inspeccionar PreInvocation, RAG Híbrido, LinTS 7D y memoria episódica en vivo.',
                            mimeType: 'text/html;profile=mcp-app',
                            _meta: SANDBOX_UI_META
                        }
                    ]
                }
            });
        }

        if (method === 'resources/read') {
            const uri = params?.uri;
            if (uri !== SANDBOX_APP_URI) {
                return sendJsonRpc({
                    jsonrpc: '2.0',
                    id,
                    error: { code: -32602, message: `Recurso desconocido: ${uri}` }
                });
            }
            const htmlPath = path.join(__dirname, 'sandboxApp.html');
            const htmlText = fs.readFileSync(htmlPath, 'utf8');
            return sendJsonRpc({
                jsonrpc: '2.0',
                id,
                result: {
                    contents: [
                        {
                            uri: SANDBOX_APP_URI,
                            mimeType: 'text/html;profile=mcp-app',
                            text: htmlText,
                            _meta: SANDBOX_UI_META
                        }
                    ]
                }
            });
        }

        if (method === 'tools/list') {
            return sendJsonRpc({
                jsonrpc: '2.0',
                id,
                result: { tools: TOOLS }
            });
        }

        if (method === 'tools/call') {
            const toolResult = await handleToolCall(params?.name, params?.arguments);
            return sendJsonRpc({
                jsonrpc: '2.0',
                id,
                result: toolResult
            });
        }

        sendJsonRpc({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` }
        });
    } catch (err) {
        sendJsonRpc({
            jsonrpc: '2.0',
            id,
            result: {
                isError: true,
                content: [{ type: 'text', text: `Error: ${err.message}` }]
            }
        });
    }
}

if (require.main === module) {
    const rl = readline.createInterface({
        input: process.stdin,
        terminal: false
    });

    rl.on('line', line => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
            const parsed = JSON.parse(trimmed);
            processRequest(parsed);
        } catch {
            // Ignorar entradas no JSON
        }
    });
}

module.exports = {
    TOOLS,
    SANDBOX_APP_URI,
    SANDBOX_CHAT_UUID,
    SANDBOX_PROJECT_NAME,
    stripRawVectors,
    buildLabSnapshot,
    handleToolCall,
    processRequest
};

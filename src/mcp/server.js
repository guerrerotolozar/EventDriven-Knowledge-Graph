#!/usr/bin/env node
/**
 * src/mcp/server.js
 *
 * Servidor MCP (Model Context Protocol) sobre Stdio (JSON-RPC 2.0) — Cliente HTTP Puro.
 * Delega 100% de las operaciones al contenedor `Arturo-Cerebro` en la Torre (100.103.230.95:3100),
 * sin ejecutar fallbacks locales sobre LanceDB en Windows.
 */

const readline = require('readline');
const { VAULT_PATH, CEREBRO_API_URL, API_KEY } = require('../core/env');

// Redirigir console.log a stderr para no contaminar el canal JSON-RPC en stdout
console.log = (...args) => process.stderr.write(args.join(' ') + '\n');

const TOOLS = [
    {
        name: 'memory_retrieve_context',
        description: 'Busca en la Memoria Episódica (con Time-Decay exponencial) y en la Bóveda Markdown, incluyendo el cruce automático con videos de Media/ (umbral >= 0.78). Úsalo antes de iniciar o diseñar cambios en un proyecto.',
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

async function handleToolCall(name, args = {}) {
    switch (name) {
        case 'memory_retrieve_context': {
            const q = encodeURIComponent(args.query || '');
            const topK = args.top_k || 5;
            const res = await fetchCerebro('GET', `/api/v1/memory/context?query=${q}&top_k=${topK}`);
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
                        tools: {}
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

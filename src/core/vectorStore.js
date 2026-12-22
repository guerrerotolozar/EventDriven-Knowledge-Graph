const OLLAMA_EMBED_TIMEOUT_MS = parseInt(process.env.OLLAMA_EMBED_TIMEOUT_MS || '2500', 10);
let ollamaOfflineUntil = 0;
function isOllamaOffline() { return Date.now() < ollamaOfflineUntil; }
/**
 * src/core/vectorStore.js
 *
 * Motor unificado de LanceDB para:
 * 1. Memoria Episódica (arturo_episodic): Turnos deterministas de Antigravity con soporte de Undo por step_id.
 * 2. Grafo de Bóveda (arturo_vault): Notas Markdown e inspiración de Media/ (Reels/Videos).
 * 3. Compactación periódica (`compactarTablasLanceDb`) para frenar el crecimiento excesivo de fragmentos.
 */

const fs = require('fs');
const path = require('path');
const {
    LANCEDB_PATH,
    OLLAMA_URL,
    OLLAMA_MODEL_EMBED,
    OLLAMA_EMBED_KEEP_ALIVE,
    OLLAMA_EMBED_NUM_GPU,
    IGNORED_VAULT_DIRS
} = require('./env');
const { inferCategoryFromPath } = require('./vaultFs');

const TABLE_EPISODIC = 'arturo_episodic';
const TABLE_VAULT = 'arturo_vault';
const SAFE_CHAT_UUID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const ALLOWED_CATEGORIES = new Set(['OPERACIONES', 'NUCLEO', 'VIDA', 'MEDIA_INSPIRATION']);

function quoteSqlLiteral(val) {
    const s = String(val ?? '');
    if (/[\x00-\x1f\x7f]/.test(s)) {
        throw new Error('Control characters rejected in LanceDB predicate');
    }
    return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

function assertSafeChatUuid(chatUuid) {
    const clean = String(chatUuid ?? '').trim();
    if (!SAFE_CHAT_UUID_RE.test(clean)) {
        throw new Error('Invalid chat_uuid format');
    }
    return clean;
}

function assertSafeStepId(stepVal) {
    const num = Number(stepVal);
    if (!Number.isSafeInteger(num)) {
        throw new Error('step_id must be a safe integer');
    }
    return num;
}

function assertSafeCategory(category) {
    const clean = String(category ?? '').trim();
    if (!ALLOWED_CATEGORIES.has(clean)) {
        throw new Error('Invalid category filter');
    }
    return clean;
}

let dbInstance = null;
let lastCompactAt = 0;
let pendingCompactionWrites = 0;
let gpuLockedBy = null;
let gpuLockExpiresAt = 0;

function setGpuLock(owner, ttlMs = 3600000) {
    if (owner) {
        gpuLockedBy = String(owner);
        gpuLockExpiresAt = Date.now() + Math.max(5000, Number(ttlMs) || 3600000);
    } else {
        gpuLockedBy = null;
        gpuLockExpiresAt = 0;
    }
    return getGpuLockState();
}

function isGpuLocked() {
    if (!gpuLockedBy) return false;
    if (Date.now() >= gpuLockExpiresAt) {
        gpuLockedBy = null;
        gpuLockExpiresAt = 0;
        return false;
    }
    return true;
}

function buildEmbedOptions() {
    return Number.isFinite(OLLAMA_EMBED_NUM_GPU) ? { num_gpu: OLLAMA_EMBED_NUM_GPU } : undefined;
}

function getGpuLockState() {
    const locked = isGpuLocked();
    return {
        locked,
        owner: locked ? gpuLockedBy : null,
        expires_at: locked ? new Date(gpuLockExpiresAt).toISOString() : null
    };
}

function getPendingCompactionWrites() {
    return pendingCompactionWrites;
}

async function getDb() {
    if (!dbInstance) {
        if (!fs.existsSync(LANCEDB_PATH)) {
            fs.mkdirSync(LANCEDB_PATH, { recursive: true });
        }
        const lancedb = await import('@lancedb/lancedb');
        dbInstance = await lancedb.connect(LANCEDB_PATH);
    }
    return dbInstance;
}

function parseKeepAlive(val) {
    if (val === 0 || val === '0') return 0;
    const str = String(val ?? '20s').trim();
    const num = Number(str);
    return Number.isFinite(num) ? num : (str || '20s');
}

/**
 * Libera inmediatamente el modelo de embeddings de VRAM (keep_alive: 0) al terminar un lote de indexación.
 */
async function liberarEmbeddingVram() {
    const urlEmbed = OLLAMA_URL.replace(/\/api\/generate\/?$/, '/api/embed');
    try {
        const res = await fetch(urlEmbed, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: OLLAMA_MODEL_EMBED,
                input: '',
                keep_alive: 0
            }),
            signal: AbortSignal.timeout(8000)
        });
        return res.ok;
    } catch {
        return false;
    }
}

const embedInFlight = new Map();
const embedShortCache = new Map(); // TTL 60s para evitar recalcular el mismo query en Promise.all

/**
 * Genera el vector de embedding vía Ollama (/api/embeddings) con reintento ante fallos transitorios de red.
 */
async function generarEmbedding(texto, retries = 3) {
    if (isGpuLocked()) {
        throw new Error(`GPU_LOCKED_BY_${gpuLockedBy}`);
    }
    if (Date.now() < ollamaOfflineUntil) {
        throw new Error('OLLAMA_OFFLINE');
    }
    const cleanText = String(texto || '').trim().substring(0, 3000);
    if (!cleanText) throw new Error('Texto vacío para generarEmbedding');

    const cached = embedShortCache.get(cleanText);
    if (cached && (Date.now() - cached.ts) < 60000) {
        return cached.vec;
    }
    if (embedInFlight.has(cleanText)) {
        return embedInFlight.get(cleanText);
    }

    const urlEmbed = OLLAMA_URL.replace(/\/api\/generate\/?$/, '/api/embeddings');
    const keepAlive = parseKeepAlive(OLLAMA_EMBED_KEEP_ALIVE);
    const work = (async () => {
        for (let attempt = 1; attempt <= retries; attempt++) {
            try {
                const payload = {
                    model: OLLAMA_MODEL_EMBED,
                    prompt: cleanText,
                    keep_alive: keepAlive
                };
                const embedOpts = buildEmbedOptions();
                if (embedOpts) payload.options = embedOpts;

                const response = await fetch(urlEmbed, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                    signal: AbortSignal.timeout(OLLAMA_EMBED_TIMEOUT_MS)
                });

                if (!response.ok) {
                    throw new Error(`Error HTTP ${response.status} al generar embedding con ${OLLAMA_MODEL_EMBED}`);
                }

                const data = await response.json();
                if (!data.embedding || !Array.isArray(data.embedding)) {
                    throw new Error('Respuesta de Ollama no contiene un vector embedding válido');
                }
                if (embedShortCache.size >= 20) {
                    embedShortCache.delete(embedShortCache.keys().next().value);
                }
                embedShortCache.set(cleanText, { vec: data.embedding, ts: Date.now() });
                return data.embedding;
            } catch (err) {
                const msg = String(err?.message || '');
                const isOffline = err?.name === 'TimeoutError' || err?.name === 'AbortError' || /fetch failed|ECONNREFUSED|EHOSTUNREACH|ENOTFOUND/i.test(msg);
                if (isOffline) {
                    ollamaOfflineUntil = Date.now() + 60000;
                    throw new Error('OLLAMA_OFFLINE');
                }
                if (attempt === retries) throw err;
                await new Promise(r => setTimeout(r, 1500 * attempt));
            }
        }
    })();

    embedInFlight.set(cleanText, work);
    try {
        return await work;
    } finally {
        embedInFlight.delete(cleanText);
    }
}

/**
 * Genera embeddings en lote usando el endpoint /api/embed de Ollama
 * con fallback individual y reintentos automáticos.
 */
async function generarEmbeddingsBatch(textos, retries = 3) {
    if (isGpuLocked()) {
        throw new Error(`GPU_LOCKED_BY_${gpuLockedBy}`);
    }
    const cleanTexts = textos.map(t => String(t || '').trim().substring(0, 3000));
    const urlBatch = OLLAMA_URL.replace(/\/api\/generate\/?$/, '/api/embed');
    const keepAlive = parseKeepAlive(OLLAMA_EMBED_KEEP_ALIVE);

    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            const payload = {
                model: OLLAMA_MODEL_EMBED,
                input: cleanTexts,
                keep_alive: keepAlive
            };
            const embedOpts = buildEmbedOptions();
            if (embedOpts) payload.options = embedOpts;

            const response = await fetch(urlBatch, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(OLLAMA_EMBED_TIMEOUT_MS * 2)
            });

            if (response.ok) {
                const data = await response.json();
                if (Array.isArray(data.embeddings) && data.embeddings.length === cleanTexts.length) {
                    return data.embeddings;
                }
            }
        } catch (err) {
            if (attempt === retries) {
                const out = [];
                for (const txt of cleanTexts) {
                    out.push(await generarEmbedding(txt, retries));
                }
                return out;
            }
            await new Promise(r => setTimeout(r, 1500 * attempt));
        }
    }

    const out = [];
    for (const txt of cleanTexts) {
        out.push(await generarEmbedding(txt, retries));
    }
    return out;
}

async function openEpisodicTable() {
    const db = await getDb();
    const names = await db.tableNames();
    if (names.includes(TABLE_EPISODIC)) {
        return await db.openTable(TABLE_EPISODIC);
    }
    return null;
}

async function openVaultTable() {
    const db = await getDb();
    const names = await db.tableNames();
    if (names.includes(TABLE_VAULT)) {
        return await db.openTable(TABLE_VAULT);
    }
    return null;
}

/**
 * Verifica que la dimensión vectorial de la tabla coincida con la del modelo activo.
 */
async function ensureCompatibleTable(db, tableName, expectedDim) {
    const names = await db.tableNames();
    if (!names.includes(tableName)) return null;

    const table = await db.openTable(tableName);
    try {
        const sample = await table.query().limit(1).toArray();
        if (sample && sample.length > 0 && sample[0].vector) {
            const currentDim = sample[0].vector.length;
            if (currentDim !== expectedDim) {
                console.log(`[LanceDB] Cambio de dimensión detectado en ${tableName} (${currentDim} -> ${expectedDim}). Recreando tabla...`);
                await db.dropTable(tableName);
                return null;
            }
        }
    } catch {
        await db.dropTable(tableName);
        return null;
    }
    return table;
}

/**
 * Inserta un hecho atómico en la tabla arturo_episodic.
 */
async function insertarHechoEpisodico(hecho) {
    const db = await getDb();
    const safeUuid = assertSafeChatUuid(hecho.chat_uuid);
    const safeStep = assertSafeStepId(hecho.step_id);
    const vector = hecho.vector || await generarEmbedding(hecho.fact_text);

    const record = {
        id: String(hecho.id),
        vector,
        fact_text: String(hecho.fact_text).substring(0, 3000),
        category: String(hecho.category || 'OPERACIONES'),
        project_name: String(hecho.project_name || 'General'),
        chat_uuid: safeUuid,
        step_id: safeStep,
        created_at: String(hecho.created_at || new Date().toISOString()),
        importance: Number(hecho.importance ?? 0.6),
        files_touched: String(hecho.files_touched || '')
    };

    const table = await ensureCompatibleTable(db, TABLE_EPISODIC, vector.length);
    if (table) {
        await table.delete(`chat_uuid = ${quoteSqlLiteral(record.chat_uuid)} AND step_id = ${safeStep}`);
        await table.add([record]);
    } else {
        await db.createTable(TABLE_EPISODIC, [record]);
    }

    pendingCompactionWrites++;
    return record;
}

/**
 * Obtiene el step_id máximo registrado para un chat_uuid.
 */
async function obtenerMaxStepId(chat_uuid) {
    const table = await openEpisodicTable();
    if (!table) return -1;

    try {
        const safeUuid = assertSafeChatUuid(chat_uuid);
        const rows = await table
            .query()
            .where(`chat_uuid = ${quoteSqlLiteral(safeUuid)}`)
            .select(['step_id'])
            .limit(100000)
            .toArray();

        if (!rows || rows.length === 0) return -1;
        return Math.max(...rows.map(r => Number(r.step_id)));
    } catch {
        return -1;
    }
}

/**
 * Ejecuta el Undo determinista en LanceDB: DELETE WHERE chat_uuid = X AND step_id > rollback_step.
 */
async function revertirPorStepId(chat_uuid, rollback_step) {
    const table = await openEpisodicTable();
    if (!table) return { deletedCount: 0 };

    const safeUuid = assertSafeChatUuid(chat_uuid);
    const stepNum = assertSafeStepId(rollback_step);
    const condition = `chat_uuid = ${quoteSqlLiteral(safeUuid)} AND step_id > ${stepNum}`;

    const beforeRows = await table.query().where(condition).select(['id', 'project_name', 'step_id']).limit(100000).toArray();
    if (beforeRows.length > 0) {
        await table.delete(condition);
        pendingCompactionWrites++;
    }

    const projectsAffected = Array.from(new Set(beforeRows.map(r => r.project_name).filter(Boolean)));
    return {
        deletedCount: beforeRows.length,
        projectsAffected
    };
}

/**
 * Lista los hechos almacenados en la tabla episódica ordenados cronológicamente.
 */
async function listarHechosEpisodicos({ limit = 10000 } = {}) {
    const table = await openEpisodicTable();
    if (!table) return [];
    try {
        const rows = await table.query().limit(limit).toArray();
        return (rows || []).sort((a, b) => {
            const ta = new Date(a.created_at || 0).getTime() || 0;
            const tb = new Date(b.created_at || 0).getTime() || 0;
            if (ta !== tb) return ta - tb;
            return Number(a.step_id || 0) - Number(b.step_id || 0);
        });
    } catch {
        return [];
    }
}

/**
 * Inserta o actualiza chunks de archivos Markdown de la bóveda en arturo_vault.
 */
async function upsertChunksVault(chunks) {
    if (!chunks || chunks.length === 0) return 0;
    const db = await getDb();
    const allHaveVectors = chunks.every(c => (Array.isArray(c.vector) || ArrayBuffer.isView(c.vector)) && c.vector.length > 0);
    const vectors = allHaveVectors
        ? chunks.map(c => Array.from(c.vector))
        : await generarEmbeddingsBatch(chunks.map(c => c.fact_text));
    const registros = [];

    for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const vector = vectors[i];
        registros.push({
            id: String(chunk.id),
            vector,
            fact_text: String(chunk.fact_text).substring(0, 2500),
            category: String(chunk.category || 'OPERACIONES'),
            project_name: String(chunk.project_name || ''),
            chat_uuid: 'VAULT_STATIC',
            step_id: 0,
            created_at: String(chunk.created_at || new Date().toISOString()),
            importance: Number(chunk.importance ?? 0.7),
            files_touched: String(chunk.file_path || ''),
            file_mtime: Number(chunk.file_mtime || 0)
        });
    }

    const table = await ensureCompatibleTable(db, TABLE_VAULT, registros[0].vector.length);
    if (table) {
        const rutasUnicas = Array.from(new Set(registros.map(r => r.files_touched).filter(Boolean)));
        for (const ruta of rutasUnicas) {
            await table.delete(`files_touched = ${quoteSqlLiteral(ruta)}`);
        }
        await table.add(registros);
    } else {
        await db.createTable(TABLE_VAULT, registros);
    }

    pendingCompactionWrites++;
    return registros.length;
}

/**
 * Elimina chunks de una nota específica en arturo_vault antes de re-indexarla.
 */
async function eliminarChunksPorRutaVault(relPath) {
    const table = await openVaultTable();
    if (!table) return;
    await table.delete(`files_touched = ${quoteSqlLiteral(relPath)}`);
    pendingCompactionWrites++;
}

/**
 * Obtiene el mapa de { file_path -> file_mtime } actualmente indexado en arturo_vault.
 */
async function obtenerMapaMtimeVault() {
    const mapa = new Map();
    try {
        const table = await openVaultTable();
        if (!table) return mapa;

        const rows = await table.query().select(['files_touched', 'file_mtime']).limit(100000).toArray();
        for (const r of rows) {
            if (r.files_touched) {
                mapa.set(r.files_touched, Number(r.file_mtime || 0));
            }
        }
    } catch {
        // Tabla vacía o sin inicializar
    }
    return mapa;
}

function isIgnoredPath(rutaStr) {
    if (!rutaStr) return false;
    const norm = String(rutaStr).replace(/\\/g, '/');
    if (norm.includes('Bitacora_Ordenes_OasisStore')) return true;
    const parts = norm.split('/');
    return parts.some(p => IGNORED_VAULT_DIRS.includes(p));
}

/**
 * Búsqueda vectorial unificada sobre arturo_episodic y arturo_vault.
 */
async function buscarVectorialUnificado(queryEmbedding, { limit = 15, categoryFilter = null, excludeMedia = false, excludeChatUuid = null } = {}) {
    const candidatos = [];

    const episodicTable = await openEpisodicTable();
    if (episodicTable) {
        try {
            let search = episodicTable.vectorSearch(queryEmbedding).distanceType('cosine');
            const whereClauses = [];
            if (categoryFilter) {
                whereClauses.push(`category = ${quoteSqlLiteral(assertSafeCategory(categoryFilter))}`);
            } else if (excludeMedia) {
                whereClauses.push(`category != 'MEDIA_INSPIRATION' AND files_touched NOT LIKE 'Media/%' AND files_touched NOT LIKE '%/Media/%'`);
            }
            if (excludeChatUuid) {
                whereClauses.push(`chat_uuid != ${quoteSqlLiteral(assertSafeChatUuid(excludeChatUuid))}`);
            }
            if (whereClauses.length > 0) {
                search = search.where(whereClauses.join(' AND '));
            }
            const rows = await search.limit(limit).toArray();
            for (const r of rows) {
                if (isIgnoredPath(r.files_touched)) continue;
                const dist = Number(r._distance ?? 1);
                candidatos.push({
                    id: r.id,
                    source_table: 'episodic',
                    fact_text: r.fact_text,
                    category: r.category,
                    project_name: r.project_name,
                    chat_uuid: r.chat_uuid,
                    step_id: r.step_id,
                    created_at: r.created_at,
                    importance: Number(r.importance ?? 0.6),
                    files_touched: r.files_touched,
                    distance: dist,
                    similarity: Math.max(0, Math.min(1, 1 - dist)),
                    vector: r.vector ? new Float32Array(r.vector) : null
                });
            }
        } catch (err) {
            console.warn(`[VECTOR_SEARCH] Aviso en tabla episodic: ${err.message}`);
        }
    }

    const vaultTable = await openVaultTable();
    if (vaultTable) {
        try {
            let search = vaultTable.vectorSearch(queryEmbedding).distanceType('cosine');
            if (categoryFilter) {
                search = search.where(`category = ${quoteSqlLiteral(assertSafeCategory(categoryFilter))}`);
            } else if (excludeMedia) {
                search = search.where(`category != 'MEDIA_INSPIRATION' AND files_touched NOT LIKE 'Media/%' AND files_touched NOT LIKE '%/Media/%'`);
            }
            const rows = await search.limit(limit).toArray();
            for (const r of rows) {
                if (isIgnoredPath(r.files_touched)) continue;
                const dist = Number(r._distance ?? 1);
                candidatos.push({
                    id: r.id,
                    source_table: 'vault',
                    fact_text: r.fact_text,
                    category: r.category,
                    project_name: r.project_name,
                    chat_uuid: r.chat_uuid,
                    step_id: r.step_id,
                    created_at: r.created_at,
                    importance: Number(r.importance ?? 0.7),
                    files_touched: r.files_touched,
                    distance: dist,
                    similarity: Math.max(0, Math.min(1, 1 - dist)),
                    vector: r.vector ? new Float32Array(r.vector) : null
                });
            }
        } catch (err) {
            console.warn(`[VECTOR_SEARCH] Aviso en tabla vault: ${err.message}`);
        }
    }

    candidatos.sort((a, b) => b.similarity - a.similarity);
    return candidatos;
}

/**
 * Búsqueda vectorial en arturo_vault devolviendo el contrato compatible con Arturo-Api.
 */
async function buscarEnVaultCompatible(query, { topK = 5, excluirMedia = false, soloProyectos = false } = {}) {
    const vaultTable = await openVaultTable();
    if (!vaultTable) return [];

    const queryEmbedding = await generarEmbedding(query);
    let search = vaultTable.vectorSearch(queryEmbedding).distanceType('cosine');

    const clausulas = [];
    if (excluirMedia) {
        clausulas.push(`category != 'MEDIA_INSPIRATION' AND files_touched NOT LIKE 'Media/%' AND files_touched NOT LIKE '%/Media/%'`);
    }
    if (soloProyectos) {
        clausulas.push(`(files_touched LIKE '%Proyectos/%' OR files_touched LIKE '%Finanzas/%' OR files_touched LIKE '%Infraestructura/%')`);
    }
    if (clausulas.length > 0) {
        search = search.where(clausulas.join(' AND '));
    }

    const rows = await search.limit(Math.max(1, Number(topK || 5))).toArray();

    return rows.filter(r => !isIgnoredPath(r.files_touched)).map(r => {
        const dist = Number(r._distance ?? 0);
        const ruta = r.files_touched || '';
        return {
            id: r.id,
            texto: r.fact_text,
            metadata: {
                fuente: r.project_name || path.basename(ruta, '.md'),
                ruta,
                carpeta: ruta.split(/[/\\]/)[0] || 'raiz',
                tags: r.category || '',
                sincronizado: r.created_at
            },
            distancia: dist,
            _distance: dist
        };
    });
}

/**
 * Estadísticas generales del motor vectorial.
 */
async function obtenerEstadisticas() {
    const episodicTable = await openEpisodicTable();
    const vaultTable = await openVaultTable();

    const episodicCount = episodicTable ? await episodicTable.countRows() : 0;
    const vaultCount = vaultTable ? await vaultTable.countRows() : 0;

    return {
        lancedb_path: LANCEDB_PATH,
        episodic_facts: episodicCount,
        vault_chunks: vaultCount
    };
}

/**
 * Compacta periódicamente las tablas de LanceDB para limpiar versiones y fragmentos antiguos.
 */
async function compactarTablasLanceDb({ force = false } = {}) {
    if (!force && (Date.now() - lastCompactAt) < 30 * 60 * 1000) {
        return { skipped: true };
    }
    const results = {};
    for (const [name, getter] of [[TABLE_EPISODIC, openEpisodicTable], [TABLE_VAULT, openVaultTable]]) {
        try {
            const tbl = await getter();
            if (tbl && typeof tbl.optimize === 'function') {
                const cutoff = new Date(Date.now() - 60 * 60 * 1000);
                await tbl.optimize({ cleanupOlderThan: cutoff });
                results[name] = 'optimized';
            }
        } catch (err) {
            results[name] = `skip:${err.message}`;
        }
    }
    lastCompactAt = Date.now();
    pendingCompactionWrites = 0;
    return results;
}

module.exports = {
    isOllamaOffline,
    generarEmbedding,
    liberarEmbeddingVram,
    setGpuLock,
    isGpuLocked,
    getGpuLockState,
    insertarHechoEpisodico,
    obtenerMaxStepId,
    revertirPorStepId,
    listarHechosEpisodicos,
    upsertChunksVault,
    eliminarChunksPorRutaVault,
    obtenerMapaMtimeVault,
    buscarVectorialUnificado,
    buscarEnVaultCompatible,
    obtenerEstadisticas,
    compactarTablasLanceDb,
    getPendingCompactionWrites,
    isIgnoredPath,
    inferCategoryFromPath,
    quoteSqlLiteral,
    assertSafeChatUuid,
    assertSafeStepId,
    assertSafeCategory
};

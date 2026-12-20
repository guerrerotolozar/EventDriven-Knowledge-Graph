/**
 * src/modules/memory/retrievalEngine.js
 *
 * Motor determinista de selección de contexto (sin estado, sin aprendizaje online).
 * Reemplaza al gate LinTS: una consulta produce siempre el mismo resultado sobre los mismos datos.
 *
 * Diseño (validado con JUDGE_3 #5/#6, JUDGE_4 #6, JUDGE_1 #5/#10 y calibración empírica):
 *  - Dos carriles segregados (JUDGE_4 #6): conocimiento factual (Bóveda) y memoria episódica (chats).
 *  - Compuerta de relevancia ANTES de fusionar (RRF solo ordena, no sabe abstenerse):
 *      · Bóveda:   coseno(consulta con instrucción, chunk) >= MIN_COS_VAULT
 *                  O cobertura léxica del título/alias >= LEX_TITLE_COVERAGE.
 *      · Episodios: coseno >= MIN_COS_EPISODIC (precisión sobre recall: inyectar ruido cuesta más).
 *  - Fusión por rangos recíprocos, k = 60 (Cormack et al. 2009), jamás suma de escalas crudas.
 *  - FTS5 aporta ranking y la rama de coincidencia exacta; nunca decide por sí solo con tokens sueltos.
 *
 * Calibración (qwen3-embedding:8b 4096d, consulta con prefijo Instruct, documentos crudos):
 *  - Bóveda:   positivos reales min 0.541 vs negativos max 0.371 -> τ = 0.46 (punto medio, meseta 0.40-0.50).
 *  - Episodios: anotación manual de 40 prompts reales; la relevancia cambia entre 0.586 (ruido) y 0.607 -> τ = 0.60.
 *  Recalibrar con `scripts/calibrateRetrieval.js` si cambia el modelo de embeddings.
 */

const RETRIEVAL_CONFIG = Object.freeze({
    RRF_K: 60,
    MIN_COS_VAULT: 0.46,
    MIN_COS_EPISODIC: 0.60,
    LEX_TITLE_COVERAGE: 0.5,
    MAX_EPISODIC_PER_CHAT: 1,
    MAX_EPISODIC_AGE_DAYS: 21,
    EPISODIC_IMMORTAL_IMPORTANCE: 0.9,
    MAX_QUERY_CHARS: 2800,
    QUERY_INSTRUCTION: 'Given a search query about a personal technical knowledge base, retrieve the relevant notes'
});

function fold(s) {
    return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

/**
 * Qwen3-Embedding es instruction-aware: solo la CONSULTA lleva instrucción; los documentos van crudos.
 */
function buildQueryForEmbedding(query) {
    const q = String(query || '').trim().slice(0, RETRIEVAL_CONFIG.MAX_QUERY_CHARS);
    return `Instruct: ${RETRIEVAL_CONFIG.QUERY_INSTRUCTION}\nQuery:${q}`;
}

/** Extrae los tokens de contenido ya sanitizados ("a" OR "b") de la consulta FTS5. */
function tokensFromFtsQuery(ftsQuery) {
    return (String(ftsQuery || '').match(/"([^"]+)"/g) || []).map(t => fold(t.replace(/"/g, '')));
}

/** Fracción de tokens de contenido de la consulta presentes en título + aliases de la nota. */
function lexicalTitleCoverage(queryTokens, title, aliases) {
    if (!Array.isArray(queryTokens) || queryTokens.length === 0) return 0;
    // Vocabulario del título: forma completa con "_" (sm_120, Parseo_Notificaciones) y sus partes sueltas.
    const text = `${fold(title)} ${fold(aliases)}`;
    const bag = new Set([
        ...text.split(/[^a-z0-9_]+/),
        ...text.split(/[^a-z0-9]+/)
    ].filter(t => t.length >= 2));
    const hit = queryTokens.filter(t => bag.has(t)).length;
    return hit / queryTokens.length;
}

/** Aporte RRF de un retriever: 1 / (k + rango), con rango 1-indexado. */
function rrfContribution(rank, k = RETRIEVAL_CONFIG.RRF_K) {
    return Number.isInteger(rank) && rank >= 1 ? 1 / (k + rank) : 0;
}

function stripFrontmatter(text) {
    return String(text || '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
}

function ageHours(createdAt, nowMs) {
    const t = Date.parse(createdAt);
    if (Number.isNaN(t)) return 0;
    return Number(Math.max(0, (nowMs - t) / 3600000).toFixed(2));
}

function vaultNoteId(c) {
    return c.files_touched || c.project_name || c.id;
}

function isVidaNote(noteId) {
    return String(noteId || '').replace(/\\/g, '/').startsWith('VIDA/');
}

function stripVector(c) {
    const { vector: _v, ...rest } = c;
    return rest;
}

/**
 * @param {object} p
 * @param {Array} p.vaultVector     Candidatos vectoriales de arturo_vault (ordenados por similitud desc).
 * @param {Array} p.episodicVector  Candidatos vectoriales de arturo_episodic (ordenados por similitud desc).
 * @param {Array} p.ftsRows         Filas de FTS5 en orden de bm25 (mejor primero): {note_id,title,aliases,content,fts_rank}.
 * @param {string[]} p.queryTokens  Tokens de contenido de la consulta.
 * @param {number} p.maxTotal       Máximo de memorias a devolver.
 * @param {boolean} p.excludeVida   Excluir VIDA/ (modo coding sin mención personal).
 */
function selectContext({
    vaultVector = [],
    episodicVector = [],
    ftsRows = [],
    queryTokens = [],
    maxTotal = 5,
    excludeVida = false,
    nowMs = Date.now()
} = {}) {
    const cfg = RETRIEVAL_CONFIG;
    const debug = {
        thresholds: { vault: cfg.MIN_COS_VAULT, episodic: cfg.MIN_COS_EPISODIC, lex_coverage: cfg.LEX_TITLE_COVERAGE, rrf_k: cfg.RRF_K },
        vault_vector_in: vaultVector.length, vault_vector_gated: 0,
        fts_in: ftsRows.length, lexical_admitted: 0,
        episodic_vector_in: episodicVector.length, episodic_gated: 0,
        episodic_lapsed: 0
    };
    if (!Number.isFinite(maxTotal) || maxTotal < 1) return { memories: [], debug };

    // ---- Carril 1: conocimiento factual (Bóveda) ----
    const vaultByNote = new Map();
    for (const c of vaultVector) {
        if (c.similarity < cfg.MIN_COS_VAULT) continue;
        const id = vaultNoteId(c);
        if (excludeVida && isVidaNote(id)) continue;
        const prev = vaultByNote.get(id);
        if (!prev || c.similarity > prev.similarity) vaultByNote.set(id, c);
    }
    const vecOrdered = [...vaultByNote.entries()].sort((a, b) => b[1].similarity - a[1].similarity);
    debug.vault_vector_gated = vecOrdered.length;

    const vault = new Map();
    vecOrdered.forEach(([id, c], i) => {
        vault.set(id, { id, base: c, similarity: c.similarity, vecRank: i + 1, ftsRank: null, lexical: false });
    });

    ftsRows.forEach((row, i) => {
        const id = row.note_id;
        if (excludeVida && isVidaNote(id)) return;
        const ftsRank = i + 1;
        const existing = vault.get(id);
        if (existing) {
            existing.ftsRank = ftsRank;
            return;
        }
        const coverage = lexicalTitleCoverage(queryTokens, row.title, row.aliases);
        if (coverage >= cfg.LEX_TITLE_COVERAGE) {
            debug.lexical_admitted++;
            vault.set(id, { id, base: null, row, similarity: 0, vecRank: null, ftsRank, lexical: true });
        }
    });

    const vaultLane = [...vault.values()].map(e => ({
        ...e,
        rrf: rrfContribution(e.vecRank) + rrfContribution(e.ftsRank)
    })).sort((a, b) => (b.rrf - a.rrf) || (b.similarity - a.similarity) || String(a.id).localeCompare(String(b.id)));

    // ---- Carril 2: memoria episódica (chats) ----
    const episodicByChat = new Map();
    for (const c of episodicVector) {
        if (c.similarity < cfg.MIN_COS_EPISODIC) continue;
        const createdMs = c.created_at ? Date.parse(c.created_at) : NaN;
        if (!Number.isNaN(createdMs)) {
            const ageDays = ageHours(c.created_at, nowMs) / 24;
            if (ageDays > cfg.MAX_EPISODIC_AGE_DAYS && Number(c.importance ?? 0) < cfg.EPISODIC_IMMORTAL_IMPORTANCE) {
                debug.episodic_lapsed++;
                continue;
            }
        }
        const key = c.chat_uuid || c.id;
        const prev = episodicByChat.get(key);
        if (!prev || c.similarity > prev.similarity) episodicByChat.set(key, c);
    }
    const episodicLane = [...episodicByChat.values()]
        .sort((a, b) => b.similarity - a.similarity)
        .map((c, i) => ({ c, rrf: rrfContribution(i + 1) }));
    debug.episodic_gated = episodicLane.length;

    // ---- Composición: los episodios son memoria de menor confianza, con cupo acotado ----
    const episodicCap = Math.max(1, Math.floor(maxTotal / 2));
    const episodes = episodicLane.slice(0, episodicCap);
    const vaultSlots = Math.max(0, maxTotal - episodes.length);

    const memories = [];
    for (const e of vaultLane.slice(0, vaultSlots)) {
        const matchType = e.lexical ? 'lexical' : (e.ftsRank ? 'both' : 'semantic');
        const src = e.lexical ? e.row : e.base;
        const factText = e.lexical
            ? stripFrontmatter(e.row.content).slice(0, 1200)
            : e.base.fact_text;
        const meta = e.lexical ? {} : stripVector(e.base);
        memories.push({
            ...meta,
            id: e.lexical ? e.id : e.base.id,
            note_id: e.id,
            source_table: 'vault',
            lane: 'vault',
            fact_text: factText,
            category: e.lexical ? 'OPERACIONES' : e.base.category,
            project_name: (e.lexical ? e.row.project_name : e.base.project_name) || '',
            files_touched: e.lexical ? e.id : e.base.files_touched,
            chat_uuid: e.lexical ? 'VAULT_STATIC' : e.base.chat_uuid,
            created_at: e.lexical ? new Date(nowMs).toISOString() : e.base.created_at,
            similarity: e.similarity,
            base_cos: e.similarity,
            match_type: matchType,
            vecRank: e.vecRank,
            ftsRank: e.ftsRank,
            rrf_score: e.rrf,
            age_hours: e.lexical ? 0 : ageHours(e.base.created_at, nowMs),
            aliases: src && src.aliases ? src.aliases : ''
        });
    }
    for (const { c, rrf } of episodes) {
        memories.push({
            ...stripVector(c),
            note_id: `episodic::${c.id}`,
            source_table: 'episodic',
            lane: 'episodic',
            base_cos: c.similarity,
            match_type: 'semantic',
            vecRank: null,
            ftsRank: null,
            rrf_score: rrf,
            age_hours: ageHours(c.created_at, nowMs)
        });
    }
    return { memories, debug };
}

module.exports = {
    RETRIEVAL_CONFIG,
    buildQueryForEmbedding,
    tokensFromFtsQuery,
    lexicalTitleCoverage,
    rrfContribution,
    stripFrontmatter,
    selectContext
};

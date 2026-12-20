const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { LANCEDB_PATH } = require('../../core/env');
const linTS = require('./linTS');

const DEFAULT_DB_PATH = process.env.COGNITIVE_DB_PATH
    ? path.resolve(process.env.COGNITIVE_DB_PATH)
    : path.join(path.dirname(path.resolve(LANCEDB_PATH || './lancedb')), 'cognitive.db');

const MAX_EMBEDDING_CACHE = 256;
const DEFAULT_TTL_SEC = 45 * 60; // 2700s (45 min)
const P0_RESET_MIGRATION_KEY = 'migration_p0_lints_reset_v1';
const P2_PURGE_AUTOCLI_FTS_KEY = 'migration_p2_purge_autocli_fts_v1';

/**
 * Determina si una nota Markdown debe quedar excluida de índices de recuperación (LanceDB y FTS5):
 * - frontmatter `vectorizar: false`
 * - frontmatter `origen: auto_cli`
 * - fichas CLI stub autogeneradas por toolLifecycleService.js
 */
function isExcludedFromSearchIndex(content) {
    const raw = String(content || '');
    if (!raw) return false;
    const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (fmMatch) {
        const fm = fmMatch[1];
        if (/^vectorizar:\s*false\b/m.test(fm)) return true;
        if (/^origen:\s*auto_cli\b/m.test(fm)) return true;
    }
    if (/Herramienta detectada en el servidor:|herramienta operativa detectada autom[aá]ticamente en/i.test(raw)) {
        return true;
    }
    return false;
}

const dbConnections = new Map();
const embeddingLruCache = new Map(); // note_id -> Float32Array
const txDepthMap = new WeakMap();
let savepointSeq = 0;

function resolveDbPath(dbPath) {
    return path.resolve(dbPath || DEFAULT_DB_PATH);
}

/**
 * Ejecuta una función dentro de una transacción BEGIN IMMEDIATE / COMMIT / ROLLBACK,
 * con soporte reentrante mediante SAVEPOINT si ya hay una transacción activa en la conexión.
 */
function runInTransaction(db, fn) {
    const depth = txDepthMap.get(db) || 0;
    if (depth === 0) {
        db.exec('BEGIN IMMEDIATE;');
        txDepthMap.set(db, 1);
        try {
            const result = fn();
            db.exec('COMMIT;');
            return result;
        } catch (err) {
            try {
                db.exec('ROLLBACK;');
            } catch {
                // Ignorar error secundario en rollback
            }
            throw err;
        } finally {
            txDepthMap.set(db, 0);
        }
    }

    const sp = `sp_cog_${++savepointSeq}`;
    db.exec(`SAVEPOINT ${sp};`);
    txDepthMap.set(db, depth + 1);
    try {
        const result = fn();
        db.exec(`RELEASE SAVEPOINT ${sp};`);
        return result;
    } catch (err) {
        try {
            db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
            db.exec(`RELEASE SAVEPOINT ${sp};`);
        } catch {
            // Ignorar error secundario en rollback de savepoint
        }
        throw err;
    } finally {
        txDepthMap.set(db, depth);
    }
}

function initSchema(db) {
    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
        PRAGMA foreign_keys = ON;

        CREATE TABLE IF NOT EXISTS access_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            note_id TEXT NOT NULL,
            chat_uuid TEXT,
            ts INTEGER NOT NULL,
            source TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_access_note_ts ON access_log(note_id, ts DESC);
        CREATE INDEX IF NOT EXISTS idx_access_chat_ts ON access_log(chat_uuid, ts DESC);

        CREATE TABLE IF NOT EXISTS hebbian_edges (
            src_id TEXT NOT NULL,
            dst_id TEXT NOT NULL,
            weight REAL NOT NULL DEFAULT 0.0,
            last_ts INTEGER NOT NULL,
            PRIMARY KEY (src_id, dst_id)
        );
        CREATE INDEX IF NOT EXISTS idx_hebb_dst ON hebbian_edges(dst_id);

        CREATE TABLE IF NOT EXISTS note_reputation (
            note_id TEXT PRIMARY KEY,
            pos REAL NOT NULL DEFAULT 1.0,
            neg REAL NOT NULL DEFAULT 1.0,
            last_ts INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS note_metadata (
            note_id TEXT PRIMARY KEY,
            aliases TEXT NOT NULL DEFAULT '',
            note_role TEXT NOT NULL DEFAULT 'specific_technical',
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS cognitive_meta (
            key TEXT PRIMARY KEY,
            value TEXT
        );

        CREATE TABLE IF NOT EXISTS lints_model (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            dim INTEGER NOT NULL,
            a_json TEXT NOT NULL,
            b_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS injection_ledger (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            turn_id TEXT NOT NULL,
            chat_uuid TEXT NOT NULL,
            note_id TEXT NOT NULL,
            was_injected INTEGER NOT NULL,
            features_json TEXT NOT NULL,
            r_hat REAL NOT NULL,
            base_cos REAL NOT NULL,
            ts INTEGER NOT NULL,
            reward REAL,
            resolved_ts INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_ledger_chat_pending ON injection_ledger(chat_uuid, resolved_ts, ts);

        CREATE TABLE IF NOT EXISTS prospective_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            chat_uuid TEXT,
            trigger_type TEXT NOT NULL,
            trigger_pattern TEXT NOT NULL,
            payload TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            created_at INTEGER NOT NULL,
            fired_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_prospective_type_pattern ON prospective_items(trigger_type, trigger_pattern, status);

        CREATE TABLE IF NOT EXISTS emerging_topics (
            topic_id TEXT PRIMARY KEY,
            slug TEXT NOT NULL,
            title TEXT NOT NULL,
            keywords_json TEXT NOT NULL,
            centroid_blob BLOB,
            turn_count INTEGER NOT NULL DEFAULT 1,
            chat_uuids_json TEXT NOT NULL DEFAULT '[]',
            facts_json TEXT NOT NULL DEFAULT '[]',
            status TEXT NOT NULL DEFAULT 'incubating',
            draft_note_id TEXT,
            promoted_note_id TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_emerging_status_ts ON emerging_topics(status, updated_at DESC);
    `);

    // Auto-migración de note_metadata para columnas de ciclo de vida de proyectos
    const metaCols = db.prepare('PRAGMA table_info(note_metadata)').all().map(c => c.name);
    if (!metaCols.includes('snooze_multiplier')) {
        db.exec("ALTER TABLE note_metadata ADD COLUMN snooze_multiplier REAL NOT NULL DEFAULT 1.0;");
    }
    if (!metaCols.includes('next_review_ts')) {
        db.exec("ALTER TABLE note_metadata ADD COLUMN next_review_ts INTEGER NOT NULL DEFAULT 0;");
    }
    if (!metaCols.includes('lifecycle_state')) {
        db.exec("ALTER TABLE note_metadata ADD COLUMN lifecycle_state TEXT NOT NULL DEFAULT 'active';");
    }

    // Auto-migración de fts_notes a esquema de 5 columnas con `aliases`
    const ftsExists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'fts_notes'").get();
    if (!ftsExists) {
        db.exec(`
            CREATE VIRTUAL TABLE fts_notes USING fts5(
                note_id UNINDEXED,
                title,
                project_name,
                aliases,
                content,
                tokenize='unicode61'
            );
        `);
    } else {
        const ftsCols = db.prepare('PRAGMA table_info(fts_notes)').all().map(c => c.name);
        if (!ftsCols.includes('aliases')) {
            runInTransaction(db, () => {
                const oldRows = db.prepare('SELECT note_id, title, project_name, content FROM fts_notes').all();
                db.exec('DROP TABLE fts_notes;');
                db.exec(`
                    CREATE VIRTUAL TABLE fts_notes USING fts5(
                        note_id UNINDEXED,
                        title,
                        project_name,
                        aliases,
                        content,
                        tokenize='unicode61'
                    );
                `);
                if (oldRows.length > 0) {
                    const metaStmt = db.prepare('SELECT aliases FROM note_metadata WHERE note_id = ?');
                    const insStmt = db.prepare('INSERT INTO fts_notes (note_id, title, project_name, aliases, content) VALUES (?, ?, ?, ?, ?)');
                    for (const r of oldRows) {
                        const meta = metaStmt.get(String(r.note_id));
                        const mergedAliases = mergeAliases(meta?.aliases || '', extractYamlAliases(r.content || ''));
                        insStmt.run(
                            String(r.note_id),
                            String(r.title || ''),
                            String(r.project_name || ''),
                            mergedAliases,
                            String(r.content || '')
                        );
                    }
                }
            });
        }
    }

    const row = db.prepare('SELECT id FROM lints_model WHERE id = 1').get();
    if (!row) {
        const init = linTS.createInitialModel();
        db.prepare('INSERT INTO lints_model (id, dim, a_json, b_json, updated_at) VALUES (1, ?, ?, ?, ?)')
            .run(init.dim, JSON.stringify(init.A), JSON.stringify(init.b), Math.floor(Date.now() / 1000));
    }

    // Migración idempotente P0: reinicia una sola vez lints_model y note_reputation contaminados por bugs previos
    const p0Migrated = db.prepare('SELECT value FROM cognitive_meta WHERE key = ?').get(P0_RESET_MIGRATION_KEY);
    if (!p0Migrated) {
        resetCognitiveLearningState(db, Math.floor(Date.now() / 1000), { markMigrationKey: P0_RESET_MIGRATION_KEY });
    }

    // Migración idempotente P2: purga de fts_notes cualquier nota excluida (vectorizar: false / auto_cli)
    const p2Migrated = db.prepare('SELECT value FROM cognitive_meta WHERE key = ?').get(P2_PURGE_AUTOCLI_FTS_KEY);
    if (!p2Migrated) {
        runInTransaction(db, () => {
            const ftsRows = db.prepare('SELECT note_id, content FROM fts_notes').all();
            const delStmt = db.prepare('DELETE FROM fts_notes WHERE note_id = ?');
            for (const r of ftsRows) {
                if (isExcludedFromSearchIndex(r.content || '')) {
                    delStmt.run(String(r.note_id));
                }
            }
            db.prepare(`
                INSERT INTO cognitive_meta (key, value)
                VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value
            `).run(P2_PURGE_AUTOCLI_FTS_KEY, String(Math.floor(Date.now() / 1000)));
        });
    }
}

/**
 * Reinicia de forma idempotente lints_model (prior calibrado [0,1]), note_reputation (pos=1, neg=1)
 * y cierra filas pendientes previas de injection_ledger sin alterar access_log, fts_notes ni hebbian_edges.
 */
function resetCognitiveLearningState(db, nowSec = Math.floor(Date.now() / 1000), { markMigrationKey = null } = {}) {
    return runInTransaction(db, () => {
        const init = linTS.createInitialModel();
        db.prepare(`
            INSERT INTO lints_model (id, dim, a_json, b_json, updated_at)
            VALUES (1, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                dim = excluded.dim,
                a_json = excluded.a_json,
                b_json = excluded.b_json,
                updated_at = excluded.updated_at
        `).run(init.dim, JSON.stringify(init.A), JSON.stringify(init.b), Number(nowSec));

        const repRes = db.prepare('UPDATE note_reputation SET pos = 1.0, neg = 1.0, last_ts = ?').run(Number(nowSec));
        const ledRes = db.prepare('UPDATE injection_ledger SET reward = NULL, resolved_ts = ? WHERE resolved_ts IS NULL').run(Number(nowSec));

        if (markMigrationKey) {
            db.prepare(`
                INSERT INTO cognitive_meta (key, value)
                VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value
            `).run(String(markMigrationKey), String(Number(nowSec)));
        }

        return {
            resetAt: Number(nowSec),
            reputationsReset: Number(repRes.changes || 0),
            pendingLedgerClosed: Number(ledRes.changes || 0)
        };
    });
}

/**
 * Abre o reutiliza una conexión SQLite nativa (node:sqlite DatabaseSync) con WAL.
 */
function getCognitiveDb(dbPath = DEFAULT_DB_PATH) {
    const resolved = resolveDbPath(dbPath);
    if (dbConnections.has(resolved)) {
        return dbConnections.get(resolved);
    }
    const dir = path.dirname(resolved);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    const db = new DatabaseSync(resolved);
    initSchema(db);
    dbConnections.set(resolved, db);
    return db;
}

function closeCognitiveDb(dbPath = DEFAULT_DB_PATH) {
    const resolved = resolveDbPath(dbPath);
    const db = dbConnections.get(resolved);
    if (db) {
        try {
            db.close();
        } catch {
            // Ignorar si ya estaba cerrada
        }
        dbConnections.delete(resolved);
    }
}

/* ===========================
 * LRU Cache de Embeddings (Float32Array)
 * =========================== */

function setCachedNoteEmbedding(noteId, vec) {
    if (!noteId || !vec || vec.length === 0) return;
    const f32 = vec instanceof Float32Array ? vec : new Float32Array(vec);
    if (embeddingLruCache.has(noteId)) {
        embeddingLruCache.delete(noteId);
    }
    embeddingLruCache.set(noteId, f32);
    if (embeddingLruCache.size > MAX_EMBEDDING_CACHE) {
        const oldestKey = embeddingLruCache.keys().next().value;
        embeddingLruCache.delete(oldestKey);
    }
}

function getCachedNoteEmbedding(noteId) {
    if (!noteId || !embeddingLruCache.has(noteId)) return null;
    const val = embeddingLruCache.get(noteId);
    embeddingLruCache.delete(noteId);
    embeddingLruCache.set(noteId, val);
    return val;
}

function getEmbeddingCacheSize() {
    return embeddingLruCache.size;
}

function cosineSimilarity(vecA, vecB) {
    if (!vecA || !vecB || vecA.length === 0 || vecA.length !== vecB.length) return 0;
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < vecA.length; i++) {
        const a = vecA[i];
        const b = vecB[i];
        dot += a * b;
        normA += a * a;
        normB += b * b;
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    if (denom === 0) return 0;
    return Math.max(0, Math.min(1, dot / denom));
}

/* ===========================
 * Metadatos Persistentes de Nota (aliases + note_role) & FTS5 Sanitizado
 * =========================== */

function extractYamlAliases(content) {
    if (!content || typeof content !== 'string') return '';
    const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fmMatch) return '';
    const fm = fmMatch[1];
    const items = [];

    // Formato bloque YAML: aliases:\n  - Foo\n  - Bar
    const blockMatch = fm.match(/^aliases:\s*\r?\n((?:[ \t]+-\s+.*(?:\r?\n|$))*)/m);
    if (blockMatch) {
        for (const ln of blockMatch[1].split(/\r?\n/)) {
            const m = ln.match(/^[ \t]+-\s+["']?([^"'\r\n]+)["']?/);
            if (m && m[1].trim()) items.push(m[1].trim());
        }
    } else {
        // Formato inline YAML: aliases: [Foo, Bar] o aliases: Foo
        const inlineMatch = fm.match(/^aliases:\s*\[([^\]]*)\]/m);
        if (inlineMatch) {
            for (const part of inlineMatch[1].split(',')) {
                const cleaned = part.trim().replace(/^["']|["']$/g, '').trim();
                if (cleaned) items.push(cleaned);
            }
        } else {
            const singleMatch = fm.match(/^aliases:\s*["']?([^"'\r\n\[\]]+)["']?/m);
            if (singleMatch && singleMatch[1].trim()) {
                items.push(singleMatch[1].trim());
            }
        }
    }

    return items.join(', ');
}

function mergeAliases(...sources) {
    const out = [];
    const seen = new Set();

    for (const src of sources) {
        if (!src) continue;
        const parts = Array.isArray(src)
            ? src
            : String(src).split(/[,\r\n]+/);
        for (const raw of parts) {
            const cleaned = String(raw || '').trim();
            if (!cleaned) continue;
            const key = cleaned.toLowerCase();
            if (!seen.has(key)) {
                seen.add(key);
                out.push(cleaned);
            }
        }
    }

    return out.join(', ');
}

function getNoteMetadata(db, noteId) {
    if (!noteId) return null;
    const row = db.prepare(`
        SELECT note_id, aliases, note_role, updated_at,
               snooze_multiplier, next_review_ts, lifecycle_state
        FROM note_metadata
        WHERE note_id = ?
    `).get(String(noteId));
    return row || null;
}

function updateNoteLifecycle(db, {
    noteId,
    snoozeMultiplier,
    nextReviewTs,
    lifecycleState,
    updatedAt = Math.floor(Date.now() / 1000)
}) {
    if (!noteId) return null;
    const id = String(noteId);
    const ts = Number(updatedAt);

    return runInTransaction(db, () => {
        const existing = getNoteMetadata(db, id);
        const finalAliases = existing ? String(existing.aliases || '') : '';
        const finalRole = existing ? String(existing.note_role || 'specific_technical') : 'specific_technical';
        const finalSnooze = snoozeMultiplier !== undefined
            ? Number(snoozeMultiplier)
            : Number(existing?.snooze_multiplier ?? 1.0);
        const finalNextReview = nextReviewTs !== undefined
            ? Number(nextReviewTs)
            : Number(existing?.next_review_ts ?? 0);
        const finalState = lifecycleState !== undefined
            ? String(lifecycleState)
            : String(existing?.lifecycle_state || 'active');

        db.prepare(`
            INSERT INTO note_metadata (note_id, aliases, note_role, updated_at, snooze_multiplier, next_review_ts, lifecycle_state)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(note_id) DO UPDATE SET
                updated_at = excluded.updated_at,
                snooze_multiplier = excluded.snooze_multiplier,
                next_review_ts = excluded.next_review_ts,
                lifecycle_state = excluded.lifecycle_state
        `).run(id, finalAliases, finalRole, ts, finalSnooze, finalNextReview, finalState);

        return {
            note_id: id,
            aliases: finalAliases,
            note_role: finalRole,
            updated_at: ts,
            snooze_multiplier: finalSnooze,
            next_review_ts: finalNextReview,
            lifecycle_state: finalState
        };
    });
}

function hydrateProspectiveRow(row) {
    if (!row) return null;
    let parsedPayload = null;
    try {
        parsedPayload = JSON.parse(row.payload);
    } catch {
        parsedPayload = row.payload;
    }
    return {
        id: Number(row.id),
        chat_uuid: row.chat_uuid || null,
        trigger_type: row.trigger_type,
        trigger_pattern: row.trigger_pattern,
        payload: parsedPayload,
        status: row.status,
        created_at: Number(row.created_at),
        fired_at: row.fired_at !== null && row.fired_at !== undefined ? Number(row.fired_at) : null
    };
}

/**
 * Crea un ítem prospectivo deduplicando por (trigger_type, trigger_pattern)
 * cuando ya existe uno activo en status IN ('pending', 'notified').
 */
function createProspectiveItem(db, {
    chatUuid = null,
    triggerType,
    triggerPattern,
    payload = {},
    createdAt = Math.floor(Date.now() / 1000)
}) {
    if (!triggerType || !triggerPattern) {
        throw new Error('createProspectiveItem requiere triggerType y triggerPattern');
    }
    const typeStr = String(triggerType);
    const patternStr = String(triggerPattern);
    const payloadStr = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const ts = Number(createdAt);

    return runInTransaction(db, () => {
        const existing = db.prepare(`
            SELECT * FROM prospective_items
            WHERE trigger_type = ? AND trigger_pattern = ? AND status IN ('pending', 'notified')
            ORDER BY created_at DESC
            LIMIT 1
        `).get(typeStr, patternStr);

        if (existing) {
            return { created: false, item: hydrateProspectiveRow(existing) };
        }

        const info = db.prepare(`
            INSERT INTO prospective_items (chat_uuid, trigger_type, trigger_pattern, payload, status, created_at, fired_at)
            VALUES (?, ?, ?, ?, 'pending', ?, NULL)
        `).run(chatUuid ? String(chatUuid) : null, typeStr, patternStr, payloadStr, ts);

        const inserted = db.prepare('SELECT * FROM prospective_items WHERE id = ?').get(Number(info.lastInsertRowid));
        return { created: true, item: hydrateProspectiveRow(inserted) };
    });
}

function listProspectiveItems(db, {
    status = null,
    triggerType = null,
    limit = 20
} = {}) {
    const clauses = [];
    const params = [];

    if (status) {
        const statuses = Array.isArray(status)
            ? status.filter(Boolean).map(String)
            : String(status).split(',').map(s => s.trim()).filter(Boolean);
        if (statuses.length > 0) {
            clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
            params.push(...statuses);
        }
    }

    if (triggerType) {
        clauses.push('trigger_type = ?');
        params.push(String(triggerType));
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db.prepare(`
        SELECT * FROM prospective_items
        ${whereSql}
        ORDER BY created_at DESC, id DESC
        LIMIT ?
    `).all(...params, Number(limit || 20));

    return rows.map(hydrateProspectiveRow);
}

function markProspectiveNotified(db, id, firedAt = Math.floor(Date.now() / 1000)) {
    if (!id) return null;
    const itemId = Number(id);
    const ts = Number(firedAt);
    return runInTransaction(db, () => {
        db.prepare(`
            UPDATE prospective_items
            SET status = 'notified', fired_at = ?
            WHERE id = ? AND status IN ('pending', 'notified')
        `).run(ts, itemId);
        const row = db.prepare('SELECT * FROM prospective_items WHERE id = ?').get(itemId);
        return hydrateProspectiveRow(row);
    });
}

function resolveProspectiveItem(db, id, {
    status = 'resolved',
    firedAt = Math.floor(Date.now() / 1000)
} = {}) {
    if (!id) return null;
    const itemId = Number(id);
    const ts = Number(firedAt);
    return runInTransaction(db, () => {
        db.prepare(`
            UPDATE prospective_items
            SET status = ?, fired_at = COALESCE(fired_at, ?)
            WHERE id = ?
        `).run(String(status), ts, itemId);
        const row = db.prepare('SELECT * FROM prospective_items WHERE id = ?').get(itemId);
        return hydrateProspectiveRow(row);
    });
}

function upsertNoteMetadata(db, {
    noteId,
    aliases,
    noteRole,
    updatedAt = Math.floor(Date.now() / 1000)
}) {
    if (!noteId) return null;
    const id = String(noteId);

    return runInTransaction(db, () => {
        const existing = db.prepare('SELECT aliases, note_role FROM note_metadata WHERE note_id = ?').get(id);
        const finalAliases = aliases === undefined
            ? String(existing?.aliases || '')
            : mergeAliases(aliases);
        const finalRole = noteRole === undefined
            ? String(existing?.note_role || 'specific_technical')
            : String(noteRole || 'specific_technical');
        const ts = Number(updatedAt);

        db.prepare(`
            INSERT INTO note_metadata (note_id, aliases, note_role, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(note_id) DO UPDATE SET
                aliases = excluded.aliases,
                note_role = excluded.note_role,
                updated_at = excluded.updated_at
        `).run(id, finalAliases, finalRole, ts);

        // Sincronizar fts_notes si la nota ya está indexada en FTS5
        const ftsRow = db.prepare('SELECT title, project_name, content FROM fts_notes WHERE note_id = ?').get(id);
        if (ftsRow) {
            const merged = mergeAliases(finalAliases, extractYamlAliases(ftsRow.content || ''));
            db.prepare('DELETE FROM fts_notes WHERE note_id = ?').run(id);
            db.prepare('INSERT INTO fts_notes (note_id, title, project_name, aliases, content) VALUES (?, ?, ?, ?, ?)')
                .run(id, String(ftsRow.title || ''), String(ftsRow.project_name || ''), merged, String(ftsRow.content || ''));
        }

        return {
            note_id: id,
            aliases: finalAliases,
            note_role: finalRole,
            updated_at: ts
        };
    });
}

const FTS_STOPWORDS = new Set([
    'de', 'la', 'el', 'en', 'con', 'por', 'para', 'una', 'uno', 'unas', 'unos', 'los', 'las',
    'del', 'al', 'que', 'como', 'pero', 'mas', 'sin', 'sobre', 'este', 'esta', 'esto', 'estos',
    'estas', 'ese', 'esa', 'eso', 'esos', 'esas', 'todo', 'todos', 'toda', 'todas', 'bien',
    'ahora', 'ver', 'usar', 'usa', 'cosas', 'cosa', 'mente', 'realmente', 'ocurren', 'ocurre',
    'hacer', 'hace', 'hay', 'son', 'fue', 'ser', 'estar', 'tiene', 'tienen', 'solo', 'muy',
    'ya', 'si', 'no', 'mi', 'tu', 'su', 'sus', 'mis', 'tus', 'nos', 'les', 'otro', 'otra',
    'otros', 'otras', 'donde', 'cuando', 'quien', 'cual', 'cuales', 'porque', 'desde', 'hasta',
    'entre', 'hacia', 'segun', 'durante', 'mediante', 'ante', 'bajo', 'tras', 'cabe', 'so',
    'the', 'and', 'for', 'with', 'from', 'this', 'that', 'into', 'are', 'was', 'were', 'have',
    'has', 'had', 'not', 'but', 'what', 'all', 'can', 'use', 'using', 'how', 'why', 'when'
]);

/**
 * Extrae tokens seguros con carga semántica (excluyendo stopwords comunes) y los envuelve en comillas para FTS5.
 */
function sanitizeFtsQuery(rawQuery) {
    if (!rawQuery || typeof rawQuery !== 'string') return '';
    const matches = rawQuery.match(/[\p{L}\p{N}_]{2,}/gu);
    if (!matches || matches.length === 0) return '';
    const unique = [];
    const seen = new Set();
    for (const tok of matches) {
        const lower = tok.toLowerCase();
        const folded = lower.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        if (FTS_STOPWORDS.has(folded)) continue;
        // Tokens de 2 letras solo si contienen dígitos o son siglas técnicas conocidas
        if (folded.length < 3 && !/\d/.test(folded) && !['ia', 'db', 'ui', 'ip', 'qr', 's3', 'os', 'ci', 'cd', 'js', 'py', 'ts', 'md'].includes(folded)) {
            continue;
        }
        if (!seen.has(lower)) {
            seen.add(lower);
            unique.push(`"${tok.replace(/"/g, '')}"`);
            if (unique.length >= 12) break;
        }
    }
    return unique.join(' OR ');
}

/**
 * Extrae el bloque de proyección optimizado para agentes (`<!-- agent:begin --> ... <!-- agent:end -->`).
 * Si una nota `audiencia: ambos` define este bloque, LanceDB y FTS5 indexan únicamente esa sintaxis densa
 * sin mezclar la prosa humana. Si no existe el bloque, devuelve el contenido íntegro (100% retrocompatible).
 */
function extractAgentProjection(content = '') {
    const raw = String(content || '');
    const re = /<!--\s*agent:begin\s*-->([\s\S]*?)<!--\s*agent:end\s*-->/gi;
    const blocks = [];
    let m;
    while ((m = re.exec(raw)) !== null) {
        const inner = m[1].trim();
        if (inner) blocks.push(inner);
    }
    if (blocks.length > 0) {
        return { text: blocks.join('\n\n'), hasAgentBlock: true };
    }
    return { text: raw, hasAgentBlock: false };
}

function upsertFtsNote(db, { noteId, title = '', projectName = '', aliases = '', content = '' }) {
    if (!noteId) return;
    const id = String(noteId);
    runInTransaction(db, () => {
        db.prepare('DELETE FROM fts_notes WHERE note_id = ?').run(id);
        if (isExcludedFromSearchIndex(content)) {
            return;
        }
        const meta = db.prepare('SELECT aliases FROM note_metadata WHERE note_id = ?').get(id);
        const yamlAliases = extractYamlAliases(content);
        const mergedAliases = mergeAliases(meta?.aliases || '', yamlAliases, aliases);
        const projected = extractAgentProjection(content).text;

        db.prepare('INSERT INTO fts_notes (note_id, title, project_name, aliases, content) VALUES (?, ?, ?, ?, ?)')
            .run(id, String(title), String(projectName), mergedAliases, String(projected));
    });
}

function deleteFtsNote(db, noteId) {
    if (!noteId) return;
    runInTransaction(db, () => {
        db.prepare('DELETE FROM fts_notes WHERE note_id = ?').run(String(noteId));
    });
}

/**
 * Backfill rápido de fts_notes para todas las notas existentes en Bóveda sin llamar a Ollama
 * ni contaminar access_log / hebbian_edges. Preserva aliases de note_metadata y YAML frontmatter.
 */
function backfillFtsFromVault(db, notes = []) {
    if (!Array.isArray(notes) || notes.length === 0) return { inserted: 0, purged: 0, totalFts: 0 };
    const existingRows = db.prepare('SELECT note_id FROM fts_notes').all();
    const existingSet = new Set(existingRows.map(r => r.note_id));

    let inserted = 0;
    let purged = 0;
    runInTransaction(db, () => {
        const metaStmt = db.prepare('SELECT aliases FROM note_metadata WHERE note_id = ?');
        const insStmt = db.prepare('INSERT INTO fts_notes (note_id, title, project_name, aliases, content) VALUES (?, ?, ?, ?, ?)');
        const delStmt = db.prepare('DELETE FROM fts_notes WHERE note_id = ?');
        for (const nota of notes) {
            if (!nota || !nota.ruta) continue;
            const id = String(nota.ruta);
            const alreadyInFts = existingSet.has(id);

            let content = nota.contenido;
            if ((content === null || content === undefined) && nota.fullPath && fs.existsSync(nota.fullPath)) {
                try {
                    content = fs.readFileSync(nota.fullPath, 'utf8');
                } catch {
                    content = '';
                }
            }

            if (isExcludedFromSearchIndex(content || '')) {
                if (alreadyInFts) {
                    delStmt.run(id);
                    existingSet.delete(id);
                    purged++;
                }
                continue;
            }

            if (alreadyInFts) continue;

            const title = path.basename(id, '.md');
            const meta = metaStmt.get(id);
            const mergedAliases = mergeAliases(meta?.aliases || '', extractYamlAliases(content || ''), nota.aliases || '');
            const projected = extractAgentProjection(content || '').text;
            insStmt.run(id, title, String(nota.project_name || ''), mergedAliases, String(projected));
            existingSet.add(id);
            inserted++;
        }
    });

    return { inserted, purged, totalFts: existingSet.size };
}

function searchFtsNotes(db, rawQuery, limit = 15) {
    const safeQuery = sanitizeFtsQuery(rawQuery);
    if (!safeQuery) return [];
    try {
        const rows = db.prepare(`
            SELECT note_id, title, project_name, aliases, content, bm25(fts_notes, 0.0, 2.0, 1.5, 1.8, 1.0) AS rank
            FROM fts_notes
            WHERE fts_notes MATCH ?
            ORDER BY rank ASC
            LIMIT ?
        `).all(safeQuery, Number(limit));

        return rows.map((r, idx) => {
            const absRank = Math.abs(Number(r.rank ?? 0));
            const ftsScore = absRank > 0 ? absRank / (1 + absRank) : 0.5;
            return {
                note_id: r.note_id,
                title: r.title,
                project_name: r.project_name,
                aliases: r.aliases || '',
                content: r.content,
                fts_rank: idx + 1,
                fts_score: ftsScore
            };
        });
    } catch {
        return [];
    }
}

/* ===========================
 * ACT-R Base-Level Activation
 * =========================== */

const INFRA_AUTO_NOTE_BASENAMES = new Set([
    'Mapa_Directorios.md',
    'Mapa_Directorios_y_Espacio_Servidor.md',
    'Hardware y Servidores.md',
    'Catálogo de Modelos Locales.md',
    '000 - Índice Maestro.md'
]);

function isInfraAutoNote(noteId) {
    if (!noteId) return false;
    return INFRA_AUTO_NOTE_BASENAMES.has(path.basename(String(noteId)));
}

/**
 * Verifica que un noteId represente una nota .md válida relativa a la Bóveda
 * (nunca código fuente .js/.py, rutas absolutas, traversal ni notas automáticas de infraestructura).
 */
function isValidVaultNoteId(noteId) {
    if (!noteId || typeof noteId !== 'string') return false;
    const norm = noteId.trim().replace(/\\/g, '/');
    if (!norm) return false;
    if (norm.startsWith('/') || norm.startsWith('~') || norm.startsWith('episodic::')) return false;
    if (/^[a-zA-Z]:\//.test(norm)) return false;
    const segments = norm.split('/');
    if (segments.includes('..') || segments.includes('_Reportes')) return false;
    if (!/\.md$/i.test(norm)) return false;
    if (isInfraAutoNote(norm)) return false;
    return true;
}

function recordAccess(db, { noteId, chatUuid = null, ts = Math.floor(Date.now() / 1000), source = 'commit' }) {
    if (!noteId) return false;
    if (source === 'infra' || !isValidVaultNoteId(String(noteId))) return false;
    runInTransaction(db, () => {
        db.prepare('INSERT INTO access_log (note_id, chat_uuid, ts, source) VALUES (?, ?, ?, ?)')
            .run(String(noteId).replace(/\\/g, '/'), chatUuid ? String(chatUuid) : null, Number(ts), String(source));
    });
    return true;
}

function computeActRActivation(db, noteId, nowSec = Math.floor(Date.now() / 1000), { d = 0.5, minAgeSec = 0.05 } = {}) {
    if (!noteId) return 0;
    const rows = db.prepare('SELECT ts FROM access_log WHERE note_id = ? ORDER BY ts DESC LIMIT 20')
        .all(String(noteId));
    if (!rows || rows.length === 0) return 0;

    let sum = 0;
    for (const r of rows) {
        const dt = Math.max(Number(nowSec) - Number(r.ts), minAgeSec);
        sum += Math.pow(dt, -d);
    }
    if (sum <= 0) return 0;
    const B = Math.log(sum);
    return 1 / (1 + Math.exp(-B));
}

/* ===========================
 * Grafo Hebbiano + Fan Effect acotado
 * =========================== */

function canonicalPair(a, b) {
    return a < b ? [a, b] : [b, a];
}

function recordHebbianCoactivation(db, noteIds, nowSec = Math.floor(Date.now() / 1000), { eta = 0.15, wMax = 1.0 } = {}) {
    const unique = Array.from(new Set(
        (noteIds || [])
            .map(id => (typeof id === 'string' ? id.trim().replace(/\\/g, '/') : ''))
            .filter(id => id && isValidVaultNoteId(id))
    ));
    if (unique.length < 2) return;

    runInTransaction(db, () => {
        const selectStmt = db.prepare('SELECT weight FROM hebbian_edges WHERE src_id = ? AND dst_id = ?');
        const upsertStmt = db.prepare(`
            INSERT INTO hebbian_edges (src_id, dst_id, weight, last_ts)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(src_id, dst_id) DO UPDATE SET
                weight = excluded.weight,
                last_ts = excluded.last_ts
        `);

        for (let i = 0; i < unique.length; i++) {
            for (let j = i + 1; j < unique.length; j++) {
                const [src, dst] = canonicalPair(unique[i], unique[j]);
                const existing = selectStmt.get(src, dst);
                const wOld = existing ? Number(existing.weight) : 0;
                const wNew = Math.min(wMax, wOld + eta * (wMax - wOld));
                upsertStmt.run(src, dst, wNew, Number(nowSec));
            }
        }
    });
}

function getSessionConfirmedContext(db, chatUuid, nowSec = Math.floor(Date.now() / 1000), { windowSec = 1800, limit = 3 } = {}) {
    if (!chatUuid) return [];
    const minTs = Number(nowSec) - windowSec;
    const rows = db.prepare(`
        SELECT note_id, MAX(ts) AS last_ts
        FROM access_log
        WHERE chat_uuid = ? AND ts >= ?
        GROUP BY note_id
        ORDER BY last_ts DESC
        LIMIT ?
    `).all(String(chatUuid), minTs, Number(limit));
    return rows.map(r => r.note_id);
}

function expandOneHopHebb(db, seedNoteIds, limit = 10) {
    const seeds = Array.from(new Set((seedNoteIds || []).filter(Boolean).map(String)));
    if (seeds.length === 0) return [];
    const placeholders = seeds.map(() => '?').join(', ');
    const rows = db.prepare(`
        SELECT src_id, dst_id, weight
        FROM hebbian_edges
        WHERE src_id IN (${placeholders}) OR dst_id IN (${placeholders})
        ORDER BY weight DESC
        LIMIT ?
    `).all(...seeds, ...seeds, Number(limit) * 2);

    const seedSet = new Set(seeds);
    const bestByNeighbor = new Map();
    for (const r of rows) {
        const neighbor = seedSet.has(r.src_id) ? r.dst_id : r.src_id;
        if (seedSet.has(neighbor)) continue;
        const w = Number(r.weight || 0);
        if (!bestByNeighbor.has(neighbor) || w > bestByNeighbor.get(neighbor)) {
            bestByNeighbor.set(neighbor, w);
        }
    }

    return Array.from(bestByNeighbor.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit)
        .map(([note_id, weight], idx) => ({ note_id, weight, hebb_rank: idx + 1 }));
}

function computeWeightedFan(db, noteId) {
    if (!noteId) return 0;
    const row = db.prepare('SELECT COALESCE(SUM(weight), 0) AS total_w FROM hebbian_edges WHERE src_id = ? OR dst_id = ?')
        .get(String(noteId), String(noteId));
    return Number(row?.total_w || 0);
}

function getTopWeightedFan(db, limit = 10) {
    const rows = db.prepare(`
        SELECT note_id, SUM(weight) AS weighted_fan, COUNT(*) AS degree
        FROM (
            SELECT src_id AS note_id, weight FROM hebbian_edges
            UNION ALL
            SELECT dst_id AS note_id, weight FROM hebbian_edges
        )
        GROUP BY note_id
        ORDER BY weighted_fan DESC, degree DESC
        LIMIT ?
    `).all(Number(limit));
    return rows.map(r => ({
        note_id: r.note_id,
        weighted_fan: Number(r.weighted_fan || 0),
        degree: Number(r.degree || 0)
    }));
}

function computeHebbianContextScore(db, noteId, contextNoteIds) {
    if (!noteId || !contextNoteIds || contextNoteIds.length === 0) return 0;
    const edgeStmt = db.prepare('SELECT weight FROM hebbian_edges WHERE src_id = ? AND dst_id = ?');
    const fanStmt = db.prepare('SELECT COALESCE(SUM(weight), 0) AS total_w FROM hebbian_edges WHERE src_id = ? OR dst_id = ?');

    let raw = 0;
    for (const ctxId of contextNoteIds) {
        if (!ctxId || ctxId === noteId) continue;
        const [src, dst] = canonicalPair(String(ctxId), String(noteId));
        const edge = edgeStmt.get(src, dst);
        if (!edge || edge.weight <= 0) continue;

        const fanRow = fanStmt.get(String(ctxId), String(ctxId));
        const weightedFan = Number(fanRow?.total_w || 0);
        const fanFactor = Math.max(0.0, 3.0 - Math.log(1 + weightedFan));
        raw += Math.log1p(Number(edge.weight)) * fanFactor;
    }

    if (raw <= 0) return 0;
    return raw / (1 + raw);
}

/* ===========================
 * Reputación Simétrica de Nota
 * =========================== */

function getNoteReputationScore(db, noteId) {
    if (!noteId) return 0.5;
    const row = db.prepare('SELECT pos, neg FROM note_reputation WHERE note_id = ?').get(String(noteId));
    if (!row) return 0.5;
    const denom = Number(row.pos) + Number(row.neg);
    return denom > 0 ? Number(row.pos) / denom : 0.5;
}

function updateNoteReputation(db, noteId, reward, nowSec = Math.floor(Date.now() / 1000), { decay = 0.96, baseline = 0.04 } = {}) {
    if (!noteId) return;
    runInTransaction(db, () => {
        const row = db.prepare('SELECT pos, neg FROM note_reputation WHERE note_id = ?').get(String(noteId));
        const posOld = row ? Number(row.pos) : 1.0;
        const negOld = row ? Number(row.neg) : 1.0;
        const posNew = decay * posOld + baseline + Math.max(0, Number(reward));
        const negNew = decay * negOld + baseline + Math.max(0, -Number(reward));

        db.prepare(`
            INSERT INTO note_reputation (note_id, pos, neg, last_ts)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(note_id) DO UPDATE SET
                pos = excluded.pos,
                neg = excluded.neg,
                last_ts = excluded.last_ts
        `).run(String(noteId), posNew, negNew, Number(nowSec));
    });
}

/* ===========================
 * RRF Absoluto + Vector de Features (7D)
 * =========================== */

function computeAbsoluteRrf({ vecRank = null, ftsRank = null, hebbRank = null, k = 60 }) {
    let score = 0;
    if (vecRank && vecRank >= 1) score += 1 / (k + vecRank);
    if (ftsRank && ftsRank >= 1) score += 1 / (k + ftsRank);
    if (hebbRank && hebbRank >= 1) score += 1 / (k + hebbRank);
    const activeViews = (hebbRank !== null && hebbRank !== undefined) ? 3 : 2;
    const maxTheoretical = activeViews * (1 / (k + 1));
    return Math.max(0, Math.min(1, score / maxTheoretical));
}

function buildFeatureVector({
    rrfAbs = 0,
    cosSim = 0,
    actR = 0,
    hebbScore = 0,
    repScore = 0.5,
    directMention = 0
}) {
    const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
    return [
        1.0,
        clamp01(rrfAbs),
        clamp01(cosSim),
        clamp01(actR),
        clamp01(hebbScore),
        clamp01(repScore),
        clamp01(directMention)
    ];
}

/* ===========================
 * Modelo LinTS Persistido
 * =========================== */

function loadLinTsModel(db) {
    const base = linTS.createInitialModel();
    const row = db.prepare('SELECT dim, a_json, b_json FROM lints_model WHERE id = 1').get();
    if (!row) return base;
    return {
        ...base,
        dim: Number(row.dim),
        A: JSON.parse(row.a_json),
        b: JSON.parse(row.b_json)
    };
}

function saveLinTsModel(db, model, nowSec = Math.floor(Date.now() / 1000)) {
    db.prepare('UPDATE lints_model SET dim = ?, a_json = ?, b_json = ?, updated_at = ? WHERE id = 1')
        .run(model.dim, JSON.stringify(model.A), JSON.stringify(model.b), Number(nowSec));
}

/* ===========================
 * Injection Ledger, TTL 45m & Alineación Pasiva Estricta
 * =========================== */

function logInjectionTurn(db, { turnId, chatUuid, candidates, nowSec = Math.floor(Date.now() / 1000) }) {
    if (!chatUuid || !candidates || candidates.length === 0) return;
    runInTransaction(db, () => {
        const stmt = db.prepare(`
            INSERT INTO injection_ledger (turn_id, chat_uuid, note_id, was_injected, features_json, r_hat, base_cos, ts)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const c of candidates) {
            stmt.run(
                String(turnId),
                String(chatUuid),
                String(c.note_id),
                c.was_injected ? 1 : 0,
                JSON.stringify(c.features),
                Number(c.r_hat),
                Number(c.base_cos || 0),
                Number(nowSec)
            );
        }
    });
}

function evaluatePendingLedger(db, {
    chatUuid,
    nextQueryVec,
    nowSec = Math.floor(Date.now() / 1000),
    ttlSec = DEFAULT_TTL_SEC,
    gamma = 0.96
}) {
    if (!chatUuid) return { expired: 0, evaluated: 0, updatesApplied: 0, skippedUnobservable: 0, skippedCounterfactual: 0 };

    return runInTransaction(db, () => {
        const minValidTs = Number(nowSec) - Number(ttlSec);

        // 1. Expirar filas > 45 min con reward = NULL SIN tocar LinTS ni reputación
        const expireRes = db.prepare(`
            UPDATE injection_ledger
            SET reward = NULL, resolved_ts = ?
            WHERE chat_uuid = ? AND resolved_ts IS NULL AND ts < ?
        `).run(Number(nowSec), String(chatUuid), minValidTs);

        // 2. Evaluar filas pendientes dentro del TTL
        const pending = db.prepare(`
            SELECT id, note_id, was_injected, features_json, base_cos
            FROM injection_ledger
            WHERE chat_uuid = ? AND resolved_ts IS NULL
        `).all(String(chatUuid));

        if (pending.length === 0) {
            return {
                expired: Number(expireRes.changes || 0),
                evaluated: 0,
                updatesApplied: 0,
                skippedUnobservable: 0,
                skippedCounterfactual: 0
            };
        }

        const lintsUpdates = [];
        const resolveStmt = db.prepare('UPDATE injection_ledger SET reward = ?, resolved_ts = ? WHERE id = ?');
        let skippedUnobservable = 0;
        let skippedCounterfactual = 0;

        for (const row of pending) {
            // JUDGE_2 #14: JAMÁS actualizar (A, b) ni reputación sobre brazos NO ejecutados (was_injected = 0)
            if (Number(row.was_injected) !== 1) {
                resolveStmt.run(null, Number(nowSec), row.id);
                skippedCounterfactual++;
                continue;
            }

            // Si hay miss en caché LRU o hit FTS5-only sin vector, no penalizar (no observable)
            const noteVec = getCachedNoteEmbedding(row.note_id);
            if (!noteVec || !nextQueryVec) {
                resolveStmt.run(null, Number(nowSec), row.id);
                skippedUnobservable++;
                continue;
            }

            const cosNext = cosineSimilarity(nextQueryVec, noteVec);
            const baseCos = Number(row.base_cos || 0);
            // Continuidad sin efecto techo: valida mejora (> 0.05) o sostenimiento de alta relevancia (>= 0.78 -> >= 0.75)
            const aligned = cosNext >= 0.62 && ((cosNext - baseCos) > 0.05 || (baseCos >= 0.78 && cosNext >= 0.75));

            // JUDGE_1 #1/#2: preferencia p in [0, 1] desacoplada de confianza c_ui (c=1 para ausencia de señal, c=1+2*p para señal positiva)
            const preference = aligned ? 0.70 : 0.0;
            const confidence = aligned ? (1.0 + 2.0 * preference) : 1.0;

            resolveStmt.run(preference, Number(nowSec), row.id);
            lintsUpdates.push({
                x: JSON.parse(row.features_json),
                reward: preference,
                confidence
            });

            // Reputación simétrica sin penalización severa ante ausencia pasiva de interacción
            const repRow = db.prepare('SELECT pos, neg FROM note_reputation WHERE note_id = ?').get(row.note_id);
            const posOld = repRow ? Number(repRow.pos) : 1.0;
            const negOld = repRow ? Number(repRow.neg) : 1.0;
            const posNew = 0.96 * posOld + 0.04 + (aligned ? preference : 0);
            const negNew = 0.96 * negOld + 0.04 + (aligned ? 0 : 0.08);
            db.prepare(`
                INSERT INTO note_reputation (note_id, pos, neg, last_ts)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(note_id) DO UPDATE SET pos = excluded.pos, neg = excluded.neg, last_ts = excluded.last_ts
            `).run(row.note_id, posNew, negNew, Number(nowSec));
        }

        if (lintsUpdates.length > 0) {
            const model = loadLinTsModel(db);
            model.gamma = gamma;
            linTS.applyTurnUpdate(model, lintsUpdates);
            saveLinTsModel(db, model, nowSec);
        }

        return {
            expired: Number(expireRes.changes || 0),
            evaluated: pending.length,
            updatesApplied: lintsUpdates.length,
            skippedUnobservable,
            skippedCounterfactual
        };
    });
}

function escapeRegex(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Señal explícita (+1.0) cuando archivos de código editados (ej. `.js`, `.py`) coinciden con notas `.md`
 * inyectadas recientemente (<= 45 min) en `injection_ledger` del mismo `chatUuid`.
 * Jamás inserta archivos de código en `access_log` ni en `hebbian_edges`.
 */
function recordExplicitCodeSignal(db, {
    chatUuid,
    filesTouched = [],
    nowSec = Math.floor(Date.now() / 1000),
    ttlSec = DEFAULT_TTL_SEC,
    gamma = 0.96
}) {
    if (!chatUuid || !Array.isArray(filesTouched) || filesTouched.length === 0) {
        return { matchedNotes: [], updatesApplied: 0 };
    }

    const codeBasenames = [];
    const seenFiles = new Set();
    for (const raw of filesTouched) {
        if (!raw || typeof raw !== 'string') continue;
        const cleaned = raw.trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/');
        const base = path.basename(cleaned);
        if (!base || base.length < 3 || /\.md$/i.test(base)) continue;
        const key = base.toLowerCase();
        if (!seenFiles.has(key)) {
            seenFiles.add(key);
            codeBasenames.push(base);
        }
    }

    if (codeBasenames.length === 0) {
        return { matchedNotes: [], updatesApplied: 0 };
    }

    const patterns = codeBasenames.map(b => new RegExp(`(?:^|[^a-zA-Z0-9_])${escapeRegex(b)}(?:$|[^a-zA-Z0-9_])`, 'i'));

    return runInTransaction(db, () => {
        const minValidTs = Number(nowSec) - Number(ttlSec);
        const recentInjected = db.prepare(`
            SELECT id, note_id, features_json, reward, resolved_ts, ts
            FROM injection_ledger
            WHERE chat_uuid = ? AND was_injected = 1 AND ts >= ? AND (resolved_ts IS NULL OR reward < 1.0)
            ORDER BY ts DESC, id DESC
        `).all(String(chatUuid), minValidTs);

        if (recentInjected.length === 0) {
            return { matchedNotes: [], updatesApplied: 0 };
        }

        const ftsStmt = db.prepare('SELECT title, project_name, aliases, content FROM fts_notes WHERE note_id = ?');
        const resolveStmt = db.prepare('UPDATE injection_ledger SET reward = ?, resolved_ts = ? WHERE id = ?');
        const repSelStmt = db.prepare('SELECT pos, neg FROM note_reputation WHERE note_id = ?');
        const repUpsertStmt = db.prepare(`
            INSERT INTO note_reputation (note_id, pos, neg, last_ts)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(note_id) DO UPDATE SET pos = excluded.pos, neg = excluded.neg, last_ts = excluded.last_ts
        `);

        const seenNotes = new Set();
        const matchedNotes = [];
        const lintsUpdates = [];

        for (const row of recentInjected) {
            if (!isValidVaultNoteId(row.note_id) || seenNotes.has(row.note_id)) continue;
            seenNotes.add(row.note_id);

            const fts = ftsStmt.get(String(row.note_id));
            if (!fts) continue;

            const haystack = `${fts.title || ''}\n${fts.project_name || ''}\n${fts.aliases || ''}\n${fts.content || ''}`;
            const hit = patterns.some(rx => rx.test(haystack));
            if (!hit) continue;

            const reward = 1.0;
            const confidence = 3.0; // c = 1 + 2 * 1.0 (confirmación explícita por edición de código)
            resolveStmt.run(reward, Number(nowSec), row.id);
            lintsUpdates.push({ x: JSON.parse(row.features_json), reward, confidence });

            const repRow = repSelStmt.get(row.note_id);
            const posOld = repRow ? Number(repRow.pos) : 1.0;
            const negOld = repRow ? Number(repRow.neg) : 1.0;
            const posNew = 0.96 * posOld + 0.04 + reward;
            const negNew = 0.96 * negOld + 0.04;
            repUpsertStmt.run(row.note_id, posNew, negNew, Number(nowSec));

            recordAccess(db, { noteId: row.note_id, chatUuid, ts: nowSec, source: 'explicit' });
            matchedNotes.push(row.note_id);
        }

        if (lintsUpdates.length > 0) {
            const model = loadLinTsModel(db);
            model.gamma = gamma;
            linTS.applyTurnUpdate(model, lintsUpdates);
            saveLinTsModel(db, model, nowSec);
        }

        return {
            matchedNotes,
            updatesApplied: lintsUpdates.length
        };
    });
}

/* ===========================
 * Consolidación Nocturna (Sleep) con Guard de 24h
 * =========================== */

function runCognitiveSleepConsolidation(db, nowSec = Math.floor(Date.now() / 1000), {
    force = false,
    minIntervalSec = 86400,
    decay = 0.985,
    pruneThreshold = 0.05
} = {}) {
    return runInTransaction(db, () => {
        const metaRow = db.prepare("SELECT value FROM cognitive_meta WHERE key = 'last_sleep_ts'").get();
        const lastSleepTs = metaRow ? Number(metaRow.value) : 0;

        if (!force && lastSleepTs > 0 && (Number(nowSec) - lastSleepTs) < Number(minIntervalSec)) {
            return {
                skipped: true,
                reason: 'cooldown_24h',
                lastSleepTs,
                nextEligibleTs: lastSleepTs + Number(minIntervalSec),
                expiredLedger: 0,
                prunedEdges: 0,
                prunedAccess: 0,
                prunedLedger: 0
            };
        }

        const minLedgerTs = Number(nowSec) - DEFAULT_TTL_SEC;
        const expired = db.prepare(`
            UPDATE injection_ledger
            SET reward = 0.0, resolved_ts = ?
            WHERE resolved_ts IS NULL AND ts < ?
        `).run(Number(nowSec), minLedgerTs);

        // Decaimiento suave de aristas hebbianas y poda controlada (< 0.05, preservando aristas orgánicas nuevas eta=0.15)
        db.prepare('UPDATE hebbian_edges SET weight = weight * ?').run(Number(decay));
        const prunedEdges = db.prepare('DELETE FROM hebbian_edges WHERE weight < ?').run(Number(pruneThreshold));

        // Limpieza de access_log > 90 días y ledger resuelto > 30 días
        const cutoffAccess = Number(nowSec) - (90 * 86400);
        const cutoffLedger = Number(nowSec) - (30 * 86400);
        const prunedAccess = db.prepare('DELETE FROM access_log WHERE ts < ?').run(cutoffAccess);
        const prunedLedger = db.prepare('DELETE FROM injection_ledger WHERE resolved_ts IS NOT NULL AND resolved_ts < ?').run(cutoffLedger);

        db.prepare(`
            INSERT INTO cognitive_meta (key, value) VALUES ('last_sleep_ts', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `).run(String(Number(nowSec)));

        return {
            skipped: false,
            lastSleepTs: Number(nowSec),
            expiredLedger: Number(expired.changes || 0),
            prunedEdges: Number(prunedEdges.changes || 0),
            prunedAccess: Number(prunedAccess.changes || 0),
            prunedLedger: Number(prunedLedger.changes || 0)
        };
    });
}

module.exports = {
    DEFAULT_DB_PATH,
    DEFAULT_TTL_SEC,
    MAX_EMBEDDING_CACHE,
    getCognitiveDb,
    closeCognitiveDb,
    runInTransaction,
    setCachedNoteEmbedding,
    getCachedNoteEmbedding,
    getEmbeddingCacheSize,
    cosineSimilarity,
    extractYamlAliases,
    mergeAliases,
    getNoteMetadata,
    upsertNoteMetadata,
    updateNoteLifecycle,
    createProspectiveItem,
    listProspectiveItems,
    markProspectiveNotified,
    resolveProspectiveItem,
    sanitizeFtsQuery,
    isExcludedFromSearchIndex,
    extractAgentProjection,
    upsertFtsNote,
    deleteFtsNote,
    backfillFtsFromVault,
    searchFtsNotes,
    isInfraAutoNote,
    isValidVaultNoteId,
    recordAccess,
    computeActRActivation,
    recordHebbianCoactivation,
    getSessionConfirmedContext,
    expandOneHopHebb,
    computeWeightedFan,
    getTopWeightedFan,
    computeHebbianContextScore,
    getNoteReputationScore,
    updateNoteReputation,
    computeAbsoluteRrf,
    buildFeatureVector,
    loadLinTsModel,
    saveLinTsModel,
    logInjectionTurn,
    evaluatePendingLedger,
    recordExplicitCodeSignal,
    resetCognitiveLearningState,
    runCognitiveSleepConsolidation
};

#!/usr/bin/env node
/**
 * scripts/remodel/01_prepare.js
 *
 * Bloque 1 del Pipeline de Remodelación Cognitiva:
 * - Soporta `--dry-run` (solo genera `tmp/vault_bundle.xml`, `tmp/manifest.json`, `tmp/redaction_audit.json`
 *   y reporte de tokens/exclusiones sin tocar SQLite) y `--apply-seed`.
 * - Guarda anti-SMB Windows: si `process.platform === 'win32'` y `dbPath` apunta a unidad de red (`Z:\`, `\\`)
 *   o a `DEFAULT_DB_PATH` sin `--force-local-db`, aborta indicando correr vía `docker exec -u 1000 Arturo-Cerebro`.
 * - En `--apply-seed`:
 *   * Backfill de `fts_notes` (5 columnas: `note_id UNINDEXED, title, project_name, aliases, content`).
 *   * Siembra de `hebbian_edges` (`weight = 0.40`, `src_id < dst_id`, `last_ts`) desde `relacionados:` YAML
 *     (resueltos por `id:` frontmatter) + `[[Wikilinks]]`, excluyendo `000 - Índice Maestro.md` y notas de
 *     `INFRA:WATCHER` (`Mapa_Directorios_y_Espacio_Servidor.md`, `Hardware y Servidores.md`, `Catálogo de Modelos Locales.md`).
 *   * Imprime tabla de `weighted_fan` verificando explícitamente `05_Filosofia_Arturo.md`, `07_API_y_Herramientas.md` y Top 10 hubs.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { VAULT_PATH, ROOT_DIR } = require('../../src/core/env');
const { leerVaultRecursivo } = require('../../src/core/vaultFs');
const cognitiveStore = require('../../src/modules/memory/cognitiveStore');
const {
    parseFrontmatter,
    shouldExcludeNote,
    sanitizeNoteContent
} = require('./lib/sanitizer');
const { selectHaystackNeedles } = require('./lib/schemas');

const SEED_EXCLUDED_BASENAMES = new Set([
    '000 - Índice Maestro.md',
    '000 - Indice Maestro.md',
    'Mapa_Directorios_y_Espacio_Servidor.md',
    'Mapa_Directorios.md',
    'Hardware y Servidores.md',
    'Catálogo de Modelos Locales.md',
    'Catalogo de Modelos Locales.md'
]);

const MEDIA_EXTENSIONS_REGEX = /\.(mp4|mov|avi|mkv|mp3|wav|ogg|png|jpg|jpeg|gif|webp|svg|pdf|zip)$/i;

function slugify(text) {
    return String(text || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\.md$/i, '')
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_|_$/g, '');
}

function isExcludedFromHebbianSeed(noteId) {
    if (!noteId) return true;
    const base = path.basename(String(noteId));
    if (SEED_EXCLUDED_BASENAMES.has(base)) return true;
    if (typeof cognitiveStore.isInfraAutoNote === 'function' && cognitiveStore.isInfraAutoNote(noteId)) {
        return true;
    }
    return false;
}

/**
 * Guarda de seguridad contra corrupción SQLite WAL sobre SMB en Windows.
 */
function assertSafeSqliteTarget(dbPath, { forceLocalDb = false } = {}) {
    const resolved = path.resolve(dbPath || cognitiveStore.DEFAULT_DB_PATH);
    const normLower = resolved.replace(/\//g, '\\').toLowerCase();
    const prodPathLower = path.resolve('Z:/Cerebro/data/cognitive.db').replace(/\//g, '\\').toLowerCase();
    const legacyProdPathLower = path.resolve('Z:/Cerebro/cognitive.db').replace(/\//g, '\\').toLowerCase();
    const defaultDbLower = path.resolve(cognitiveStore.DEFAULT_DB_PATH).replace(/\//g, '\\').toLowerCase();

    if (process.platform === 'win32') {
        // Nunca permitir tocar el cognitive.db real de producción en Z:\Cerebro desde Windows
        if (normLower === prodPathLower || normLower === legacyProdPathLower) {
            throw new Error(
                `[GUARDIA ANTI-SMB] PROHIBIDO acceder a la base de datos de producción (${resolved}) desde Windows/SMB. ` +
                'Ejecuta este script dentro del contenedor Linux con: ' +
                'docker exec -u 1000 Arturo-Cerebro node scripts/remodel/01_prepare.js --apply-seed'
            );
        }

        const isNetworkOrProdDrive = normLower.startsWith('z:\\')
            || normLower.startsWith('\\\\')
            || normLower === defaultDbLower;

        const tmpDirLower = path.resolve(os.tmpdir()).replace(/\//g, '\\').toLowerCase();
        const isInsideTmp = normLower.startsWith(tmpDirLower);

        if (isNetworkOrProdDrive && !isInsideTmp && !forceLocalDb) {
            throw new Error(
                `[GUARDIA ANTI-SMB] Abortado en Windows para proteger SQLite WAL (${resolved}). ` +
                'Ejecútalo en Linux vía: docker exec -u 1000 Arturo-Cerebro node scripts/remodel/01_prepare.js --apply-seed ' +
                '(o pasa --force-local-db únicamente sobre una base de datos local fuera de producción).'
            );
        }
    }

    return resolved;
}

/**
 * Asegura que el esquema SQLite tenga `note_metadata` y la tabla `fts_notes` de 5 columnas
 * compatible 1:1 con el contrato de `cognitiveStore.js`.
 */
function ensureCompatibleCognitiveSchema(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS note_metadata (
            note_id TEXT PRIMARY KEY,
            aliases TEXT NOT NULL DEFAULT '',
            note_role TEXT NOT NULL DEFAULT 'specific_technical',
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS hebbian_edges (
            src_id TEXT NOT NULL,
            dst_id TEXT NOT NULL,
            weight REAL NOT NULL DEFAULT 0.0,
            last_ts INTEGER NOT NULL,
            PRIMARY KEY (src_id, dst_id)
        );
        CREATE INDEX IF NOT EXISTS idx_hebb_dst ON hebbian_edges(dst_id);
    `);

    const ftsCols = db.prepare('PRAGMA table_info(fts_notes)').all();
    const hasAliasesCol = ftsCols.some(c => String(c.name).toLowerCase() === 'aliases');
    if (ftsCols.length > 0 && !hasAliasesCol) {
        db.exec(`
            DROP TABLE IF EXISTS fts_notes;
            CREATE VIRTUAL TABLE fts_notes USING fts5(
                note_id UNINDEXED,
                title,
                project_name,
                aliases,
                content,
                tokenize='unicode61'
            );
        `);
    } else if (ftsCols.length === 0) {
        db.exec(`
            CREATE VIRTUAL TABLE IF NOT EXISTS fts_notes USING fts5(
                note_id UNINDEXED,
                title,
                project_name,
                aliases,
                content,
                tokenize='unicode61'
            );
        `);
    }
}

/**
 * Calcula `weighted_fan` con `SUM(weight)` en SQL (sin usar columna inexistente en note_reputation).
 */
function computeWeightedFanSql(db, noteId) {
    if (typeof cognitiveStore.computeWeightedFan === 'function') {
        return Number(cognitiveStore.computeWeightedFan(db, noteId));
    }
    const row = db.prepare(
        'SELECT COALESCE(SUM(weight), 0) AS total_w FROM hebbian_edges WHERE src_id = ? OR dst_id = ?'
    ).get(String(noteId), String(noteId));
    return Number(row?.total_w || 0);
}

/**
 * Obtiene el Top N de notas con mayor `weighted_fan` en `hebbian_edges`.
 */
function getTopWeightedFanSql(db, limit = 10) {
    if (typeof cognitiveStore.getTopWeightedFan === 'function') {
        return cognitiveStore.getTopWeightedFan(db, limit);
    }
    const rows = db.prepare(`
        SELECT note_id, ROUND(SUM(weight), 4) AS weighted_fan, COUNT(*) AS degree
        FROM (
            SELECT src_id AS note_id, weight FROM hebbian_edges
            UNION ALL
            SELECT dst_id AS note_id, weight FROM hebbian_edges
        )
        GROUP BY note_id
        ORDER BY weighted_fan DESC, degree DESC, note_id ASC
        LIMIT ?
    `).all(Number(limit));

    return rows.map(r => ({
        note_id: r.note_id,
        weighted_fan: Number(r.weighted_fan || 0),
        degree: Number(r.degree || 0)
    }));
}

/**
 * Extrae `relacionados:` (resueltos por `id:` YAML) y `[[Wikilinks]]` de las notas de la Bóveda,
 * excluyendo `000 - Índice Maestro.md` y notas de `INFRA:WATCHER`.
 */
function extractSeedEdges(notes = []) {
    const byRelPath = new Map();
    const byYamlId = new Map();
    const byBasename = new Map();
    const bySlug = new Map();
    const byAlias = new Map();

    const parsedNotes = notes.map(n => {
        const ruta = String(n.ruta || '').replace(/\\/g, '/');
        const nombre = n.nombre || path.basename(ruta, '.md');
        const contenido = String(n.contenido || '');
        const parsed = parseFrontmatter(contenido);
        return {
            ...n,
            ruta,
            nombre,
            contenido,
            frontmatter: parsed.data,
            bodyWithoutAuto: parsed.body
        };
    });

    for (const n of parsedNotes) {
        byRelPath.set(n.ruta, n.ruta);
        byRelPath.set(n.ruta.toLowerCase(), n.ruta);
        byRelPath.set(n.ruta.replace(/\.md$/i, '').toLowerCase(), n.ruta);

        const baseLower = n.nombre.toLowerCase();
        if (!byBasename.has(baseLower)) {
            byBasename.set(baseLower, n.ruta);
        }

        const noteSlug = slugify(n.nombre);
        if (noteSlug && !bySlug.has(noteSlug)) {
            bySlug.set(noteSlug, n.ruta);
        }

        if (n.frontmatter.id) {
            const idKey = String(n.frontmatter.id).trim().toLowerCase();
            byYamlId.set(idKey, n.ruta);
        }

        for (const al of n.frontmatter.aliases || []) {
            const alKey = String(al || '').trim().toLowerCase();
            if (alKey && !byAlias.has(alKey)) {
                byAlias.set(alKey, n.ruta);
            }
        }
    }

    function resolveTarget(rawRef) {
        if (!rawRef) return null;
        const clean = String(rawRef).trim().replace(/\\/g, '/').replace(/^\/+/, '');
        if (!clean || MEDIA_EXTENSIONS_REGEX.test(clean)) return null;

        const lower = clean.toLowerCase();
        if (byYamlId.has(lower)) return byYamlId.get(lower);
        if (byRelPath.has(clean)) return byRelPath.get(clean);
        if (byRelPath.has(lower)) return byRelPath.get(lower);

        const baseNoExt = path.basename(clean, '.md').toLowerCase();
        if (byBasename.has(baseNoExt)) return byBasename.get(baseNoExt);
        if (byAlias.has(lower)) return byAlias.get(lower);
        if (byAlias.has(baseNoExt)) return byAlias.get(baseNoExt);

        const refSlug = slugify(baseNoExt);
        if (refSlug && bySlug.has(refSlug)) return bySlug.get(refSlug);

        return null;
    }

    const edgeMap = new Map();
    let yamlEdgesCount = 0;
    let wikilinkEdgesCount = 0;

    function addCanonicalEdge(a, b, sourceTag) {
        if (!a || !b || a === b) return;
        if (isExcludedFromHebbianSeed(a) || isExcludedFromHebbianSeed(b)) return;
        const [src_id, dst_id] = a < b ? [a, b] : [b, a];
        const key = `${src_id}:::${dst_id}`;
        if (!edgeMap.has(key)) {
            edgeMap.set(key, {
                src_id,
                dst_id,
                weight: 0.40,
                sources: new Set([sourceTag])
            });
            if (sourceTag === 'yaml_relacionados') yamlEdgesCount++;
            else wikilinkEdgesCount++;
        } else {
            edgeMap.get(key).sources.add(sourceTag);
        }
    }

    const wikilinkRegex = /\[\[([^\]|#\r\n]+)(?:#[^\]|\r\n]*)?(?:\|[^\]]*)?\]\]/g;

    for (const n of parsedNotes) {
        if (isExcludedFromHebbianSeed(n.ruta)) continue;

        // 1. YAML `relacionados:`
        for (const relRef of n.frontmatter.relacionados || []) {
            const target = resolveTarget(relRef);
            if (target) {
                addCanonicalEdge(n.ruta, target, 'yaml_relacionados');
            }
        }

        // 2. Markdown `[[Wikilinks]]`
        for (const match of n.bodyWithoutAuto.matchAll(wikilinkRegex)) {
            const rawTarget = match[1].trim();
            const target = resolveTarget(rawTarget);
            if (target) {
                addCanonicalEdge(n.ruta, target, 'wikilink');
            }
        }
    }

    const edges = Array.from(edgeMap.values()).map(e => ({
        src_id: e.src_id,
        dst_id: e.dst_id,
        weight: e.weight,
        sources: Array.from(e.sources)
    }));

    return {
        parsedNotes,
        edges,
        yamlEdgesCount,
        wikilinkEdgesCount
    };
}

function escapeXmlAttr(val) {
    return String(val ?? '')
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function escapeCdata(text) {
    return String(text ?? '').replace(/\]\]>/g, ']]]]><![CDATA[>');
}

const DEFAULT_MAX_NOTES_PER_PART = 70;
const DEFAULT_MAX_BYTES_PER_PART = 250 * 1024;

function getDefaultOutDir() {
    if (process.env.REMODEL_TMP_DIR && process.env.REMODEL_TMP_DIR.trim()) {
        return path.resolve(process.env.REMODEL_TMP_DIR.trim());
    }
    return path.join(ROOT_DIR, 'tmp');
}

function buildNoteXmlBlock(bn, oneBasedIndex) {
    return [
        `  <note index="${oneBasedIndex}" id="${escapeXmlAttr(bn.note_id)}" yaml_id="${escapeXmlAttr(bn.yaml_id)}" folder="${escapeXmlAttr(bn.folder)}" title="${escapeXmlAttr(bn.title)}">`,
        '<![CDATA[',
        escapeCdata(bn.sanitizedContent),
        ']]>',
        '  </note>'
    ].join('\n');
}

/**
 * Divide las notas del bundle en partes balanceadas de máximo `maxNotesPerPart` (70)
 * o `maxBytesPerPart` (250 KB) para evitar truncamientos de adjuntos grandes en Gemini Web.
 */
function partitionBundleNotes(bundleNotes = [], {
    maxNotesPerPart = DEFAULT_MAX_NOTES_PER_PART,
    maxBytesPerPart = DEFAULT_MAX_BYTES_PER_PART
} = {}) {
    if (!Array.isArray(bundleNotes) || bundleNotes.length === 0) {
        return [];
    }

    const noteLimit = Math.max(1, Number(maxNotesPerPart) || DEFAULT_MAX_NOTES_PER_PART);
    const byteLimit = Math.max(1024, Number(maxBytesPerPart) || DEFAULT_MAX_BYTES_PER_PART);
    const overheadBytes = 256;

    const prepared = bundleNotes.map((bn, idx) => {
        const xmlBlock = buildNoteXmlBlock(bn, idx + 1);
        return {
            index: idx + 1,
            note: bn,
            xmlBlock,
            bytes: Buffer.byteLength(xmlBlock, 'utf8') + 1
        };
    });

    const totalNotes = prepared.length;
    const totalBytes = prepared.reduce((acc, item) => acc + item.bytes, 0);
    const notePartsNeeded = Math.ceil(totalNotes / noteLimit);
    const bytePartsNeeded = Math.ceil(totalBytes / Math.max(1, byteLimit - overheadBytes));
    const minParts = Math.max(1, notePartsNeeded, bytePartsNeeded);
    const balanceByBytes = bytePartsNeeded > notePartsNeeded;
    const targetNotesPerPart = Math.ceil(totalNotes / minParts);
    const targetBytesPerPart = Math.ceil(totalBytes / minParts);

    const parts = [];
    let current = [];
    let currentBytes = overheadBytes;

    for (let i = 0; i < prepared.length; i++) {
        const item = prepared[i];
        const wouldExceedHardLimit = current.length > 0 && (
            (current.length + 1) > noteLimit
            || (currentBytes + item.bytes) > byteLimit
        );
        const remainingPartsToCreate = minParts - parts.length - 1;
        const remainingNotesAfterCurrent = prepared.length - i;
        const hitTarget = balanceByBytes
            ? (currentBytes + item.bytes) > (targetBytesPerPart + overheadBytes)
            : current.length >= targetNotesPerPart;
        const reachedBalancedTarget = current.length > 0
            && remainingPartsToCreate > 0
            && remainingNotesAfterCurrent >= remainingPartsToCreate
            && hitTarget;

        if (wouldExceedHardLimit || reachedBalancedTarget) {
            parts.push(current);
            current = [];
            currentBytes = overheadBytes;
        }

        current.push(item);
        currentBytes += item.bytes;
    }

    if (current.length > 0) {
        parts.push(current);
    }

    return parts;
}

/**
 * Ejecuta el paso `01_prepare.js` (programático o desde CLI).
 */
function runPrepare({
    vaultPath = VAULT_PATH,
    dbPath = cognitiveStore.DEFAULT_DB_PATH,
    outDir = getDefaultOutDir(),
    dryRun = true,
    applySeed = false,
    forceLocalDb = false,
    maxNotesPerPart = DEFAULT_MAX_NOTES_PER_PART,
    maxBytesPerPart = DEFAULT_MAX_BYTES_PER_PART,
    nowSec = Math.floor(Date.now() / 1000),
    silent = false
} = {}) {
    const isApply = Boolean(applySeed && !dryRun);

    // Si se pide --apply-seed, validar la guarda anti-SMB ANTES de abrir SQLite
    let resolvedDbPath = null;
    if (isApply) {
        resolvedDbPath = assertSafeSqliteTarget(dbPath, { forceLocalDb });
    }

    const rawNotes = leerVaultRecursivo(vaultPath, vaultPath, false)
        .filter(n => {
            const norm = String(n.ruta || '').replace(/\\/g, '/');
            // Excluir siempre _Reportes de la lectura del vault
            return !norm.toLowerCase().startsWith('_reportes/');
        })
        .sort((a, b) => String(a.ruta).localeCompare(String(b.ruta)));

    const { parsedNotes, edges, yamlEdgesCount, wikilinkEdgesCount } = extractSeedEdges(rawNotes);

    const excludedFiles = [];
    const allRedactions = [];
    const bundleNotes = [];

    for (const note of parsedNotes) {
        const excl = shouldExcludeNote(note.ruta, note.contenido);
        if (excl.exclude) {
            excludedFiles.push({ file: note.ruta, reason: excl.reason });
            continue;
        }

        const { sanitizedText, redactions } = sanitizeNoteContent(note.contenido, note.ruta, { stripAuto: true });
        if (redactions.length > 0) {
            allRedactions.push(...redactions);
        }

        bundleNotes.push({
            note_id: note.ruta,
            yaml_id: note.frontmatter.id || slugify(note.nombre),
            title: note.nombre,
            folder: path.posix.dirname(note.ruta) === '.' ? '' : path.posix.dirname(note.ruta),
            existing_aliases: note.frontmatter.aliases || [],
            sanitizedContent: sanitizedText.trim()
        });
    }

    if (!fs.existsSync(outDir)) {
        fs.mkdirSync(outDir, { recursive: true });
    }

    // 1. Construir tmp/vault_bundle.xml completo
    const generatedAt = new Date(nowSec * 1000).toISOString();
    const xmlParts = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<vault_bundle generated_at="${escapeXmlAttr(generatedAt)}" total_notes="${bundleNotes.length}">`
    ];

    bundleNotes.forEach((bn, idx) => {
        xmlParts.push(buildNoteXmlBlock(bn, idx + 1));
    });
    xmlParts.push('</vault_bundle>\n');

    const xmlContent = xmlParts.join('\n');
    const bundlePath = path.join(outDir, 'vault_bundle.xml');
    fs.writeFileSync(bundlePath, xmlContent, 'utf8');

    // 1b. Particionar automáticamente en tmp/vault_bundle_part1.xml..partN.xml (<= 70 notas o <= 250 KB)
    try {
        for (const existingName of fs.readdirSync(outDir)) {
            if (/^vault_bundle_part\d+\.xml$/i.test(existingName)) {
                fs.unlinkSync(path.join(outDir, existingName));
            }
        }
    } catch {
        // Ignorar errores al limpiar partes previas
    }

    const partitioned = partitionBundleNotes(bundleNotes, { maxNotesPerPart, maxBytesPerPart });
    const totalParts = partitioned.length;
    const bundleParts = [];
    const bundlePartsMeta = [];
    const bundlePartPaths = [];

    partitioned.forEach((items, partIdx) => {
        const partNum = partIdx + 1;
        const filename = `vault_bundle_part${partNum}.xml`;
        const partFullPath = path.join(outDir, filename);
        const partXml = [
            '<?xml version="1.0" encoding="UTF-8"?>',
            `<vault part="${partNum}" total_parts="${totalParts}" total_notes="${bundleNotes.length}" part_notes="${items.length}" generated_at="${escapeXmlAttr(generatedAt)}">`,
            ...items.map(it => it.xmlBlock),
            '</vault>\n'
        ].join('\n');

        fs.writeFileSync(partFullPath, partXml, 'utf8');
        const byteSize = Buffer.byteLength(partXml, 'utf8');
        bundleParts.push(filename);
        bundlePartPaths.push(partFullPath);
        bundlePartsMeta.push({
            filename,
            part: partNum,
            total_parts: totalParts,
            notes_count: items.length,
            bytes: byteSize,
            first_index: items[0].index,
            last_index: items[items.length - 1].index
        });
    });

    // 2. Construir tmp/manifest.json con muestras de Aguja en el Pajar (~#5, ~#90, ~#175) y bundle_parts
    const needles = selectHaystackNeedles(bundleNotes);
    const validNoteIds = parsedNotes.map(n => n.ruta);
    const bundleNoteIds = bundleNotes.map(n => n.note_id);

    const manifest = {
        generated_at: generatedAt,
        total_vault_notes: parsedNotes.length,
        total_bundle_notes: bundleNotes.length,
        excluded_count: excludedFiles.length,
        estimated_tokens: Math.ceil(xmlContent.length / 4),
        bundle_parts: bundleParts,
        bundle_parts_meta: bundlePartsMeta,
        valid_note_ids: validNoteIds,
        bundle_note_ids: bundleNoteIds,
        needles,
        notes: parsedNotes.map(n => {
            const isExcluded = excludedFiles.some(e => e.file === n.ruta);
            return {
                note_id: n.ruta,
                yaml_id: n.frontmatter.id || slugify(n.nombre),
                title: n.nombre,
                folder: path.posix.dirname(n.ruta) === '.' ? '' : path.posix.dirname(n.ruta),
                existing_aliases: n.frontmatter.aliases || [],
                excluded_from_bundle: isExcluded,
                is_seed_excluded: isExcludedFromHebbianSeed(n.ruta)
            };
        })
    };

    const manifestPath = path.join(outDir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    // 3. Construir tmp/redaction_audit.json (solo { file, line, category })
    const redactionAudit = {
        generated_at: generatedAt,
        excluded_files: excludedFiles,
        total_redactions: allRedactions.length,
        redactions: allRedactions.map(r => ({
            file: r.file,
            line: r.line,
            category: r.category
        }))
    };

    const auditPath = path.join(outDir, 'redaction_audit.json');
    fs.writeFileSync(auditPath, JSON.stringify(redactionAudit, null, 2), 'utf8');

    let seedReport = null;

    if (isApply) {
        const db = cognitiveStore.getCognitiveDb(resolvedDbPath);
        ensureCompatibleCognitiveSchema(db);

        let ftsCount = 0;
        let seededEdges = 0;

        cognitiveStore.runInTransaction(db, () => {
            const metaStmt = db.prepare('SELECT aliases FROM note_metadata WHERE note_id = ?');
            const delFtsStmt = db.prepare('DELETE FROM fts_notes WHERE note_id = ?');
            const insFtsStmt = db.prepare(
                'INSERT INTO fts_notes (note_id, title, project_name, aliases, content) VALUES (?, ?, ?, ?, ?)'
            );

            for (const n of parsedNotes) {
                const metaRow = metaStmt.get(n.ruta);
                const metaAliases = metaRow && metaRow.aliases ? String(metaRow.aliases) : '';
                const yamlAliases = (n.frontmatter.aliases || []).join(', ');
                const mergedAliases = Array.from(
                    new Set(
                        [metaAliases, yamlAliases]
                            .filter(Boolean)
                            .join(', ')
                            .split(',')
                            .map(s => s.trim())
                            .filter(Boolean)
                    )
                ).join(', ');

                delFtsStmt.run(n.ruta);
                insFtsStmt.run(
                    n.ruta,
                    n.nombre,
                    String(n.project_name || ''),
                    mergedAliases,
                    n.contenido
                );
                ftsCount++;
            }

            const upsertEdgeStmt = db.prepare(`
                INSERT INTO hebbian_edges (src_id, dst_id, weight, last_ts)
                VALUES (?, ?, 0.40, ?)
                ON CONFLICT(src_id, dst_id) DO UPDATE SET
                    weight = MAX(hebbian_edges.weight, excluded.weight),
                    last_ts = excluded.last_ts
            `);

            for (const edge of edges) {
                upsertEdgeStmt.run(edge.src_id, edge.dst_id, Number(nowSec));
                seededEdges++;
            }
        });

        const filosofiaNote = parsedNotes.find(n => path.basename(n.ruta) === '05_Filosofia_Arturo.md');
        const apiNote = parsedNotes.find(n => path.basename(n.ruta) === '07_API_y_Herramientas.md');

        const filosofiaId = filosofiaNote ? filosofiaNote.ruta : 'NUCLEO/05_Filosofia_Arturo.md';
        const apiId = apiNote ? apiNote.ruta : 'NUCLEO/07_API_y_Herramientas.md';

        const filosofiaFan = computeWeightedFanSql(db, filosofiaId);
        const apiFan = computeWeightedFanSql(db, apiId);
        const topHubs = getTopWeightedFanSql(db, 10);

        seedReport = {
            ftsBackfilled: ftsCount,
            seededEdges,
            yamlEdgesCount,
            wikilinkEdgesCount,
            filosofia: { note_id: filosofiaId, weighted_fan: filosofiaFan },
            apiHerramientas: { note_id: apiId, weighted_fan: apiFan },
            topHubs
        };

        if (!silent) {
            console.log('\n=== [01_PREPARE] REPORTE DE SIEMBRA HEBBIANA & WEIGHTED_FAN ===');
            console.log(`FTS5 backfill: ${ftsCount} notas | Aristas sembradas (w=0.40): ${seededEdges} (YAML=${yamlEdgesCount}, Wikilinks=${wikilinkEdgesCount})`);
            console.log(`Partes del bundle generadas en ${outDir} (${bundlePartsMeta.length}):`);
            for (const pm of bundlePartsMeta) {
                console.log(`  - ${pm.filename}: ${pm.notes_count} notas (#${pm.first_index}..#${pm.last_index}), ${(pm.bytes / 1024).toFixed(1)} KB`);
            }
            console.log(`Verificación explícita:`);
            console.log(`  - ${filosofiaId}: weighted_fan = ${filosofiaFan.toFixed(4)}`);
            console.log(`  - ${apiId}: weighted_fan = ${apiFan.toFixed(4)}`);
            console.log('\nTop 10 Hubs (weighted_fan):');
            console.table(topHubs);
        }
    } else if (!silent) {
        console.log('\n=== [01_PREPARE] DRY-RUN COMPLETADO (SQLite intacto) ===');
        console.log(`Notas totales en Bóveda: ${parsedNotes.length}`);
        console.log(`Notas incluidas en bundle XML: ${bundleNotes.length} (excluidas: ${excludedFiles.length})`);
        console.log(`Tokens estimados del bundle: ~${manifest.estimated_tokens} tokens (${xmlContent.length} bytes)`);
        console.log(`Partes del bundle generadas en ${outDir} (${bundlePartsMeta.length}):`);
        for (const pm of bundlePartsMeta) {
            console.log(`  - ${pm.filename}: ${pm.notes_count} notas (#${pm.first_index}..#${pm.last_index}), ${(pm.bytes / 1024).toFixed(1)} KB`);
        }
        console.log(`Redacciones en memoria aplicadas: ${allRedactions.length}`);
        console.log(`Aristas detectadas listas para sembrar: ${edges.length} (YAML=${yamlEdgesCount}, Wikilinks=${wikilinkEdgesCount})`);
    }

    return {
        mode: isApply ? 'apply-seed' : 'dry-run',
        bundlePath,
        bundlePartPaths,
        bundleParts,
        manifestPath,
        auditPath,
        manifest,
        redactionAudit,
        edges,
        seedReport
    };
}

function parseCliArgs(argv = process.argv.slice(2)) {
    const opts = {
        dryRun: true,
        applySeed: false,
        forceLocalDb: false,
        vaultPath: VAULT_PATH,
        dbPath: cognitiveStore.DEFAULT_DB_PATH,
        outDir: getDefaultOutDir()
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--apply-seed') {
            opts.applySeed = true;
            opts.dryRun = false;
        } else if (arg === '--dry-run') {
            opts.dryRun = true;
            opts.applySeed = false;
        } else if (arg === '--force-local-db') {
            opts.forceLocalDb = true;
        } else if (arg === '--vault-path' && argv[i + 1]) {
            opts.vaultPath = path.resolve(argv[++i]);
        } else if (arg === '--db-path' && argv[i + 1]) {
            opts.dbPath = path.resolve(argv[++i]);
        } else if (arg === '--out-dir' && argv[i + 1]) {
            opts.outDir = path.resolve(argv[++i]);
        }
    }

    return opts;
}

if (require.main === module) {
    try {
        const cliOpts = parseCliArgs();
        runPrepare(cliOpts);
    } catch (err) {
        console.error(`[01_PREPARE ERROR] ${err.message}`);
        process.exit(1);
    }
}

module.exports = {
    DEFAULT_MAX_NOTES_PER_PART,
    DEFAULT_MAX_BYTES_PER_PART,
    SEED_EXCLUDED_BASENAMES,
    getDefaultOutDir,
    partitionBundleNotes,
    isExcludedFromHebbianSeed,
    assertSafeSqliteTarget,
    ensureCompatibleCognitiveSchema,
    computeWeightedFanSql,
    getTopWeightedFanSql,
    extractSeedEdges,
    runPrepare,
    parseCliArgs
};

#!/usr/bin/env node
/**
 * scripts/remodel/03_validate_and_apply.js
 *
 * Bloque 3 y 4 del Pipeline de Remodelación Cognitiva:
 * - Guarda anti-SMB Windows idéntica a `01_prepare.js` si apunta a producción sin `--force-local-db`.
 * - Valida determinísticamente contra `tmp/manifest.json`:
 *   * Integridad referencial de todos los `note_id`, `src_id`, `dst_id`.
 *   * Aristas: `src_id !== dst_id`, `src_id < dst_id`, `confidence >= 0.85`, bloqueo de `general_philosophy`
 *     e índices maestros (`000 - Índice Maestro.md`) y notas de `INFRA:WATCHER`, máx 4 aristas nuevas por nota.
 *   * Higiene de aliases: máx 10/nota, `< 40` chars, caracteres seguros, DF cap relativo `<= 15%` de la bóveda
 *     + stoplist (`arturo`, `sistema`, `nota`, `configuracion`, `configuración`, `servidor`, `proyecto`,
 *     `archivo`, `datos`, `general`).
 *   * Registra todos los descartes en `tmp/rejected_items.log`.
 * - Ejecuta una única transacción `BEGIN IMMEDIATE ... COMMIT`:
 *   * Actualiza `note_metadata(note_id, aliases, note_role, updated_at)`.
 *   * Refresca `fts_notes` (5 columnas) con los aliases limpios.
 *   * Inserta `hebbian_edges` con `MAX(hebbian_edges.weight, 0.35)` y `last_ts`.
 *   * CERO toques a `lints_model` ni `access_log`.
 * - Genera `_Reportes/Plan_Remodelacion_Boveda.md` (NO en `Borradores/`!) con checkboxes (`- [ ]`):
 *   resumen de impacto + Top 10 `weighted_fan`, contradicciones (con citas literales), fusiones y limpieza estructural.
 */

const fs = require('fs');
const path = require('path');
const { VAULT_PATH } = require('../../src/core/env');
const cognitiveStore = require('../../src/modules/memory/cognitiveStore');
const {
    VALID_NOTE_ROLES,
    VALID_EDGE_RELATIONS,
    ALIAS_STOPLIST,
    MASTER_INDEX_NAMES
} = require('./lib/schemas');
const {
    getDefaultOutDir,
    assertSafeSqliteTarget,
    ensureCompatibleCognitiveSchema,
    computeWeightedFanSql,
    getTopWeightedFanSql,
    isExcludedFromHebbianSeed
} = require('./01_prepare');

const SAFE_ALIAS_REGEX = /^[\p{L}\p{N}\s._/-]+$/u;
const DEFAULT_DF_CAP_RATIO = 0.15;
const DEFAULT_MIN_EDGE_CONFIDENCE = 0.85;
const DEFAULT_MAX_EDGES_PER_NOTE = 4;
const DEFAULT_MAX_ALIASES_PER_NOTE = 10;

function normalizeStoplistToken(str) {
    return String(str || '')
        .trim()
        .toLowerCase();
}

function normalizeAccentless(str) {
    return String(str || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toLowerCase();
}

const ACCENTLESS_STOPLIST = new Set(
    Array.from(ALIAS_STOPLIST).map(normalizeAccentless)
);

function isStoplistAlias(alias) {
    const low = normalizeStoplistToken(alias);
    const noAcc = normalizeAccentless(alias);
    return ALIAS_STOPLIST.has(low) || ACCENTLESS_STOPLIST.has(noAcc);
}

function isPhilosophyOrIndexNote(noteId, roleMap = new Map()) {
    if (!noteId) return true;
    const base = path.basename(String(noteId));
    if (MASTER_INDEX_NAMES.has(base)) return true;
    if (isExcludedFromHebbianSeed(noteId)) return true;
    if (base === '05_Filosofia_Arturo.md' || base === '08_Pensamiento_Sistemico_y_Ontologia.md') {
        return true;
    }
    const role = roleMap.get(String(noteId));
    return role === 'general_philosophy';
}

/**
 * Valida y filtra la Pasada 1 (aliases + note_role) aplicando higiene, stoplist y DF cap <= 15%.
 */
function validateAndCleanPass1(pass1Payload, manifest, {
    dfCapRatio = DEFAULT_DF_CAP_RATIO,
    maxAliasesPerNote = DEFAULT_MAX_ALIASES_PER_NOTE
} = {}) {
    const validIds = new Set((manifest.valid_note_ids || []).map(String));
    const totalVaultNotes = Math.max(1, Number(manifest.total_vault_notes || validIds.size || 1));
    const rawNotes = Array.isArray(pass1Payload?.notes)
        ? pass1Payload.notes
        : (Array.isArray(pass1Payload) ? pass1Payload : []);

    const rejectedLogs = [];
    const preCleanedByNote = new Map();

    // Fase 1: Validación por nota (integridad referencial, rol, longitud <40, caracteres seguros, stoplist)
    for (const item of rawNotes) {
        if (!item || typeof item !== 'object') continue;
        const noteId = String(item.note_id || '').trim();
        if (!validIds.has(noteId)) {
            rejectedLogs.push(`[PASS1][NOTE_REJECTED] note_id="${noteId}" reason="not_in_manifest"`);
            continue;
        }

        let noteRole = String(item.note_role || 'specific_technical').trim();
        if (!VALID_NOTE_ROLES.includes(noteRole)) {
            rejectedLogs.push(`[PASS1][ROLE_FALLBACK] note_id="${noteId}" invalid_role="${noteRole}" -> "specific_technical"`);
            noteRole = 'specific_technical';
        }

        const rawAliases = Array.isArray(item.aliases) ? item.aliases : [];
        const uniqueForNote = [];
        const seenLower = new Set();

        for (const rawAl of rawAliases) {
            const alias = String(rawAl ?? '').trim().replace(/\s+/g, ' ');
            if (!alias) continue;

            if (alias.length < 2 || alias.length >= 40) {
                rejectedLogs.push(`[PASS1][ALIAS_REJECTED] note_id="${noteId}" alias="${alias}" reason="length_out_of_bounds(${alias.length})"`);
                continue;
            }

            if (!SAFE_ALIAS_REGEX.test(alias)) {
                rejectedLogs.push(`[PASS1][ALIAS_REJECTED] note_id="${noteId}" alias="${alias}" reason="unsafe_characters"`);
                continue;
            }

            if (isStoplistAlias(alias)) {
                rejectedLogs.push(`[PASS1][ALIAS_REJECTED] note_id="${noteId}" alias="${alias}" reason="stoplist"`);
                continue;
            }

            const key = normalizeAccentless(alias);
            if (seenLower.has(key)) {
                continue;
            }
            seenLower.add(key);
            uniqueForNote.push({ raw: alias, key });
        }

        preCleanedByNote.set(noteId, {
            note_id: noteId,
            note_role: noteRole,
            candidates: uniqueForNote
        });
    }

    // Fase 2: Calcular Document Frequency (DF) en toda la bóveda y aplicar DF cap <= 15%
    const dfCounts = new Map();
    for (const entry of preCleanedByNote.values()) {
        for (const cand of entry.candidates) {
            dfCounts.set(cand.key, (dfCounts.get(cand.key) || 0) + 1);
        }
    }

    const cleanedNotes = [];
    const roleMap = new Map();
    let acceptedAliasesCount = 0;

    for (const entry of preCleanedByNote.values()) {
        const survivers = [];
        for (const cand of entry.candidates) {
            const df = dfCounts.get(cand.key) || 1;
            const ratio = df / totalVaultNotes;
            if (ratio > dfCapRatio) {
                rejectedLogs.push(
                    `[PASS1][ALIAS_REJECTED] note_id="${entry.note_id}" alias="${cand.raw}" ` +
                    `reason="df_cap_exceeded(df=${df}/${totalVaultNotes}, ratio=${(ratio * 100).toFixed(1)}% > ${(dfCapRatio * 100).toFixed(1)}%)"`
                );
                continue;
            }
            if (survivers.length >= maxAliasesPerNote) {
                rejectedLogs.push(
                    `[PASS1][ALIAS_REJECTED] note_id="${entry.note_id}" alias="${cand.raw}" reason="max_${maxAliasesPerNote}_aliases_per_note"`
                );
                continue;
            }
            survivers.push(cand.raw);
        }

        acceptedAliasesCount += survivers.length;
        roleMap.set(entry.note_id, entry.note_role);
        cleanedNotes.push({
            note_id: entry.note_id,
            note_role: entry.note_role,
            aliases: survivers
        });
    }

    return {
        cleanedNotes,
        roleMap,
        acceptedAliasesCount,
        rejectedLogs
    };
}

/**
 * Valida y filtra las aristas de Pasada 2 contra el manifiesto y las reglas de negocio:
 * - Integridad referencial
 * - src_id !== dst_id
 * - src_id < dst_id
 * - confidence >= 0.85
 * - Bloqueo de general_philosophy, índice maestro e INFRA:WATCHER
 * - Máx 4 aristas nuevas por nota
 */
function validateAndCleanPass2(pass2Payload, manifest, roleMap = new Map(), {
    minConfidence = DEFAULT_MIN_EDGE_CONFIDENCE,
    maxEdgesPerNote = DEFAULT_MAX_EDGES_PER_NOTE
} = {}) {
    const validIds = new Set((manifest.valid_note_ids || []).map(String));
    const rawEdges = Array.isArray(pass2Payload?.edges)
        ? pass2Payload.edges
        : (Array.isArray(pass2Payload) ? pass2Payload : []);

    const rejectedLogs = [];
    const validCandidates = [];

    for (const edge of rawEdges) {
        if (!edge || typeof edge !== 'object') continue;
        const srcId = String(edge.src_id || '').trim();
        const dstId = String(edge.dst_id || '').trim();
        const relation = String(edge.relation || 'integrates_with').trim();
        const confidence = Number(edge.confidence);
        const reason = String(edge.reason || '').trim();

        if (!validIds.has(srcId) || !validIds.has(dstId)) {
            rejectedLogs.push(`[PASS2][EDGE_REJECTED] src="${srcId}" dst="${dstId}" reason="referential_integrity"`);
            continue;
        }

        if (srcId === dstId) {
            rejectedLogs.push(`[PASS2][EDGE_REJECTED] src="${srcId}" dst="${dstId}" reason="self_loop"`);
            continue;
        }

        if (!(srcId < dstId)) {
            rejectedLogs.push(`[PASS2][EDGE_REJECTED] src="${srcId}" dst="${dstId}" reason="non_canonical_order(src_id_must_be_less_than_dst_id)"`);
            continue;
        }

        if (!VALID_EDGE_RELATIONS.includes(relation)) {
            rejectedLogs.push(`[PASS2][EDGE_REJECTED] src="${srcId}" dst="${dstId}" reason="invalid_relation(${relation})"`);
            continue;
        }

        if (!Number.isFinite(confidence) || confidence < minConfidence || confidence > 1.0) {
            rejectedLogs.push(`[PASS2][EDGE_REJECTED] src="${srcId}" dst="${dstId}" reason="confidence_below_threshold(${edge.confidence} < ${minConfidence})"`);
            continue;
        }

        if (isPhilosophyOrIndexNote(srcId, roleMap) || isPhilosophyOrIndexNote(dstId, roleMap)) {
            rejectedLogs.push(`[PASS2][EDGE_REJECTED] src="${srcId}" dst="${dstId}" reason="blocked_general_philosophy_or_index"`);
            continue;
        }

        validCandidates.push({
            src_id: srcId,
            dst_id: dstId,
            relation,
            confidence,
            reason
        });
    }

    // Ordenar por mayor confianza primero antes de aplicar el tope de 4 aristas nuevas por nota
    validCandidates.sort((a, b) => b.confidence - a.confidence || a.src_id.localeCompare(b.src_id));

    const acceptedEdges = [];
    const seenPairs = new Set();
    const degreeByNote = new Map();

    for (const cand of validCandidates) {
        const pairKey = `${cand.src_id}:::${cand.dst_id}`;
        if (seenPairs.has(pairKey)) {
            rejectedLogs.push(`[PASS2][EDGE_REJECTED] src="${cand.src_id}" dst="${cand.dst_id}" reason="duplicate_edge"`);
            continue;
        }

        const srcCount = degreeByNote.get(cand.src_id) || 0;
        const dstCount = degreeByNote.get(cand.dst_id) || 0;
        if (srcCount >= maxEdgesPerNote || dstCount >= maxEdgesPerNote) {
            rejectedLogs.push(
                `[PASS2][EDGE_REJECTED] src="${cand.src_id}" dst="${cand.dst_id}" reason="max_${maxEdgesPerNote}_edges_per_note_exceeded"`
            );
            continue;
        }

        seenPairs.add(pairKey);
        degreeByNote.set(cand.src_id, srcCount + 1);
        degreeByNote.set(cand.dst_id, dstCount + 1);
        acceptedEdges.push(cand);
    }

    return {
        acceptedEdges,
        rejectedLogs
    };
}

/**
 * Construye el reporte Markdown `_Reportes/Plan_Remodelacion_Boveda.md` con checkboxes (`- [ ]`).
 */
function buildRemodelPlanMarkdown({
    generatedAt,
    manifest,
    cleanedNotes,
    acceptedAliasesCount,
    acceptedEdges,
    rejectedCount,
    topHubs,
    pass3Data,
    pass4Data
}) {
    const roleCounts = {
        specific_technical: 0,
        project_hub: 0,
        general_philosophy: 0,
        log_or_draft: 0
    };
    for (const n of cleanedNotes) {
        roleCounts[n.note_role] = (roleCounts[n.note_role] || 0) + 1;
    }

    const lines = [
        '---',
        'tipo: reporte_remodelacion',
        `fecha_generacion: ${generatedAt.slice(0, 10)}`,
        'vectorizar: false',
        '---',
        '',
        '# Plan de Remodelación Cognitiva de la Bóveda',
        '',
        `> Generado automáticamente el \`${generatedAt}\`. Este plan **no modifica archivos Markdown existentes** de la Bóveda; presenta hallazgos auditables con casillas de verificación para revisión de Ronald.`,
        '',
        '## 1. Resumen de Impacto en Memoria Cognitiva (SQLite)',
        '',
        `- **Notas totales en manifiesto:** ${manifest.total_vault_notes || cleanedNotes.length}`,
        `- **Notas actualizadas en \`note_metadata\` y \`fts_notes\`:** ${cleanedNotes.length}`,
        `- **Aliases semánticos inyectados (tras DF cap <= 15% y stoplist):** ${acceptedAliasesCount}`,
        `- **Aristas técnicas nuevas en \`hebbian_edges\` (\`w >= 0.35\`, \`conf >= 0.85\`):** ${acceptedEdges.length}`,
        `- **Elementos descartados por validación determinista:** ${rejectedCount} (ver \`tmp/rejected_items.log\`)`,
        `- **Distribución de roles (\`note_role\`):**`,
        `  - \`specific_technical\`: ${roleCounts.specific_technical}`,
        `  - \`project_hub\`: ${roleCounts.project_hub}`,
        `  - \`general_philosophy\`: ${roleCounts.general_philosophy}`,
        `  - \`log_or_draft\`: ${roleCounts.log_or_draft}`,
        '',
        '### Top 10 Hubs por `weighted_fan` (`SUM(weight)`)',
        '',
        '| # | Nota (`note_id`) | `weighted_fan` | Grado (`degree`) |',
        '|---|---|---|---|'
    ];

    if (topHubs.length === 0) {
        lines.push('| - | *(Sin aristas registradas)* | 0.0000 | 0 |');
    } else {
        topHubs.forEach((h, idx) => {
            lines.push(`| ${idx + 1} | \`${h.note_id}\` | ${Number(h.weighted_fan).toFixed(4)} | ${h.degree ?? '-'} |`);
        });
    }

    // Sección 2: Contradicciones con citas literales
    lines.push('', '## 2. Contradicciones Detectadas (con Citas Literales)', '');
    const contradictions = Array.isArray(pass3Data?.contradictions) ? pass3Data.contradictions : [];
    if (contradictions.length === 0) {
        lines.push('- [ ] *(Sin contradicciones pendientes)*');
    } else {
        for (const c of contradictions) {
            lines.push(
                `- [ ] **Conflicto entre \`${c.note_a}\` y \`${c.note_b}\`**: ${c.description || 'Revisar discrepancia técnica'}`,
                `  - Cita literal en \`${c.note_a}\`: *"${c.quote_a}"*`,
                `  - Cita literal en \`${c.note_b}\`: *"${c.quote_b}"*`
            );
        }
    }

    // Sección 3: Fusiones sugeridas
    lines.push('', '## 3. Fusiones Sugeridas (`merges`)', '');
    const merges = Array.isArray(pass3Data?.merges) ? pass3Data.merges : [];
    if (merges.length === 0) {
        lines.push('- [ ] *(Sin fusiones pendientes)*');
    } else {
        for (const m of merges) {
            const dups = (m.duplicate_ids || []).map(d => `\`${d}\``).join(', ');
            lines.push(`- [ ] **Fusionar** ${dups} dentro de \`${m.primary_id}\` — ${m.reason || 'Contenido solapado'}`);
        }
    }

    // Sección 4: Limpieza estructural (Stale/Empty, Taxonomía, Monolitos, Huérfanas)
    lines.push('', '## 4. Limpieza Estructural y Taxonomía', '');

    lines.push('### 4.1 Notas Obsoletas o Vacías (`stale_or_empty`)', '');
    const staleList = Array.isArray(pass3Data?.stale_or_empty) ? pass3Data.stale_or_empty : [];
    if (staleList.length === 0) {
        lines.push('- [ ] *(Sin notas obsoletas detectadas)*');
    } else {
        for (const s of staleList) {
            lines.push(`- [ ] \`${s.note_id}\` (**${s.recommendation || 'revisar'}**): ${s.issue}`);
        }
    }

    lines.push('', '### 4.2 Reubicación Taxonómica (`taxonomy_issues`)', '');
    const taxonomyList = Array.isArray(pass4Data?.taxonomy_issues) ? pass4Data.taxonomy_issues : [];
    if (taxonomyList.length === 0) {
        lines.push('- [ ] *(Sin cambios de carpeta sugeridos)*');
    } else {
        for (const t of taxonomyList) {
            lines.push(`- [ ] Mover \`${t.note_id}\` de \`${t.current_folder}\` a \`${t.suggested_folder}\` — ${t.reason}`);
        }
    }

    lines.push('', '### 4.3 División de Monolitos (`monoliths`)', '');
    const monoliths = Array.isArray(pass4Data?.monoliths) ? pass4Data.monoliths : [];
    if (monoliths.length === 0) {
        lines.push('- [ ] *(Sin monolitos críticos detectados)*');
    } else {
        for (const m of monoliths) {
            const splits = (m.suggested_splits || []).map(s => `\`${s}\``).join(', ');
            lines.push(`- [ ] Dividir \`${m.note_id}\` en: ${splits || 'sub-notas'} — ${m.reason}`);
        }
    }

    lines.push('', '### 4.4 Conexión de Notas Huérfanas (`orphans`)', '');
    const orphans = Array.isArray(pass4Data?.orphans) ? pass4Data.orphans : [];
    if (orphans.length === 0) {
        lines.push('- [ ] *(Sin notas huérfanas detectadas)*');
    } else {
        for (const o of orphans) {
            const links = (o.suggested_links || []).map(l => `\`${l}\``).join(', ');
            lines.push(`- [ ] Conectar \`${o.note_id}\` con ${links || 'nodos relacionados'} — ${o.reason}`);
        }
    }

    lines.push('');
    return lines.join('\n');
}

/**
 * Ejecuta la validación determinista, aplica los cambios en una única transacción SQLite
 * y escribe `_Reportes/Plan_Remodelacion_Boveda.md`.
 */
function runValidateAndApply({
    vaultPath = VAULT_PATH,
    dbPath = cognitiveStore.DEFAULT_DB_PATH,
    outDir = getDefaultOutDir(),
    dryRun = false,
    forceLocalDb = false,
    nowSec = Math.floor(Date.now() / 1000),
    silent = false
} = {}) {
    let resolvedDbPath = null;
    if (!dryRun) {
        resolvedDbPath = assertSafeSqliteTarget(dbPath, { forceLocalDb });
    }

    const manifestPath = path.join(outDir, 'manifest.json');
    const pass1Path = path.join(outDir, 'pass_1.json');
    const pass2Path = path.join(outDir, 'pass_2.json');
    const pass3Path = path.join(outDir, 'pass_3.json');
    const pass4Path = path.join(outDir, 'pass_4.json');

    if (!fs.existsSync(manifestPath)) {
        throw new Error(`No existe ${manifestPath}. Ejecuta primero 01_prepare.js.`);
    }
    if (!fs.existsSync(pass1Path) || !fs.existsSync(pass2Path)) {
        throw new Error(`Faltan checkpoints de análisis en ${outDir} (pass_1.json / pass_2.json). Ejecuta 02_analyze_gemini.js.`);
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const pass1Raw = JSON.parse(fs.readFileSync(pass1Path, 'utf8'));
    const pass2Raw = JSON.parse(fs.readFileSync(pass2Path, 'utf8'));
    const pass3Raw = fs.existsSync(pass3Path)
        ? JSON.parse(fs.readFileSync(pass3Path, 'utf8'))
        : { merges: [], contradictions: [], stale_or_empty: [] };
    const pass4Raw = fs.existsSync(pass4Path)
        ? JSON.parse(fs.readFileSync(pass4Path, 'utf8'))
        : { taxonomy_issues: [], monoliths: [], orphans: [] };

    // 1. Validar Pasada 1 (Aliases + Roles)
    const {
        cleanedNotes,
        roleMap,
        acceptedAliasesCount,
        rejectedLogs: p1Rejected
    } = validateAndCleanPass1(pass1Raw, manifest);

    // 2. Validar Pasada 2 (Aristas nuevas, confidence >= 0.85, src_id < dst_id, bloqueo general_philosophy/índices)
    const {
        acceptedEdges,
        rejectedLogs: p2Rejected
    } = validateAndCleanPass2(pass2Raw, manifest, roleMap);

    const allRejectedLogs = [...p1Rejected, ...p2Rejected];
    const rejectedLogPath = path.join(outDir, 'rejected_items.log');
    fs.writeFileSync(
        rejectedLogPath,
        allRejectedLogs.length > 0 ? `${allRejectedLogs.join('\n')}\n` : '',
        'utf8'
    );

    const manifestNotesById = new Map(
        (manifest.notes || []).map(n => [String(n.note_id), n])
    );

    let topHubs = [];
    let metadataUpserted = 0;
    let ftsRefreshed = 0;
    let edgesUpserted = 0;

    if (!dryRun) {
        const db = cognitiveStore.getCognitiveDb(resolvedDbPath);
        ensureCompatibleCognitiveSchema(db);

        // Transacción única BEGIN IMMEDIATE ... COMMIT
        // CERO toques a lints_model ni access_log
        cognitiveStore.runInTransaction(db, () => {
            const upsertMetaStmt = db.prepare(`
                INSERT INTO note_metadata (note_id, aliases, note_role, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(note_id) DO UPDATE SET
                    aliases = excluded.aliases,
                    note_role = excluded.note_role,
                    updated_at = excluded.updated_at
            `);

            const selectFtsStmt = db.prepare(
                'SELECT title, project_name, content FROM fts_notes WHERE note_id = ?'
            );
            const deleteFtsStmt = db.prepare('DELETE FROM fts_notes WHERE note_id = ?');
            const insertFtsStmt = db.prepare(
                'INSERT INTO fts_notes (note_id, title, project_name, aliases, content) VALUES (?, ?, ?, ?, ?)'
            );

            for (const note of cleanedNotes) {
                const mInfo = manifestNotesById.get(note.note_id);
                const yamlAliases = Array.isArray(mInfo?.existing_aliases) ? mInfo.existing_aliases : [];
                const mergedAliasesList = Array.from(
                    new Set([...yamlAliases, ...note.aliases].map(a => String(a || '').trim()).filter(Boolean))
                );
                const aliasesStr = mergedAliasesList.join(', ');

                upsertMetaStmt.run(
                    note.note_id,
                    aliasesStr,
                    note.note_role,
                    Number(nowSec)
                );
                metadataUpserted++;

                // Refrescar fts_notes con los aliases limpios
                const existingFts = selectFtsStmt.get(note.note_id);
                let title = existingFts?.title || mInfo?.title || path.basename(note.note_id, '.md');
                let projectName = existingFts?.project_name || '';
                let content = existingFts?.content;

                if (content === undefined || content === null) {
                    const diskPath = path.join(vaultPath, note.note_id);
                    if (fs.existsSync(diskPath)) {
                        try {
                            content = fs.readFileSync(diskPath, 'utf8');
                        } catch {
                            content = '';
                        }
                    } else {
                        content = '';
                    }
                }

                deleteFtsStmt.run(note.note_id);
                insertFtsStmt.run(
                    note.note_id,
                    String(title),
                    String(projectName),
                    aliasesStr,
                    String(content)
                );
                ftsRefreshed++;
            }

            const upsertEdgeStmt = db.prepare(`
                INSERT INTO hebbian_edges (src_id, dst_id, weight, last_ts)
                VALUES (?, ?, 0.35, ?)
                ON CONFLICT(src_id, dst_id) DO UPDATE SET
                    weight = MAX(hebbian_edges.weight, excluded.weight),
                    last_ts = excluded.last_ts
            `);

            for (const edge of acceptedEdges) {
                upsertEdgeStmt.run(edge.src_id, edge.dst_id, Number(nowSec));
                edgesUpserted++;
            }
        });

        topHubs = getTopWeightedFanSql(db, 10);
    }

    // 3. Generar _Reportes/Plan_Remodelacion_Boveda.md (NUNCA en Borradores/)
    const reportesDir = path.join(vaultPath, '_Reportes');
    if (!fs.existsSync(reportesDir)) {
        fs.mkdirSync(reportesDir, { recursive: true });
    }
    const reportPath = path.join(reportesDir, 'Plan_Remodelacion_Boveda.md');
    const generatedAt = new Date(nowSec * 1000).toISOString();

    const markdownReport = buildRemodelPlanMarkdown({
        generatedAt,
        manifest,
        cleanedNotes,
        acceptedAliasesCount,
        acceptedEdges,
        rejectedCount: allRejectedLogs.length,
        topHubs,
        pass3Data: pass3Raw,
        pass4Data: pass4Raw
    });

    fs.writeFileSync(reportPath, markdownReport, 'utf8');

    if (!silent) {
        console.log('\n=== [03_VALIDATE_AND_APPLY] REMODELACIÓN COGNITIVA COMPLETADA ===');
        console.log(`Modo: ${dryRun ? 'dry-run' : 'apply'}`);
        console.log(`note_metadata actualizadas: ${metadataUpserted} | fts_notes refrescadas: ${ftsRefreshed}`);
        console.log(`Aliases aceptados: ${acceptedAliasesCount} | Aristas nuevas (w>=0.35): ${edgesUpserted}`);
        console.log(`Descartes registrados en ${rejectedLogPath}: ${allRejectedLogs.length}`);
        console.log(`Plan Markdown generado en: ${reportPath}`);
    }

    return {
        mode: dryRun ? 'dry-run' : 'apply',
        metadataUpserted,
        ftsRefreshed,
        acceptedAliasesCount,
        edgesUpserted,
        rejectedCount: allRejectedLogs.length,
        rejectedLogPath,
        reportPath,
        topHubs,
        cleanedNotes,
        acceptedEdges
    };
}

function parseCliArgs(argv = process.argv.slice(2)) {
    const opts = {
        dryRun: false,
        forceLocalDb: false,
        vaultPath: VAULT_PATH,
        dbPath: cognitiveStore.DEFAULT_DB_PATH,
        outDir: getDefaultOutDir()
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--dry-run') {
            opts.dryRun = true;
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
        runValidateAndApply(cliOpts);
    } catch (err) {
        console.error(`[03_VALIDATE_AND_APPLY ERROR] ${err.message}`);
        process.exit(1);
    }
}

module.exports = {
    DEFAULT_DF_CAP_RATIO,
    DEFAULT_MIN_EDGE_CONFIDENCE,
    DEFAULT_MAX_EDGES_PER_NOTE,
    DEFAULT_MAX_ALIASES_PER_NOTE,
    isStoplistAlias,
    isPhilosophyOrIndexNote,
    validateAndCleanPass1,
    validateAndCleanPass2,
    buildRemodelPlanMarkdown,
    runValidateAndApply,
    parseCliArgs,
    computeWeightedFanSql
};

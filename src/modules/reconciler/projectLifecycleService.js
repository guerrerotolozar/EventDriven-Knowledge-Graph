/**
 * src/modules/reconciler/projectLifecycleService.js
 *
 * Motor de Olvido Asistido de Proyectos (Curvas Continuas + Noisy-OR + Soft-Purge Reversible):
 * - Evalúa EXCLUSIVAMENTE proyectos (`OPERACIONES/Proyectos/**` o YAML `tipo: proyecto`),
 *   con inmunidad absoluta para `Conceptos/`, `Herramientas/`, `NUCLEO/`, `VIDA/`, `Media/` y `_Reportes/`.
 * - Calcula Señal Humana H(p) (ACT-R + decaimiento exponencial adaptado por `snooze_multiplier`)
 *   y Señal de Servidor S(p) (Docker `running=1.0`/`stopped=0.35`/`ausente=0.0`, `git log -n 1` O(1)
 *   excluyendo `@bot`/`BotTrading`, `fs.statSync` puntual sobre anclas YAML).
 * - Combina ambas en Vitalidad Compuesta Noisy-OR: V(p) = 1 - (1 - H(p)) * (1 - S(p)).
 * - Dispara revisión prospectiva cuando V(p) < 0.25 y nowSec >= next_review_ts, con anti-spam
 *   (máx. 1 nueva propuesta por ciclo de 24h y tope de 2 pendientes simultáneas).
 * - Resuelve decisiones humanas (`keep_alive`, `extract_concepts_only`, `approve_purge`)
 *   sin tocar jamás `Conceptos/`, `Herramientas/` ni `NUCLEO/`.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { VAULT_PATH, resolveAliasPath } = require('../../core/env');
const { leerVaultRecursivo } = require('../../core/vaultFs');
const cognitiveStore = require('../memory/cognitiveStore');

const TRIGGER_TYPE_PROJECT_DECAY = 'project_decay_review';
const DEFAULT_VITALITY_THRESHOLD = 0.25;
const DEFAULT_MAX_NEW_PER_CYCLE = 1;
const DEFAULT_MAX_ACTIVE_PENDING = 2;
const DEFAULT_NOTIFICATION_COOLDOWN_SEC = 24 * 3600;
const BASE_REVIEW_DAYS = 30;
const MAX_SNOOZE_MULTIPLIER = 6.0;

const IMMUNE_PATH_SEGMENTS = [
    'operaciones/conceptos/',
    'operaciones/herramientas/',
    'nucleo/',
    'núcleo/',
    'vida/',
    'media/',
    '_reportes/'
];

const CORE_ORGAN_YAML_IDS = new Set([
    'proyecto.arturo',
    'proyecto.memoria_episodica'
]);

const CORE_ORGAN_BASENAMES = new Set([
    'arturo.md',
    'memoria episódica.md',
    'memoria episodica.md'
]);

function normalizePath(p) {
    return String(p || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * Canonicaliza una ruta relativa dentro de la bóveda rechazando traversal (..), rutas absolutas y nul bytes.
 */
function canonicalizeVaultRelPath(rawPath) {
    if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0')) return null;
    const raw = rawPath.trim().replace(/\\/g, '/');
    if (!raw || raw.startsWith('/') || raw.startsWith('~') || /^[a-zA-Z]:/.test(raw)) return null;
    const rawSegments = raw.split('/').filter(Boolean);
    if (rawSegments.length === 0 || rawSegments.includes('..')) return null;

    const normalized = path.posix.normalize(rawSegments.join('/'));
    if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.split('/').includes('..')) {
        return null;
    }
    return normalized;
}

function clamp01(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(1, n));
}

function isBotTradingPath(rawVal) {
    const s = String(rawVal || '').toLowerCase();
    return s === '@bot' || s.startsWith('@bot/') || s.includes('bottrading');
}

function sanitizeFilenameSlug(name) {
    return String(name || 'proyecto')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 64) || 'proyecto';
}

/**
 * Extrae metadatos relevantes del frontmatter YAML (id, tipo, estado, anclas, relacionados)
 * y enlaces a Conceptos/Herramientas del cuerpo Markdown.
 */
function parseProjectNoteMetadata(rawContent = '') {
    const raw = String(rawContent || '');
    const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    const fm = fmMatch ? fmMatch[1] : '';

    const idMatch = fm.match(/^id:\s*["']?([^"'\r\n#]+)["']?/m);
    const tipoMatch = fm.match(/^tipo:\s*["']?([^"'\r\n#]+)["']?/m);
    const estadoMatch = fm.match(/^estado:\s*["']?([^"'\r\n#]+)["']?/m);

    const anchors = [];
    for (const m of fm.matchAll(/^\s*-\s+(ruta|glob|carpeta|repo|contenedor|servicio|url):\s*["']?([^"'\r\n]+)["']?/gm)) {
        anchors.push({
            type: m[1].trim().toLowerCase(),
            value: m[2].trim()
        });
    }

    const relacionados = [];
    const relBlock = fm.match(/^relacionados:\s*\r?\n((?:[ \t]+-\s+.*(?:\r?\n|$))*)/m);
    if (relBlock) {
        for (const ln of relBlock[1].split(/\r?\n/)) {
            const m = ln.match(/^[ \t]+-\s+["']?([^"'\r\n]+)["']?/);
            if (m && m[1].trim()) relacionados.push(m[1].trim());
        }
    }

    const wikilinks = [];
    const body = fmMatch ? raw.slice(fmMatch[0].length) : raw;
    for (const m of body.matchAll(/\[\[([^\]|#\r\n]+)(?:#[^\]|\r\n]*)?(?:\|[^\]]*)?\]\]/g)) {
        const target = m[1].trim();
        if (target && !wikilinks.includes(target)) {
            wikilinks.push(target);
        }
    }

    return {
        yamlId: idMatch ? idMatch[1].trim().toLowerCase() : null,
        tipo: tipoMatch ? tipoMatch[1].trim().toLowerCase() : null,
        estado: estadoMatch ? estadoMatch[1].trim().toLowerCase() : null,
        anchors,
        relacionados,
        wikilinks
    };
}

/**
 * Inmunidad ontológica absoluta para conocimiento transversal reutilizable.
 */
function isImmuneNotePath(noteId) {
    const canonical = canonicalizeVaultRelPath(noteId);
    if (!canonical) return true;
    const norm = canonical.toLowerCase();
    for (const prefix of IMMUNE_PATH_SEGMENTS) {
        if (norm.startsWith(prefix)) return true;
    }
    const base = path.posix.basename(norm);
    if (base === '000 - índice maestro.md' || base === '000 - indice maestro.md') {
        return true;
    }
    return false;
}

/**
 * Determina si una nota es candidata evaluable por el Motor de Olvido Asistido de Proyectos.
 */
function isEligibleProjectNote(noteId, parsedMeta = {}) {
    const norm = normalizePath(noteId);
    if (!norm || !norm.toLowerCase().endsWith('.md')) return false;
    if (isImmuneNotePath(norm)) return false;

    const lower = norm.toLowerCase();
    const isInProjectsDir = lower.startsWith('operaciones/proyectos/');
    const isTipoProyecto = String(parsedMeta.tipo || '').toLowerCase() === 'proyecto';

    return isInProjectsDir || isTipoProyecto;
}

function isCoreOrganProject(noteId, parsedMeta = {}) {
    const yamlId = String(parsedMeta.yamlId || '').toLowerCase();
    if (yamlId && CORE_ORGAN_YAML_IDS.has(yamlId)) return true;
    const base = path.posix.basename(normalizePath(noteId)).toLowerCase();
    return CORE_ORGAN_BASENAMES.has(base);
}

/**
 * Consulta O(1) del último commit git (excluyendo explícitamente `@bot` / `BotTrading`).
 */
function defaultGetGitCommitTs(repoPath) {
    if (!repoPath || isBotTradingPath(repoPath)) return null;
    if (!fs.existsSync(repoPath)) return null;
    try {
        if (!fs.statSync(repoPath).isDirectory()) return null;
        const out = execFileSync('git', ['-c', `safe.directory=${repoPath}`, '-C', repoPath, 'log', '-n', '1', '--format=%ct'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 2000,
            windowsHide: true
        }).trim();
        const ts = Number(out);
        return Number.isFinite(ts) && ts > 0 ? ts : null;
    } catch {
        return null;
    }
}

function defaultStatPathMtimeSec(targetPath) {
    if (!targetPath || isBotTradingPath(targetPath)) return null;
    try {
        const st = fs.statSync(targetPath);
        return Math.floor(st.mtimeMs / 1000);
    } catch {
        return null;
    }
}

/**
 * Calcula la señal humana H(p) ∈ [0, 1].
 * H(p) = max(actR, exp(-(ln 2 / (15 * m_p)) * deltaDaysHuman))
 */
function computeHumanSignal(db, {
    noteId,
    nowSec,
    snoozeMultiplier = 1.0,
    fallbackMtimeSec = null,
    lastEpisodicTs = null
}) {
    const mp = Math.max(1.0, Number(snoozeMultiplier) || 1.0);
    const actR = clamp01(cognitiveStore.computeActRActivation(db, noteId, nowSec));

    const accessRow = db.prepare('SELECT MAX(ts) AS max_ts FROM access_log WHERE note_id = ?')
        .get(String(noteId));
    const accessTs = accessRow && accessRow.max_ts ? Number(accessRow.max_ts) : 0;
    const epiTs = Number(lastEpisodicTs || 0);
    const mtimeTs = Number(fallbackMtimeSec || 0);

    const lastHumanTs = Math.max(accessTs, epiTs) || mtimeTs || nowSec;
    const deltaDays = Math.max(0, (Number(nowSec) - lastHumanTs) / 86400);
    const decayScore = Math.exp(-(Math.LN2 / (15 * mp)) * deltaDays);
    const humanSignal = clamp01(Math.max(actR, decayScore));

    return {
        humanSignal,
        actR,
        lastHumanTs,
        daysInactive: Number(deltaDays.toFixed(2))
    };
}

/**
 * Calcula la señal de servidor S(p) ∈ [0, 1] inspeccionando SOLO las anclas YAML del proyecto
 * con datos en memoria de Docker y llamadas O(1) (nunca escanea `BotTrading`).
 */
function computeServerSignal({
    anchors = [],
    nowSec,
    snoozeMultiplier = 1.0,
    infraSnapshot = null,
    getGitCommitTs = defaultGetGitCommitTs,
    statPathMtimeSec = defaultStatPathMtimeSec,
    resolveAnchor = resolveAliasPath
}) {
    if (!Array.isArray(anchors) || anchors.length === 0) {
        return {
            serverSignal: 0.0,
            sDocker: 0.0,
            sGit: 0.0,
            sFs: 0.0,
            missingAnchors: [],
            checkedAnchors: 0
        };
    }

    const mp = Math.max(1.0, Number(snoozeMultiplier) || 1.0);
    const containers = Array.isArray(infraSnapshot?.dockerContainers)
        ? infraSnapshot.dockerContainers
        : [];
    const containerByName = new Map();
    for (const c of containers) {
        if (!c || !c.name) continue;
        const cleanName = String(c.name).replace(/^\/+/, '').toLowerCase();
        containerByName.set(cleanName, c);
    }

    let sDocker = 0.0;
    let sGit = 0.0;
    let sFs = 0.0;
    const missingAnchors = [];
    let checkedAnchors = 0;

    for (const anchor of anchors) {
        if (!anchor || !anchor.type || !anchor.value) continue;
        const { type, value } = anchor;

        if (isBotTradingPath(value)) {
            continue;
        }

        if (type === 'contenedor') {
            checkedAnchors++;
            const key = String(value).replace(/^\/+/, '').toLowerCase();
            const found = containerByName.get(key);
            if (!found) {
                missingAnchors.push(`contenedor:${value}`);
            } else {
                const state = String(found.state || '').toLowerCase();
                const status = String(found.status || '').toLowerCase();
                const isRunning = state === 'running' || status.startsWith('up');
                sDocker = Math.max(sDocker, isRunning ? 1.0 : 0.35);
            }
        } else if (type === 'repo') {
            checkedAnchors++;
            const resolved = resolveAnchor(value.replace(/\/\*+$/, ''));
            if (!resolved || isBotTradingPath(resolved)) continue;
            const commitTs = getGitCommitTs(resolved);
            if (!commitTs) {
                const exists = statPathMtimeSec(resolved) !== null;
                if (!exists) {
                    missingAnchors.push(`repo:${value}`);
                }
            } else {
                const deltaDays = Math.max(0, (Number(nowSec) - commitTs) / 86400);
                const gitVal = Math.exp(-(Math.LN2 / (20 * mp)) * deltaDays);
                sGit = Math.max(sGit, clamp01(gitVal));
            }
        } else if (type === 'carpeta' || type === 'ruta' || type === 'glob') {
            checkedAnchors++;
            const resolved = resolveAnchor(value.replace(/\/\*+$/, ''));
            if (!resolved || isBotTradingPath(resolved)) continue;
            const mtimeSec = statPathMtimeSec(resolved);
            if (mtimeSec === null) {
                missingAnchors.push(`${type}:${value}`);
            } else {
                const deltaDays = Math.max(0, (Number(nowSec) - mtimeSec) / 86400);
                const fsVal = 0.30 * Math.exp(-(Math.LN2 / (20 * mp)) * deltaDays);
                sFs = Math.max(sFs, clamp01(fsVal));
            }
        }
    }

    const serverSignal = clamp01(Math.max(sDocker, sGit, sFs));
    return {
        serverSignal,
        sDocker,
        sGit,
        sFs,
        missingAnchors,
        checkedAnchors
    };
}

/**
 * Vitalidad compuesta Noisy-OR probabilístico:
 * V(p) = 1 - (1 - H(p)) * (1 - S(p))
 */
function computeCompositeVitality(humanSignal, serverSignal) {
    const h = clamp01(humanSignal);
    const s = clamp01(serverSignal);
    return clamp01(1 - (1 - h) * (1 - s));
}

function loadDefaultInfraSnapshot() {
    try {
        // Require perezoso para evitar dependencia circular con infraWatcherService -> reconcilerService
        // eslint-disable-next-line global-require
        const infraWatcher = require('../infra/infraWatcherService');
        if (typeof infraWatcher.getInfraSnapshot === 'function') {
            return infraWatcher.getInfraSnapshot();
        }
    } catch {
        // Ignorar si no está inicializado
    }
    return { dockerContainers: [], buckets: {}, activeHostBuckets: [] };
}

/**
 * Notificación best-effort (non-fatal, timeout 2s) hacia Arturo-Api al crear un ítem `pending`.
 */
async function notifyArturoApiProspective(item, {
    apiUrl = process.env.ARTURO_API_URL || 'http://api:3000',
    fetchImpl = globalThis.fetch
} = {}) {
    if (!item || typeof fetchImpl !== 'function') return { sent: false, reason: 'no_fetch' };
    const baseUrl = String(apiUrl || '').trim().replace(/\/+$/, '');
    if (!baseUrl) return { sent: false, reason: 'no_url' };

    const p = item.payload || {};
    const body = {
        tipo: 'prospective_review',
        prospective_id: item.id,
        titulo: `Revisión de proyecto inactivo: ${p.project_name || item.trigger_pattern}`,
        mensaje: `Vitalidad ${(Number(p.vitality || 0) * 100).toFixed(0)}% (${p.days_inactive ?? '?'} días inactivo). Opciones: mantener, extraer conceptos o purgar.`,
        payload: p
    };

    try {
        const res = await fetchImpl(`${baseUrl}/api/notifications`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(2000)
        });
        return { sent: Boolean(res && res.ok), status: res ? res.status : null };
    } catch (err) {
        return { sent: false, reason: err.message };
    }
}

/**
 * Evalúa el ciclo de vida de los proyectos en la Bóveda y genera como máximo 1 propuesta nueva
 * (respetando tope de 2 pendientes simultáneas y cooldown de 24h).
 */
async function evaluarCicloVidaProyectos({
    db = null,
    vaultPath = VAULT_PATH,
    nowSec = Math.floor(Date.now() / 1000),
    threshold = DEFAULT_VITALITY_THRESHOLD,
    maxNewPerCycle = DEFAULT_MAX_NEW_PER_CYCLE,
    maxActivePending = DEFAULT_MAX_ACTIVE_PENDING,
    dryRun = false,
    infraSnapshot = null,
    getGitCommitTs = defaultGetGitCommitTs,
    statPathMtimeSec = defaultStatPathMtimeSec,
    resolveAnchor = resolveAliasPath,
    notifyApi = true,
    apiUrl = process.env.ARTURO_API_URL || 'http://api:3000',
    fetchImpl = globalThis.fetch
} = {}) {
    const activeDb = db || cognitiveStore.getCognitiveDb();
    const snap = infraSnapshot || loadDefaultInfraSnapshot();
    const allNotes = leerVaultRecursivo(vaultPath, vaultPath, false);

    const evaluations = [];
    const eligibleCandidates = [];

    for (const note of allNotes) {
        const noteId = normalizePath(note.ruta);
        const parsed = parseProjectNoteMetadata(note.contenido || '');

        if (!isEligibleProjectNote(noteId, parsed)) {
            continue;
        }

        const meta = cognitiveStore.getNoteMetadata(activeDb, noteId);
        const lifecycleState = String(meta?.lifecycle_state || 'active');
        if (lifecycleState === 'purged' || lifecycleState === 'concepts_extracted') {
            continue;
        }

        const snoozeMultiplier = Math.max(1.0, Number(meta?.snooze_multiplier ?? 1.0));
        const nextReviewTs = Number(meta?.next_review_ts ?? 0);

        const human = computeHumanSignal(activeDb, {
            noteId,
            nowSec,
            snoozeMultiplier,
            fallbackMtimeSec: note.mtimeMs ? Math.floor(note.mtimeMs / 1000) : null
        });

        const server = computeServerSignal({
            anchors: parsed.anchors,
            nowSec,
            snoozeMultiplier,
            infraSnapshot: snap,
            getGitCommitTs,
            statPathMtimeSec,
            resolveAnchor
        });

        // Excluir órganos troncales (Arturo / Memoria Episódica) salvo pérdida total de sus anclas declaradas
        if (isCoreOrganProject(noteId, parsed)) {
            const lostAllAnchors = server.checkedAnchors > 0 && server.missingAnchors.length === server.checkedAnchors;
            if (!lostAllAnchors) {
                continue;
            }
        }

        const vitality = computeCompositeVitality(human.humanSignal, server.serverSignal);
        const linkedConcepts = Array.from(new Set([...parsed.relacionados, ...parsed.wikilinks])).slice(0, 20);

        const evalItem = {
            note_id: noteId,
            project_name: note.nombre || path.posix.basename(noteId, '.md'),
            vitality: Number(vitality.toFixed(4)),
            human_signal: Number(human.humanSignal.toFixed(4)),
            server_signal: Number(server.serverSignal.toFixed(4)),
            days_inactive: human.daysInactive,
            snooze_multiplier: snoozeMultiplier,
            next_review_ts: nextReviewTs,
            lifecycle_state: lifecycleState,
            missing_anchors: server.missingAnchors,
            linked_concepts: linkedConcepts,
            below_threshold: vitality < threshold,
            due_for_review: Number(nowSec) >= nextReviewTs
        };

        evaluations.push(evalItem);

        if (evalItem.below_threshold && evalItem.due_for_review) {
            eligibleCandidates.push(evalItem);
        }
    }

    // Priorizar siempre el menor V(p)
    eligibleCandidates.sort((a, b) => a.vitality - b.vitality || b.days_inactive - a.days_inactive);

    const activeItems = cognitiveStore.listProspectiveItems(activeDb, {
        status: ['pending', 'notified'],
        triggerType: TRIGGER_TYPE_PROJECT_DECAY,
        limit: 50
    });
    const activePatterns = new Set(activeItems.map(i => i.trigger_pattern));

    // Regla anti-spam: tope de 2 pendientes/notificados simultáneos y máx. 1 nueva en las últimas 24h
    const recentCreatedCount = activeItems.filter(
        i => (Number(nowSec) - Number(i.created_at || 0)) < DEFAULT_NOTIFICATION_COOLDOWN_SEC
    ).length;

    const availableSlotsByCap = Math.max(0, Number(maxActivePending) - activeItems.length);
    const availableSlotsByRate = Math.max(0, Number(maxNewPerCycle) - recentCreatedCount);
    const maxToCreate = Math.min(availableSlotsByCap, availableSlotsByRate);

    const createdItems = [];
    const notifications = [];

    if (!dryRun && maxToCreate > 0) {
        for (const cand of eligibleCandidates) {
            if (createdItems.length >= maxToCreate) break;
            if (activePatterns.has(cand.note_id)) continue;

            const payload = {
                note_id: cand.note_id,
                project_name: cand.project_name,
                vitality: cand.vitality,
                human_signal: cand.human_signal,
                server_signal: cand.server_signal,
                days_inactive: cand.days_inactive,
                missing_anchors: cand.missing_anchors,
                linked_concepts: cand.linked_concepts,
                actions: ['approve_purge', 'keep_alive', 'extract_concepts_only']
            };

            const res = cognitiveStore.createProspectiveItem(activeDb, {
                triggerType: TRIGGER_TYPE_PROJECT_DECAY,
                triggerPattern: cand.note_id,
                payload,
                createdAt: nowSec
            });

            if (res.created && res.item) {
                createdItems.push(res.item);
                activePatterns.add(cand.note_id);
                if (notifyApi) {
                    const notifRes = await notifyArturoApiProspective(res.item, { apiUrl, fetchImpl });
                    notifications.push({ prospective_id: res.item.id, ...notifRes });
                }
            }
        }
    }

    return {
        dry_run: Boolean(dryRun),
        evaluated_count: evaluations.length,
        candidates_below_threshold: eligibleCandidates.length,
        active_pending_before: activeItems.length,
        created_count: createdItems.length,
        created_items: createdItems,
        notifications,
        evaluations
    };
}

/**
 * Resuelve una decisión humana sobre un ítem prospectivo de ciclo de vida de proyecto:
 * - `keep_alive`: duplica snooze_multiplier (tope 6.0), agenda next_review_ts y registra acceso `lifecycle_keep`.
 * - `extract_concepts_only`: marca `concepts_extracted` y genera guía en `_Reportes/Extraccion_<proyecto>.md`.
 * - `approve_purge`: mueve solo la nota del proyecto a `_Reportes/Archivo_Purgado/<fecha>_<nombre>.md`,
 *   elimina sus `hebbian_edges` huérfanas y marca `purged` (dejando intactos Conceptos, Herramientas y NUCLEO).
 */
function resolveProjectDecision(db, prospectiveId, decision, {
    vaultPath = VAULT_PATH,
    nowSec = Math.floor(Date.now() / 1000)
} = {}) {
    const activeDb = db || cognitiveStore.getCognitiveDb();
    const validDecisions = ['keep_alive', 'extract_concepts_only', 'approve_purge'];
    const cleanDecision = String(decision || '').trim().toLowerCase();

    if (!validDecisions.includes(cleanDecision)) {
        throw new Error(`Decisión inválida "${decision}". Debe ser una de: ${validDecisions.join(', ')}`);
    }

    const row = activeDb.prepare('SELECT * FROM prospective_items WHERE id = ?').get(Number(prospectiveId));
    if (!row) {
        throw new Error(`Ítem prospectivo #${prospectiveId} no encontrado.`);
    }

    let payload = {};
    try {
        payload = JSON.parse(row.payload || '{}');
    } catch {
        payload = {};
    }

    const noteId = normalizePath(payload.note_id || row.trigger_pattern);
    const projectName = payload.project_name || path.posix.basename(noteId, '.md');
    const dateStr = new Date(Number(nowSec) * 1000).toISOString().slice(0, 10);

    if (cleanDecision === 'keep_alive') {
        const meta = cognitiveStore.getNoteMetadata(activeDb, noteId);
        const prevMultiplier = Math.max(1.0, Number(meta?.snooze_multiplier ?? 1.0));
        const newMultiplier = Math.min(MAX_SNOOZE_MULTIPLIER, prevMultiplier * 2.0);
        const nextReviewTs = Number(nowSec) + Math.round(BASE_REVIEW_DAYS * 86400 * newMultiplier);

        const updatedMeta = cognitiveStore.updateNoteLifecycle(activeDb, {
            noteId,
            snoozeMultiplier: newMultiplier,
            nextReviewTs,
            lifecycleState: 'snoozed',
            updatedAt: nowSec
        });

        cognitiveStore.recordAccess(activeDb, {
            noteId,
            ts: nowSec,
            source: 'lifecycle_keep'
        });

        const resolvedItem = cognitiveStore.resolveProspectiveItem(activeDb, prospectiveId, {
            status: 'resolved',
            firedAt: nowSec
        });

        return {
            ok: true,
            decision: 'keep_alive',
            note_id: noteId,
            snooze_multiplier: newMultiplier,
            next_review_ts: nextReviewTs,
            lifecycle_state: updatedMeta.lifecycle_state,
            item: resolvedItem
        };
    }

    if (cleanDecision === 'extract_concepts_only') {
        const reportesDir = path.join(vaultPath, '_Reportes');
        fs.mkdirSync(reportesDir, { recursive: true });
        const slug = sanitizeFilenameSlug(projectName);
        const guidePath = path.join(reportesDir, `Extraccion_${slug}.md`);

        const linked = Array.isArray(payload.linked_concepts) ? payload.linked_concepts : [];
        const guideLines = [
            '---',
            'tipo: reporte_extraccion',
            `fecha_generacion: ${dateStr}`,
            `proyecto_origen: "${noteId}"`,
            'vectorizar: false',
            '---',
            '',
            `# Guía de Extracción de Conceptos — ${projectName}`,
            '',
            `> Nota de proyecto origen: \`${noteId}\` (Vitalidad: ${payload.vitality ?? 'n/a'}).`,
            '> Las notas existentes en `OPERACIONES/Conceptos/`, `OPERACIONES/Herramientas/` y `NUCLEO/` permanecen 100% intactas.',
            '',
            '## Checklist de Extracción Reutilizable',
            `- [ ] Revisar \`${noteId}\` y rescatar patrones/algoritmos agnósticos al proyecto en \`OPERACIONES/Conceptos/\`.`,
            `- [ ] Confirmar que las herramientas reutilizables queden documentadas en \`OPERACIONES/Herramientas/\`.`,
            `- [ ] Una vez extraído el valor reutilizable, aprobar el archivo del cascarón del proyecto.`,
            '',
            '## Conceptos y Enlaces Detectados en la Nota',
            ...(linked.length > 0
                ? linked.map(ref => `- [ ] Verificar vínculo reutilizable: \`${ref}\``)
                : ['- [ ] *(Sin enlaces previos detectados en YAML/wikilinks)*']),
            ''
        ];
        fs.writeFileSync(guidePath, guideLines.join('\n'), 'utf8');

        const updatedMeta = cognitiveStore.updateNoteLifecycle(activeDb, {
            noteId,
            lifecycleState: 'concepts_extracted',
            updatedAt: nowSec
        });

        const resolvedItem = cognitiveStore.resolveProspectiveItem(activeDb, prospectiveId, {
            status: 'resolved',
            firedAt: nowSec
        });

        return {
            ok: true,
            decision: 'extract_concepts_only',
            note_id: noteId,
            guide_path: guidePath,
            lifecycle_state: updatedMeta.lifecycle_state,
            item: resolvedItem
        };
    }

    // approve_purge: soft-purge reversible SOLO de la nota de proyecto con canonicalización y contención física
    const canonicalNoteId = canonicalizeVaultRelPath(noteId);
    if (!canonicalNoteId || !canonicalNoteId.toLowerCase().endsWith('.md') || isImmuneNotePath(canonicalNoteId)) {
        throw new Error(`Protección ontológica: "${noteId}" pertenece a conocimiento inmune o ruta inválida y no puede purgarse.`);
    }

    const resolvedVault = path.resolve(vaultPath);
    const srcFullPath = path.resolve(resolvedVault, ...canonicalNoteId.split('/'));
    if (!srcFullPath.startsWith(resolvedVault + path.sep)) {
        throw new Error(`Protección ontológica: ruta "${noteId}" fuera de la bóveda.`);
    }

    const archiveDir = path.resolve(resolvedVault, '_Reportes', 'Archivo_Purgado');
    const safeArchiveLeaf = `${dateStr}_${sanitizeFilenameSlug(path.posix.basename(canonicalNoteId, '.md'))}.md`;
    const archivePath = path.resolve(archiveDir, safeArchiveLeaf);
    if (!archivePath.startsWith(archiveDir + path.sep)) {
        throw new Error('Ruta de archivo purgado inválida.');
    }

    let movedFile = false;
    if (fs.existsSync(srcFullPath)) {
        const realVault = fs.realpathSync(resolvedVault);
        const realSrc = fs.realpathSync(srcFullPath);
        if (!realSrc.startsWith(realVault + path.sep)) {
            throw new Error(`Protección ontológica: enlace simbólico fuera de la bóveda para "${noteId}".`);
        }
        fs.mkdirSync(archiveDir, { recursive: true });
        try {
            fs.renameSync(realSrc, archivePath);
        } catch {
            fs.copyFileSync(realSrc, archivePath);
            fs.unlinkSync(realSrc);
        }
        movedFile = true;
    }

    let deletedEdges = 0;
    cognitiveStore.runInTransaction(activeDb, () => {
        const delRes = activeDb.prepare('DELETE FROM hebbian_edges WHERE src_id = ? OR dst_id = ?')
            .run(noteId, noteId);
        deletedEdges = Number(delRes.changes || 0);

        cognitiveStore.updateNoteLifecycle(activeDb, {
            noteId,
            lifecycleState: 'purged',
            updatedAt: nowSec
        });

        cognitiveStore.resolveProspectiveItem(activeDb, prospectiveId, {
            status: 'resolved',
            firedAt: nowSec
        });
    });

    const resolvedItem = cognitiveStore.listProspectiveItems(activeDb, { limit: 1 })
        .find(it => it.id === Number(prospectiveId)) || null;

    return {
        ok: true,
        decision: 'approve_purge',
        note_id: noteId,
        moved_file: movedFile,
        archived_path: movedFile ? archivePath : null,
        deleted_hebbian_edges: deletedEdges,
        lifecycle_state: 'purged',
        item: resolvedItem
    };
}

/**
 * Obtiene (y marca como `notified`) como máximo 1 aviso compacto efímero para `preInvocationController`
 * si hay un ítem `pending` de `project_decay_review` y no se mostró ninguno en las últimas 24h.
 */
function consumeEphemeralLifecycleNotice(db, nowSec = Math.floor(Date.now() / 1000)) {
    const activeDb = db || cognitiveStore.getCognitiveDb();
    const recentNotified = activeDb.prepare(`
        SELECT MAX(fired_at) AS last_fired
        FROM prospective_items
        WHERE trigger_type = ? AND fired_at IS NOT NULL
    `).get(TRIGGER_TYPE_PROJECT_DECAY);

    const lastFired = Number(recentNotified?.last_fired || 0);
    if (lastFired > 0 && (Number(nowSec) - lastFired) < DEFAULT_NOTIFICATION_COOLDOWN_SEC) {
        return null;
    }

    const pending = cognitiveStore.listProspectiveItems(activeDb, {
        status: 'pending',
        triggerType: TRIGGER_TYPE_PROJECT_DECAY,
        limit: 1
    });

    if (pending.length === 0) return null;

    const item = pending[0];
    cognitiveStore.markProspectiveNotified(activeDb, item.id, nowSec);
    const p = item.payload || {};
    const sanitizeEphemeral = (v, max = 120) => String(v ?? '')
        .replace(/[\x00-\x1f\x7f<>"'\r\n]/g, '')
        .trim()
        .slice(0, max);
    const safeName = sanitizeEphemeral(p.project_name || item.trigger_pattern, 80);
    const safeNoteRef = sanitizeEphemeral(p.note_id || item.trigger_pattern, 140);
    return (
        `[REVISIÓN DE PROYECTO INACTIVO #${item.id}] "${safeName}" ` +
        `(${safeNoteRef}, vitalidad=${Math.round(Number(p.vitality || 0) * 100)}%, ` +
        `${p.days_inactive ?? '?'}d inactivo). ` +
        `Puedes resolver con memory_resolve_prospective(id=${item.id}, decision='keep_alive'|'extract_concepts_only'|'approve_purge').`
    );
}

module.exports = {
    TRIGGER_TYPE_PROJECT_DECAY,
    DEFAULT_VITALITY_THRESHOLD,
    DEFAULT_MAX_NEW_PER_CYCLE,
    DEFAULT_MAX_ACTIVE_PENDING,
    canonicalizeVaultRelPath,
    parseProjectNoteMetadata,
    isImmuneNotePath,
    isEligibleProjectNote,
    isCoreOrganProject,
    computeHumanSignal,
    computeServerSignal,
    computeCompositeVitality,
    notifyArturoApiProspective,
    evaluarCicloVidaProyectos,
    resolveProjectDecision,
    consumeEphemeralLifecycleNotice
};

/**
 * src/modules/reconciler/vaultHealthService.js
 *
 * Monitor de salud determinista para la Bóveda Markdown (0 LLM, solo lectura, <100 ms).
 * Detecta frontmatter faltante, audiencia ausente, wikilinks rotos, anclas rotas y términos retirados.
 */

const fs = require('fs');
const path = require('path');
const { VAULT_PATH, resolveAliasPath } = require('../../core/env');

const IGNORED_HEALTH_DIRS = new Set([
    '.obsidian',
    '.trash',
    '_chats',
    'VIDA',
    'Media',
    '_Reportes',
    'Borradores',
    'node_modules',
    '.git'
]);

const INDEX_SKIP_DIRS = new Set([
    '.obsidian',
    '.trash',
    'node_modules',
    '.git'
]);

const DEFAULT_DEPRECATED_TERMS = Object.freeze([
    'LinTS',
    'download_media',
    'arturo-bot',
    'bonsai-2',
    'Qwen3-VL'
]);

const MAX_DETAILS_PER_CATEGORY = 20;

let lastHealthReport = null;

function getLastHealthReport() {
    return lastHealthReport;
}

function setLastHealthReport(report) {
    lastHealthReport = report || null;
    return lastHealthReport;
}

function escapeRegex(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildDeprecatedRegex(terms) {
    const clean = (Array.isArray(terms) ? terms : DEFAULT_DEPRECATED_TERMS)
        .map(t => String(t || '').trim())
        .filter(Boolean);
    if (clean.length === 0) return null;
    const alternation = clean.map(escapeRegex).join('|');
    return new RegExp(`\\b(${alternation})\\b`, 'gi');
}

/**
 * Recolecta todos los .md existentes en vaultPath para resolver wikilinks,
 * y marca cuáles son notas activas (fuera de carpetas ignoradas).
 */
function scanVaultNotes(vaultPath) {
    const activeNotes = [];
    const existingRelPathsLower = new Set();
    const existingBasenamesLower = new Set();

    if (!vaultPath || !fs.existsSync(vaultPath)) {
        return { activeNotes, existingRelPathsLower, existingBasenamesLower };
    }

    function walk(dir, inIgnoredSubtree) {
        let entries = [];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }

        for (const entry of entries) {
            if (INDEX_SKIP_DIRS.has(entry.name)) continue;

            const fullPath = path.join(dir, entry.name);
            const isIgnoredDir = entry.isDirectory() && (IGNORED_HEALTH_DIRS.has(entry.name) || entry.name.startsWith('.'));

            if (entry.isDirectory()) {
                walk(fullPath, inIgnoredSubtree || isIgnoredDir);
            } else if (entry.isFile() && entry.name.endsWith('.md')) {
                const relPath = path.relative(vaultPath, fullPath).replace(/\\/g, '/');
                const relNoExtLower = relPath.replace(/\.md$/i, '').toLowerCase();
                const baseNoExtLower = path.basename(entry.name, '.md').toLowerCase();
                existingRelPathsLower.add(relNoExtLower);
                existingBasenamesLower.add(baseNoExtLower);

                if (!inIgnoredSubtree) {
                    activeNotes.push({ relPath, fullPath });
                }
            }
        }
    }

    walk(vaultPath, false);
    return { activeNotes, existingRelPathsLower, existingBasenamesLower };
}

/**
 * Extrae targets de [[Wikilinks]] (excluyendo embeds ![[...]], links a secciones internas [[#...]]
 * y bloques de código cercados ```...```).
 */
function extractWikilinkTargets(raw) {
    const withoutCodeFences = String(raw || '').replace(/```[\s\S]*?```/g, '');
    const targets = [];
    const re = /(!?)\[\[([^\r\n\]]{1,200})\]\]/g;
    let match;

    while ((match = re.exec(withoutCodeFences)) !== null) {
        if (match[1] === '!') continue; // Ignorar embeds ![[imagen.png]]
        let inner = match[2].trim();
        const pipeIdx = inner.indexOf('|');
        if (pipeIdx !== -1) inner = inner.slice(0, pipeIdx).trim();
        const hashIdx = inner.indexOf('#');
        if (hashIdx !== -1) inner = inner.slice(0, hashIdx).trim();
        if (!inner) continue; // Enlace interno [[#Sección]]

        const normalized = inner.replace(/\\/g, '/').replace(/^\/+/, '');
        if (!normalized) continue;

        // Si apunta explícitamente a un archivo no-Markdown (p.ej. .png, .pdf, .canvas), omitir
        const extMatch = normalized.match(/\.([a-z0-9]{1,8})$/i);
        if (extMatch && extMatch[1].toLowerCase() !== 'md') continue;

        targets.push(normalized.replace(/\.md$/i, ''));
    }

    return targets;
}

function wikilinkExists(target, existingRelPathsLower, existingBasenamesLower) {
    const targetLower = target.toLowerCase();
    if (!targetLower.includes('/')) {
        return existingBasenamesLower.has(targetLower);
    }
    if (existingRelPathsLower.has(targetLower)) return true;
    const suffix = '/' + targetLower;
    for (const rel of existingRelPathsLower) {
        if (rel.endsWith(suffix)) return true;
    }
    return false;
}

/**
 * Extrae anclas `ruta:` y `carpeta:` declaradas dentro de `anclas:` en el frontmatter.
 */
function extractAnchorPathsFromFrontmatter(fm) {
    const anchors = [];
    const lines = String(fm || '').split(/\r?\n/);
    let inAnclas = false;

    for (const line of lines) {
        if (/^anclas\s*:/.test(line)) {
            inAnclas = true;
            continue;
        }
        if (inAnclas && /^[a-zA-Z0-9_-]+\s*:/.test(line)) {
            inAnclas = false;
        }
        if (!inAnclas) continue;

        const m = line.match(/^\s*-\s+(ruta|carpeta)\s*:\s*["']?([^"'\r\n]+)["']?/i);
        if (m) {
            const key = m[1].toLowerCase();
            const value = m[2].trim();
            if (value && !/^https?:\/\//i.test(value)) anchors.push({ key, value });
        }
    }

    return anchors;
}

/**
 * Ejecuta una auditoría de salud determinista sobre las notas activas de la Bóveda.
 */
function runVaultHealthCheck({
    vaultPath = VAULT_PATH,
    deprecatedTerms = DEFAULT_DEPRECATED_TERMS,
    resolveAnchor = resolveAliasPath
} = {}) {
    const checkedAt = new Date().toISOString();
    const { activeNotes, existingRelPathsLower, existingBasenamesLower } = scanVaultNotes(vaultPath);
    const deprecatedRe = buildDeprecatedRegex(deprecatedTerms);

    const summary = {
        missing_frontmatter: 0,
        missing_audience: 0,
        broken_wikilinks: 0,
        broken_anchors: 0,
        deprecated_mentions: 0
    };

    const details = {
        missing_frontmatter: [],
        missing_audience: [],
        broken_wikilinks: [],
        broken_anchors: [],
        deprecated_mentions: []
    };

    const pushDetail = (category, item) => {
        summary[category]++;
        if (details[category].length < MAX_DETAILS_PER_CATEGORY) {
            details[category].push(item);
        }
    };

    for (const note of activeNotes) {
        let raw = '';
        try {
            raw = fs.readFileSync(note.fullPath, 'utf8');
        } catch {
            continue;
        }

        const fmMatch = raw.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/);
        if (!fmMatch) {
            pushDetail('missing_frontmatter', { note: note.relPath });
        } else {
            const fm = fmMatch[1];
            if (!/^audiencia\s*:/m.test(fm)) {
                pushDetail('missing_audience', { note: note.relPath });
            }

            const anchors = extractAnchorPathsFromFrontmatter(fm);
            for (const anchor of anchors) {
                if (anchor.value.includes('*')) continue;
                // Omitir rutas Windows C:/... cuando corre en Linux para evitar falsos positivos
                if (process.platform !== 'win32' && /^[A-Za-z]:[\\/]/.test(anchor.value)) {
                    continue;
                }
                const resolved = typeof resolveAnchor === 'function' ? resolveAnchor(anchor.value) : null;
                if (!resolved || !fs.existsSync(resolved)) {
                    pushDetail('broken_anchors', {
                        note: note.relPath,
                        key: anchor.key,
                        value: anchor.value
                    });
                }
            }
        }

        const seenBrokenTargets = new Set();
        const targets = extractWikilinkTargets(raw);
        for (const target of targets) {
            const key = target.toLowerCase();
            if (seenBrokenTargets.has(key)) continue;
            if (!wikilinkExists(target, existingRelPathsLower, existingBasenamesLower)) {
                seenBrokenTargets.add(key);
                pushDetail('broken_wikilinks', { note: note.relPath, target });
            }
        }

        if (deprecatedRe) {
            deprecatedRe.lastIndex = 0;
            const foundTerms = new Set();
            let depMatch;
            while ((depMatch = deprecatedRe.exec(raw)) !== null) {
                foundTerms.add(depMatch[1]);
            }
            if (foundTerms.size > 0) {
                pushDetail('deprecated_mentions', {
                    note: note.relPath,
                    terms: Array.from(foundTerms)
                });
            }
        }
    }

    const issuesTotal =
        summary.missing_frontmatter +
        summary.missing_audience +
        summary.broken_wikilinks +
        summary.broken_anchors +
        summary.deprecated_mentions;

    return {
        ok: issuesTotal === 0,
        checked_at: checkedAt,
        total_notes: activeNotes.length,
        issues_total: issuesTotal,
        summary,
        details
    };
}

function inferAudiencePolicy(relPath, fm) {
    const normalizedRel = String(relPath || '').replace(/\\/g, '/');
    const baseNameLower = path.posix.basename(normalizedRel).toLowerCase();
    const isEstadoIdea = /^estado\s*:\s*["']?idea["']?\s*(?:#.*)?$/mi.test(String(fm || ''));

    if (
        (normalizedRel.startsWith('OPERACIONES/Herramientas/Consola y Control Manual/') && baseNameLower !== 'ncdu.md') ||
        isEstadoIdea
    ) {
        return { audiencia: 'humano', vectorizar: false };
    }

    if (
        /^NUCLEO\/(?:01|02|04|05|06|07)(?:[^/]*\/|$)/i.test(normalizedRel) ||
        normalizedRel.startsWith('OPERACIONES/Proyectos/')
    ) {
        return { audiencia: 'agente', vectorizar: true };
    }

    if (normalizedRel.startsWith('OPERACIONES/')) {
        return { audiencia: 'ambos', vectorizar: true };
    }

    return { audiencia: 'ambos', vectorizar: true };
}

function writeFileAtomicNoBom(filePath, content) {
    const clean = String(content || '').replace(/^\uFEFF/, '');
    const tmpPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.tmp.${process.pid}`);
    try {
        fs.writeFileSync(tmpPath, clean, 'utf8');
        fs.renameSync(tmpPath, filePath);
    } catch (err) {
        try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {}
        throw err;
    }
}

/**
 * Auto-reparación determinista y segura de la Bóveda (0 LLM):
 * 1. Estampa `audiencia:` y `vectorizar:` coherente en notas activas con frontmatter sin `audiencia:`.
 * 2. Desenvuelve `[[wikilinks]]` rotos en el cuerpo (fuera de bloques ``` y excluyendo embeds ![[...]]).
 * NO modifica `broken_anchors`, NO borra archivos y NO toca prosa fuera de los enlaces rotos.
 */
function autoHealVault({ vaultPath = VAULT_PATH, dryRun = false } = {}) {
    const { activeNotes, existingRelPathsLower, existingBasenamesLower } = scanVaultNotes(vaultPath);

    let healedFiles = 0;
    let audienceStamped = 0;
    let wikilinksUnwrapped = 0;

    for (const note of activeNotes) {
        let raw = '';
        try {
            raw = fs.readFileSync(note.fullPath, 'utf8');
        } catch {
            continue;
        }

        const eol = raw.includes('\r\n') ? '\r\n' : '\n';
        const fmMatch = raw.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/);

        let frontmatterBlock = fmMatch ? fmMatch[0] : '';
        let body = fmMatch ? raw.slice(fmMatch[0].length) : raw;
        let audienceChanged = false;

        if (fmMatch) {
            const fm = fmMatch[1];
            if (!/^audiencia\s*:/m.test(fm)) {
                const policy = inferAudiencePolicy(note.relPath, fm);
                let nextFm = fm.trimEnd() + `${eol}audiencia: ${policy.audiencia}`;
                if (!/^vectorizar\s*:/m.test(nextFm)) {
                    nextFm += `${eol}vectorizar: ${policy.vectorizar}`;
                } else if (policy.vectorizar === false) {
                    nextFm = nextFm.replace(/^vectorizar\s*:.*$/m, 'vectorizar: false');
                }
                frontmatterBlock = `---${eol}${nextFm}${eol}---`;
                audienceChanged = true;
            }
        }

        let unwrappedInFile = 0;
        const nextBody = body.replace(/(```[\s\S]*?```)|(!?)\[\[([^\r\n\]]{1,200})\]\]/g, (full, codeBlock, bang, inner) => {
            if (codeBlock !== undefined) return codeBlock;
            if (bang === '!') return full;

            const trimmed = inner.trim();
            const pipeIdx = trimmed.indexOf('|');
            const targetPart = (pipeIdx !== -1 ? trimmed.slice(0, pipeIdx) : trimmed).trim();
            const aliasPart = pipeIdx !== -1 ? trimmed.slice(pipeIdx + 1).trim() : '';

            const hashIdx = targetPart.indexOf('#');
            const cleanTargetRaw = (hashIdx !== -1 ? targetPart.slice(0, hashIdx) : targetPart).trim();
            if (!cleanTargetRaw) return full;

            const normalized = cleanTargetRaw.replace(/\\/g, '/').replace(/^\/+/, '');
            if (!normalized) return full;

            const extMatch = normalized.match(/\.([a-z0-9]{1,8})$/i);
            if (extMatch && extMatch[1].toLowerCase() !== 'md') return full;

            const targetNoExt = normalized.replace(/\.md$/i, '');
            if (wikilinkExists(targetNoExt, existingRelPathsLower, existingBasenamesLower)) {
                return full;
            }

            unwrappedInFile++;
            return aliasPart || path.posix.basename(targetNoExt);
        });

        if (audienceChanged || unwrappedInFile > 0) {
            healedFiles++;
            if (audienceChanged) audienceStamped++;
            wikilinksUnwrapped += unwrappedInFile;

            if (!dryRun) {
                const nextRaw = frontmatterBlock.replace(/^\uFEFF/, '') + nextBody;
                writeFileAtomicNoBom(note.fullPath, nextRaw);
            }
        }
    }

    return {
        healed_files: healedFiles,
        audience_stamped: audienceStamped,
        wikilinks_unwrapped: wikilinksUnwrapped,
        dry_run: Boolean(dryRun)
    };
}

module.exports = {
    IGNORED_HEALTH_DIRS,
    DEFAULT_DEPRECATED_TERMS,
    runVaultHealthCheck,
    autoHealVault,
    getLastHealthReport,
    setLastHealthReport
};

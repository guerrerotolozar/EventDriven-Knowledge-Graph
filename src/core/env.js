/**
 * src/core/env.js
 * Fuente única de configuración y raíces canónicas para Arturo/Cerebro.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../../.env'), quiet: true });
require('dotenv').config({ path: path.join(__dirname, '../../../API/.env'), quiet: true });

const ROOT_DIR = path.resolve(__dirname, '../..');

function expandHome(filepath) {
    if (!filepath) return '';
    if (filepath.startsWith('~/') || filepath.startsWith('~\\')) {
        return path.join(os.homedir(), filepath.slice(2));
    }
    return filepath;
}

function resolvePath(inputPath, defaultRel) {
    const raw = expandHome((inputPath || defaultRel).trim());
    if (raw.startsWith('\\\\')) return raw;
    return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(ROOT_DIR, raw);
}

function resolveDefaultRoot(envVal, winDefault, linuxDefault, relFallback) {
    if (envVal) return envVal;
    const candidate = process.platform === 'win32' ? winDefault : linuxDefault;
    if (candidate && fs.existsSync(candidate)) return candidate;
    return path.resolve(ROOT_DIR, relFallback);
}

const ROOTS = {
    '@cerebro': resolveDefaultRoot(process.env.ROOT_ALIAS_CEREBRO, 'Z:/Cerebro', '/home/ronald/ARTURO/Cerebro', '.'),
    '@api': resolveDefaultRoot(process.env.ROOT_ALIAS_API, 'Z:/API', '/home/ronald/ARTURO/API', '../API'),
    '@servidor': resolveDefaultRoot(process.env.ROOT_ALIAS_SERVIDOR, 'Z:/', '/home/ronald/ARTURO', '..'),
    '@bot': resolveDefaultRoot(process.env.ROOT_ALIAS_BOT, 'Z:/BotTrading', '/home/ronald/ARTURO/BotTrading', '../BotTrading'),
    '@whisper': resolveDefaultRoot(process.env.ROOT_ALIAS_WHISPER, 'Z:/WhisperService', '/home/ronald/ARTURO/WhisperService', '../WhisperService'),
    '@webapps': resolveDefaultRoot(process.env.ROOT_ALIAS_WEBAPPS, 'W:/', '/home/ronald/WebApps', '../WebApps'),
    '@uni': resolveDefaultRoot(process.env.ROOT_ALIAS_UNI, 'C:/Servidor/Proyectos Uni', '/home/ronald/Projects', '../Projects')
};

/**
 * Verifica que una ruta resuelta permanezca estrictamente contenida en alguna raíz autorizada.
 */
function isPathWithinRoots(candidatePath) {
    if (!candidatePath || typeof candidatePath !== 'string' || candidatePath.includes('\0')) return false;
    const resolvedCandidate = path.resolve(candidatePath);
    const allowedBases = [
        ...Object.values(ROOTS).filter(Boolean),
        ROOT_DIR,
        resolvePath(process.env.VAULT_PATH, './vault')
    ].map(b => path.resolve(b));

    return allowedBases.some(base =>
        resolvedCandidate === base || resolvedCandidate.startsWith(base + path.sep)
    );
}

/**
 * Resuelve alias de frontmatter (@cerebro, @api, etc.) asegurando contención estricta en ROOTS.
 */
function resolveAliasPath(anchorVal) {
    if (!anchorVal || typeof anchorVal !== 'string' || anchorVal.includes('\0')) return null;
    const cleaned = anchorVal.trim();
    if (!cleaned) return null;

    for (const [alias, realBase] of Object.entries(ROOTS)) {
        if (cleaned === alias || cleaned.startsWith(alias + '/')) {
            const sub = cleaned.slice(alias.length).replace(/^\/+/, '');
            const base = path.resolve(realBase);
            const resolved = sub ? path.resolve(base, sub) : base;
            if (resolved !== base && !resolved.startsWith(base + path.sep)) {
                return null;
            }
            return resolved;
        }
    }

    const candidate = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(ROOT_DIR, cleaned);
    return isPathWithinRoots(candidate) ? candidate : null;
}

const IGNORED_VAULT_DIRS = (process.env.IGNORED_VAULT_DIRS || '.git,.obsidian,node_modules,BotTrading,Boveda,_Reportes')
    .split(',')
    .map(d => d.trim())
    .filter(Boolean);

const PROJECT_SCAN_PATHS = (process.env.PROJECT_SCAN_PATHS || ROOT_DIR)
    .split(',')
    .map(p => p.trim())
    .filter(Boolean)
    .map(p => resolvePath(p, ROOT_DIR));

const defaultTranscripts = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
const TRANSCRIPTS_PATH = resolvePath(process.env.TRANSCRIPTS_PATH, defaultTranscripts);

module.exports = {
    ROOT_DIR,
    PORT: parseInt(process.env.PORT || '3100', 10),
    LANCEDB_PATH: resolvePath(process.env.LANCEDB_PATH, './data/lancedb_data'),
    VAULT_PATH: resolvePath(process.env.VAULT_PATH, './vault'),
    IGNORED_VAULT_DIRS,
    PROJECT_SCAN_PATHS,
    TRANSCRIPTS_PATH,
    OLLAMA_URL: (process.env.OLLAMA_URL || 'http://127.0.0.1:11434/api/generate').trim(),
    OLLAMA_MODEL_EMBED: (process.env.OLLAMA_MODEL_EMBED || 'qwen3-embedding:8b').trim(),
    OLLAMA_EMBED_KEEP_ALIVE: (process.env.OLLAMA_EMBED_KEEP_ALIVE ?? '2m').trim(),
    OLLAMA_EMBED_NUM_GPU: Number.isFinite(parseInt(process.env.OLLAMA_EMBED_NUM_GPU ?? '0', 10))
        ? parseInt(process.env.OLLAMA_EMBED_NUM_GPU ?? '0', 10)
        : 0,
    OLLAMA_DOC_MODEL: (process.env.OLLAMA_DOC_MODEL || 'gemma4:12b-it-qat').trim(),
    CEREBRO_API_URL: (process.env.CEREBRO_API_URL || 'http://127.0.0.1:3100').trim().replace(/\/+$/, ''),
    DECAY_LAMBDA: parseFloat(process.env.DECAY_LAMBDA || '0.02'),
    WEIGHT_SIMILARITY: parseFloat(process.env.WEIGHT_SIMILARITY || '0.55'),
    WEIGHT_TIME: parseFloat(process.env.WEIGHT_TIME || '0.30'),
    WEIGHT_IMPORTANCE: parseFloat(process.env.WEIGHT_IMPORTANCE || '0.15'),
    MEDIA_SIMILARITY_THRESHOLD: parseFloat(process.env.MEDIA_SIMILARITY_THRESHOLD || '0.62'),
    LINTS_INJECT_THRESHOLD: parseFloat(process.env.LINTS_INJECT_THRESHOLD || '0.32'),
    API_KEY: (process.env.ARTURO_CEREBRO_API_KEY || process.env.ARTURO_API_KEY_DESKTOP || process.env.API_KEY || '').trim(),
    ROOTS,
    isPathWithinRoots,
    resolveAliasPath
};

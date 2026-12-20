/**
 * src/modules/infra/infraWatcherService.js
 *
 * Motor Reactivo de Infraestructura Orientado a Eventos (0 LLMs / 0 VRAM):
 * - Escucha el stream NDJSON de Docker (`/v1.41/events` vía `docker-proxy:2375`) y consulta
 *   `/containers/json?all=1` + `/system/df` para reflejar topología y peso Docker sin tocar `/var/lib/docker`.
 * - Mantiene watchers quirúrgicos NO recursivos (`fs.watch`) sobre binarios, dpkg, manifests de Ollama
 *   y raíces de proyectos (ignorando `Boveda/`, `lancedb_data/`, `node_modules/`, `.git/`).
 * - Recibe eventos privilegiados del host (`POST /api/v1/memory/infra-event` desde `arturo-infra-feeder`)
 *   para rutas propiedad de `root` (`/etc/wolf`, paquetes `apt` del host, `/var/lib/docker`).
 * - Actualiza IN-PLACE (sin duplicar bloques abajo ni generar trashing Syncthing/SMB) las notas:
 *     - `OPERACIONES/Infraestructura/Mapa_Directorios_y_Espacio_Servidor.md`
 *     - `OPERACIONES/Infraestructura/Hardware y Servidores.md`
 * - Calcula espacio global de `/` con `fs.statfsSync` (<0.05ms) y `du -sh` acotado solo a cubetas sucias.
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { VAULT_PATH, LANCEDB_PATH, ROOTS } = require('../../core/env');
const {
    descubrirVerdadServidor,
    actualizarCatalogoModelosVivo
} = require('../reconciler/reconcilerService');
const {
    descubrirBinariosHost,
    listarHerramientasBoveda,
    isAllowedHostBinPath
} = require('../reconciler/toolLifecycleService');
const {
    IGNORED_HEALTH_DIRS,
    runVaultHealthCheck,
    autoHealVault,
    setLastHealthReport
} = require('../reconciler/vaultHealthService');

const CACHE_FILENAME = 'host_infra_cache.json';
const DOCKER_PROXY_HOST = process.env.DOCKER_PROXY_HOST || 'docker-proxy';
const DOCKER_PROXY_PORT = parseInt(process.env.DOCKER_PROXY_PORT || '2375', 10);

const IGNORED_FS_DIRS = new Set(['node_modules', '.git', '.audit-docker', '__pycache__', '.venv', 'dist', 'build']);

// Diccionario PASIVO de apoyo (solo enriquece rutas reales ya descubiertas si no tienen nota directa por ancla)
const PASSIVE_ROLE_HINTS = {
    '/etc/wolf': {
        wiki: '[[Wolf Gaming]] · [[Moonlight]]',
        role: 'Configuración, perfiles y almacenamiento base de juegos en contenedor.'
    },
    '/var/lib/docker': {
        wiki: '[[Docker]]',
        role: 'Almacenamiento de imágenes, volúmenes, redes (`arturo-net`) y contenedores.'
    },
    '/home/ronald/ARTURO': {
        wiki: '[[Arturo]]',
        role: 'Ecosistema central, servicios core, scripts y bóveda.'
    },
    '/home/ronald/ARTURO/API': {
        wiki: '[[Arturo]]',
        role: 'Orquestador central, cola de GPU y vigilancia cognitiva.'
    },
    '/home/ronald/ARTURO/Cerebro': {
        wiki: '[[EventDriven-Knowledge-Graph]]',
        role: 'Motor de memoria episódica, LanceDB y Bóveda.'
    },
    '/home/ronald/ARTURO/Cerebro/Boveda/Media': {
        wiki: '[[Media Intelligence]]',
        role: 'Activos visuales e inspiración indexados en LanceDB.'
    },
    '/home/ronald/ARTURO/WhisperService': {
        wiki: '[[WhisperService]]',
        role: 'Microservicio efímero de transcripción por voz CUDA.'
    },
    '/home/ronald/ARTURO/BotTrading': {
        wiki: '[[Bot_Trading]]',
        role: 'Bot autónomo de análisis financiero.'
    },
    '/home/ronald/ARTURO/scripts': {
        wiki: '[[restic y rclone]]',
        role: 'Automatizaciones de host, backups cifrados y micro-feeder systemd.'
    },
    '/home/ronald/Universidad': {
        wiki: '[[Universidad]]',
        role: 'Proyectos académicos respaldados en Citadel.'
    }
};

function normalizeSlug(str) {
    return String(str || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function listImmediateSubdirs(dirPath) {
    if (!dirPath || !fs.existsSync(dirPath)) return [];
    try {
        return fs.readdirSync(dirPath, { withFileTypes: true })
            .filter(e => e.isDirectory() && !e.name.startsWith('.') && !IGNORED_FS_DIRS.has(e.name))
            .map(e => e.name)
            .sort((a, b) => a.localeCompare(b, 'es'));
    } catch {
        return [];
    }
}

function hostPathToLocalPath(hostPath) {
    if (!hostPath || typeof hostPath !== 'string') return null;
    if (hostPath === '/home/ronald/ARTURO') return ROOTS['@servidor'];
    if (hostPath.startsWith('/home/ronald/ARTURO/')) {
        const rel = hostPath.slice('/home/ronald/ARTURO/'.length);
        return path.join(ROOTS['@servidor'], ...rel.split('/'));
    }
    if (hostPath === '/home/ronald/WebApps') return ROOTS['@webapps'];
    if (hostPath.startsWith('/home/ronald/WebApps/')) {
        const rel = hostPath.slice('/home/ronald/WebApps/'.length);
        return path.join(ROOTS['@webapps'], ...rel.split('/'));
    }
    return null;
}

function isContainerScopedPath(hostPath) {
    return hostPath === '/home/ronald/ARTURO'
        || hostPath.startsWith('/home/ronald/ARTURO/')
        || hostPath.startsWith('/home/ronald/WebApps/');
}

function buildLiveLocalFilesystemSnapshot() {
    const servidorRoot = ROOTS['@servidor'];
    const webappsRoot = ROOTS['@webapps'];
    const arturoExists = Boolean(servidorRoot && fs.existsSync(servidorRoot));
    const webappsExists = Boolean(webappsRoot && fs.existsSync(webappsRoot));

    const arturoDirs = arturoExists ? listImmediateSubdirs(servidorRoot) : null;
    const webappDirs = webappsExists ? listImmediateSubdirs(webappsRoot) : null;

    let arturoFiles = null;
    if (arturoExists) {
        try {
            arturoFiles = fs.readdirSync(servidorRoot, { withFileTypes: true })
                .filter(e => e.isFile() && /\.gguf$/i.test(e.name))
                .map(e => e.name)
                .sort();
        } catch {
            arturoFiles = [];
        }
    }

    const apiRoot = ROOTS['@api'];
    const cerebroRoot = ROOTS['@cerebro'];
    const apiSubdirs = apiRoot && fs.existsSync(apiRoot)
        ? ['database'].filter(s => fs.existsSync(path.join(apiRoot, s)))
        : null;
    const cerebroSubdirs = cerebroRoot && fs.existsSync(cerebroRoot)
        ? ['Boveda', 'lancedb_data'].filter(s => fs.existsSync(path.join(cerebroRoot, s)))
        : null;

    return {
        arturoExists,
        webappsExists,
        arturoDirs,
        arturoFiles,
        apiSubdirs,
        cerebroSubdirs,
        webappDirs,
        hasMedia: Boolean(VAULT_PATH && fs.existsSync(path.join(VAULT_PATH, 'Media')))
    };
}

function bucketSortKey(p) {
    if (p === '/etc/wolf') return '00_/etc/wolf';
    if (p.startsWith('/etc/wolf/')) return `01_${p}`;
    if (p === '/var/lib/docker') return '02_/var/lib/docker';
    if (p === '/home/ronald/ARTURO') return '03_/home/ronald/ARTURO';
    if (p === '/home/ronald/ARTURO/API') return '04_0_API';
    if (p === '/home/ronald/ARTURO/Cerebro') return '04_1_Cerebro';
    if (p === '/home/ronald/ARTURO/Cerebro/Boveda/Media') return '04_2_Media';
    if (p.startsWith('/home/ronald/ARTURO/')) return `04_9_${p}`;
    if (p.startsWith('/home/ronald/WebApps/')) return `05_${p}`;
    if (p.startsWith('/home/ronald/Universidad')) return `06_${p}`;
    return `09_${p}`;
}

function sortBucketPaths(paths = []) {
    return Array.from(new Set(paths.filter(Boolean))).sort((a, b) => bucketSortKey(a).localeCompare(bucketSortKey(b), 'es'));
}

function buildVaultProjectIndex() {
    const entries = [];
    if (!VAULT_PATH || !fs.existsSync(VAULT_PATH)) return entries;

    function walk(dir) {
        let items = [];
        try {
            items = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const it of items) {
            if (it.name.startsWith('.')) continue;
            const full = path.join(dir, it.name);
            if (it.isDirectory()) {
                if (it.name === 'Media' || it.name === 'node_modules') continue;
                walk(full);
            } else if (it.name.endsWith('.md')) {
                try {
                    const head = fs.readFileSync(full, 'utf8').slice(0, 1400);
                    const fmMatch = head.match(/^---\r?\n([\s\S]*?)\r?\n---/);
                    if (!fmMatch) continue;
                    const fm = fmMatch[1];
                    const nombre = it.name.replace(/\.md$/i, '');
                    const idM = fm.match(/^id:\s*["']?([^"'\r\n]+)["']?/m);
                    const id = idM ? idM[1].trim() : '';
                    const relPath = path.relative(VAULT_PATH, full).replace(/\\/g, '/');
                    const resumenM = fm.match(/^resumen:\s*["']?([^"'\r\n]+)["']?/m);
                    const resumen = resumenM ? resumenM[1].trim() : '';

                    const aliases = [];
                    const aliasBlock = fm.match(/^aliases:\r?\n((?:\s+-\s+.*\r?\n?)*)/m);
                    if (aliasBlock) {
                        for (const ln of aliasBlock[1].split(/\r?\n/)) {
                            const m = ln.match(/^\s+-\s+["']?([^"'\r\n]+)["']?/);
                            if (m) aliases.push(m[1].trim());
                        }
                    }

                    const anchorPaths = [];
                    for (const m of fm.matchAll(/^\s*-\s+(?:repo|carpeta|ruta):\s*["']?([^"'\r\n]+)["']?/gm)) {
                        anchorPaths.push(m[1].trim());
                    }

                    entries.push({ id, relPath, nombre, resumen, aliases, anchorPaths });
                } catch {}
            }
        }
    }

    walk(VAULT_PATH);
    return entries;
}

function hostPathToAliases(hostPath) {
    const aliases = [hostPath];
    if (hostPath === '/home/ronald/ARTURO') aliases.push('@servidor');
    else if (hostPath === '/home/ronald/ARTURO/API') aliases.push('@api');
    else if (hostPath === '/home/ronald/ARTURO/Cerebro') aliases.push('@cerebro');
    else if (hostPath === '/home/ronald/ARTURO/Cerebro/Boveda/Media') aliases.push('@cerebro/Boveda/Media');
    else if (hostPath === '/home/ronald/ARTURO/BotTrading') aliases.push('@bot');
    else if (hostPath === '/home/ronald/ARTURO/WhisperService') aliases.push('@whisper');
    else if (hostPath.startsWith('/home/ronald/ARTURO/')) aliases.push('@servidor/' + hostPath.slice('/home/ronald/ARTURO/'.length));
    else if (hostPath.startsWith('/home/ronald/WebApps/')) aliases.push('@webapps/' + hostPath.slice('/home/ronald/WebApps/'.length));
    return aliases;
}

function resolveBucketMetadata(hostPath, vaultIndex = []) {
    const hint = PASSIVE_ROLE_HINTS[hostPath];
    const pathAliases = hostPathToAliases(hostPath);
    const baseName = path.basename(hostPath);
    const baseSlug = normalizeSlug(baseName);

    let matchedNote = null;
    // 1. Buscar por coincidencia exacta de nombre de nota o alias (prioriza [[FloresByDolly]], [[WhisperService]], etc.)
    if (baseSlug) {
        matchedNote = vaultIndex.find(n =>
            normalizeSlug(n.nombre) === baseSlug ||
            (Array.isArray(n.aliases) && n.aliases.some(al => normalizeSlug(al) === baseSlug))
        ) || null;
    }
    // 2. Buscar nota cuyo frontmatter ancle esta carpeta o repo explícitamente,
    //    priorizando proyectos (id "proyecto.*" o ruta "Proyectos/") antes que herramientas ("Herramientas/")
    if (!matchedNote) {
        const anchorMatches = vaultIndex.filter(note =>
            Array.isArray(note.anchorPaths) && note.anchorPaths.some(a => pathAliases.includes(a))
        );
        if (anchorMatches.length > 0) {
            const getNotePath = (n) => String(n.relPath || n.path || n.filePath || '').replace(/\\/g, '/');
            const isProjectNote = (n) =>
                String(n.id || '').startsWith('proyecto.') || getNotePath(n).includes('Proyectos/');
            const isToolNote = (n) =>
                getNotePath(n).includes('Herramientas/') || String(n.id || '').startsWith('herramienta.');

            matchedNote = anchorMatches.find(isProjectNote)
                || anchorMatches.find(n => !isToolNote(n))
                || anchorMatches[0];
        }
    }

    if (hint) {
        return {
            wiki: matchedNote ? `[[${matchedNote.nombre}]]` : hint.wiki,
            role: hint.role
        };
    }

    if (hostPath.startsWith('/etc/wolf/profile-data/user/')) {
        return {
            wiki: '[[Wolf Gaming]] · [[Moonlight]]',
            role: `Contenedor y perfil aislado de gaming (${baseName}).`
        };
    }

    if (matchedNote) {
        const cleanResumen = matchedNote.resumen
            ? (matchedNote.resumen.length > 110 ? matchedNote.resumen.slice(0, 107) + '...' : matchedNote.resumen)
            : `Proyecto documentado en [[${matchedNote.nombre}]].`;
        return {
            wiki: `[[${matchedNote.nombre}]]`,
            role: cleanResumen
        };
    }

    return {
        wiki: '*(sin nota)*',
        role: `Directorio activo detectado dinámicamente en \`${path.posix.dirname(hostPath)}\`.`
    };
}

const AUTO_HEAL_COOLDOWN_MS = 10000;

let isSelfWriting = false;
let isStarted = false;
let flushTimer = null;
let vaultHealthTimer = null;
let lastHealthIssuesTotal = null;
let lastAutoHealAt = 0;
let dockerReconnectTimer = null;
let dockerStreamReq = null;
let activeWatchers = [];
let watchedBucketDirs = new Set();
let dirtyBuckets = new Set();
let dockerDirty = false;
let ollamaDirty = false;
let pendingTrigger = 'init';
let lastDockerLogErrorAt = 0;

const infraState = {
    disk: null,               // { totalHuman, usedHuman, freeHuman, pct, totalGbExact, usedGbExact, freeGbExact }
    buckets: {},              // hostPath -> string (e.g. '14G', '672M')
    activeHostBuckets: [],    // hostPaths reportados como vivos por arturo_infra_feeder
    hostTree: null,           // snapshot estructural vivo enviado por host-feeder
    bucketMeta: {},           // hostPath -> { wiki, role }
    dockerContainers: [],     // Array from /containers/json?all=1
    dockerDfHuman: null,      // e.g. '11.2G'
    hostBins: [],             // Array<{ nombre, ruta, origen }>
    visionModel: null,
    activeModelsDesc: null,   // Resumen dinámico para Hardware y Servidores.md
    lastTrigger: 'boot',
    updatedAt: null
};

function getCacheFilePath() {
    return path.join(LANCEDB_PATH, CACHE_FILENAME);
}

function formatHumanBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return 'N/A';
    if (n === 0) return '0B';
    const units = ['B', 'K', 'M', 'G', 'T'];
    let idx = 0;
    let val = n;
    while (val >= 1024 && idx < units.length - 1) {
        val /= 1024;
        idx++;
    }
    if (idx === 0) return `${Math.round(val)}B`;
    if (val >= 100) return `${Math.round(val)}${units[idx]}`;
    const fixed = val.toFixed(1).replace(/\.0$/, '');
    return `${fixed}${units[idx]}`;
}

function formatGbExact(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return null;
    return (n / (1024 ** 3)).toFixed(2) + ' GB';
}

function readHostStatfs(targetPath = ROOTS['@servidor']) {
    if (typeof fs.statfsSync !== 'function') return null;
    try {
        const probe = fs.existsSync(targetPath) ? targetPath : VAULT_PATH;
        const st = fs.statfsSync(probe);
        const bsize = Number(st.bsize || st.frsize || 4096);
        const totalBytes = Number(st.blocks) * bsize;
        const freeRootBytes = Number(st.bfree) * bsize;
        const freeAvailBytes = Number(st.bavail) * bsize;
        const usedBytes = Math.max(0, totalBytes - freeRootBytes);
        const denom = usedBytes + freeAvailBytes;
        const pctNum = denom > 0 ? Math.round((usedBytes / denom) * 100) : 0;

        return {
            totalHuman: formatHumanBytes(totalBytes),
            usedHuman: formatHumanBytes(usedBytes),
            freeHuman: formatHumanBytes(freeAvailBytes),
            pct: `${pctNum}%`,
            totalGbExact: formatGbExact(totalBytes),
            usedGbExact: formatGbExact(usedBytes),
            freeGbExact: formatGbExact(freeAvailBytes)
        };
    } catch {
        return null;
    }
}

function measureLocalBucketDu(localPath) {
    return new Promise((resolve) => {
        if (!localPath || process.platform === 'win32' || !fs.existsSync(localPath)) {
            return resolve(null);
        }
        execFile('du', ['-sh', localPath], { timeout: 12000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
            if (err || !stdout) return resolve(null);
            const firstToken = String(stdout).trim().split(/\s+/)[0];
            resolve(firstToken || null);
        });
    });
}

function getDockerProxyJson(endpointPath, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: DOCKER_PROXY_HOST,
            port: DOCKER_PROXY_PORT,
            path: endpointPath,
            method: 'GET',
            timeout: timeoutMs
        }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => {
                if (res.statusCode && res.statusCode >= 400) {
                    return reject(new Error(`Docker proxy HTTP ${res.statusCode} en ${endpointPath}`));
                }
                try {
                    resolve(JSON.parse(body));
                } catch (err) {
                    reject(new Error(`JSON inválido desde Docker proxy ${endpointPath}: ${err.message}`));
                }
            });
        });

        req.on('timeout', () => {
            req.destroy(new Error(`Timeout consultando ${endpointPath}`));
        });
        req.on('error', reject);
        req.end();
    });
}

function formatDockerPorts(ports = []) {
    if (!Array.isArray(ports) || ports.length === 0) return '`interno`';
    const seen = new Set();
    const formatted = [];

    for (const p of ports) {
        if (!p || !p.PublicPort) {
            if (p && p.PrivatePort && !seen.has(`priv:${p.PrivatePort}`)) {
                seen.add(`priv:${p.PrivatePort}`);
            }
            continue;
        }
        const ip = p.IP === '::' ? null : (p.IP || '0.0.0.0');
        if (!ip) continue; // Evitar duplicar línea IPv6 ::
        const entry = `${ip}:${p.PublicPort}->${p.PrivatePort}/${p.Type || 'tcp'}`;
        if (!seen.has(entry)) {
            seen.add(entry);
            formatted.push(`\`${entry}\``);
        }
    }

    if (formatted.length === 0) return '`interno`';
    return formatted.join(', ');
}

function resolveComposeEcosystem(container) {
    const labels = container.Labels || {};
    const project = String(labels['com.docker.compose.project'] || '').trim();
    if (!project) return 'Standalone';
    const lower = project.toLowerCase();
    if (lower === 'arturo') return 'Arturo Core';
    if (lower === 'oasisstore') return 'OasisStore';
    if (lower === 'floresbydolly') return 'FloresByDolly';
    return project;
}

async function refreshDockerSnapshot() {
    try {
        const containersRaw = await getDockerProxyJson('/containers/json?all=1');
        if (Array.isArray(containersRaw)) {
            infraState.dockerContainers = containersRaw
                .map((c) => {
                    const rawName = Array.isArray(c.Names) && c.Names[0] ? c.Names[0].replace(/^\/+/, '') : (c.Id || '').slice(0, 12);
                    return {
                        ecosystem: resolveComposeEcosystem(c),
                        name: rawName,
                        image: c.Image || '-',
                        state: c.State || 'unknown',
                        status: c.Status || c.State || 'unknown',
                        ports: formatDockerPorts(c.Ports)
                    };
                })
                .sort((a, b) => a.ecosystem.localeCompare(b.ecosystem) || a.name.localeCompare(b.name));
        }

        try {
            const df = await getDockerProxyJson('/system/df', 8000);
            if (df && typeof df === 'object') {
                const imgBytes = (df.Images || []).reduce((acc, i) => acc + Math.max(0, Number(i.Size || 0)), 0);
                const volBytes = (df.Volumes || []).reduce((acc, v) => acc + Math.max(0, Number(v?.UsageData?.Size || 0)), 0);
                const ctrBytes = (df.Containers || []).reduce((acc, c) => acc + Math.max(0, Number(c.SizeRw || 0)), 0);
                const buildBytes = (df.BuildCache || []).reduce((acc, b) => acc + Math.max(0, Number(b.Size || 0)), 0);
                const totalDockerBytes = imgBytes + volBytes + ctrBytes + buildBytes;
                if (totalDockerBytes > 0) {
                    const human = formatHumanBytes(totalDockerBytes);
                    infraState.dockerDfHuman = human;
                    if (!infraState.buckets['/var/lib/docker'] || infraState.buckets['/var/lib/docker'] === 'N/A') {
                        infraState.buckets['/var/lib/docker'] = human;
                    }
                }
            }
        } catch {
            // /system/df puede no estar habilitado si docker-proxy aún no se recrea con SYSTEM=1
        }
        return true;
    } catch {
        return false;
    }
}

function isValidHumanSize(val) {
    return typeof val === 'string' && /^\d+(?:\.\d+)?[BKMGT]$/i.test(val.trim());
}

function pruneStaleContainerBuckets(bucketsObj) {
    const servidorVisible = Boolean(ROOTS['@servidor'] && fs.existsSync(ROOTS['@servidor']));
    const webappsVisible = Boolean(ROOTS['@webapps'] && fs.existsSync(ROOTS['@webapps']));

    for (const key of Object.keys(bucketsObj)) {
        if (!isContainerScopedPath(key)) continue;
        if (key.startsWith('/home/ronald/ARTURO') && !servidorVisible) continue;
        if (key.startsWith('/home/ronald/WebApps') && !webappsVisible) continue;

        const local = hostPathToLocalPath(key);
        if (!local || !fs.existsSync(local)) {
            delete bucketsObj[key];
        }
    }
}

function loadPersistedCache() {
    try {
        const cachePath = getCacheFilePath();
        if (!fs.existsSync(cachePath)) return;
        const data = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        if (data.buckets && typeof data.buckets === 'object') {
            for (const [k, v] of Object.entries(data.buckets)) {
                if (isValidHumanSize(v)) {
                    infraState.buckets[k] = v.trim();
                }
            }
        }
        if (Array.isArray(data.activeHostBuckets)) {
            infraState.activeHostBuckets = data.activeHostBuckets.filter(Boolean);
        }
        if (data.hostTree && typeof data.hostTree === 'object') {
            infraState.hostTree = data.hostTree;
        }
        if (data.disk && typeof data.disk === 'object') {
            infraState.disk = data.disk;
        }
        if (Array.isArray(data.hostBins)) {
            infraState.hostBins = data.hostBins.filter(item => item && isAllowedHostBinPath(item.ruta));
        }
        pruneStaleContainerBuckets(infraState.buckets);
    } catch {
        // Cache opcional
    }
}

function persistHostCacheAtomic() {
    try {
        if (!fs.existsSync(LANCEDB_PATH)) {
            fs.mkdirSync(LANCEDB_PATH, { recursive: true });
        }
        const cachePath = getCacheFilePath();
        const tmpPath = path.join(LANCEDB_PATH, `.${CACHE_FILENAME}.tmp`);
        const payload = JSON.stringify({
            updatedAt: new Date().toISOString(),
            disk: infraState.disk,
            buckets: infraState.buckets,
            activeHostBuckets: infraState.activeHostBuckets,
            hostTree: infraState.hostTree,
            hostBins: infraState.hostBins
        }, null, 2);
        fs.writeFileSync(tmpPath, payload, 'utf8');
        fs.renameSync(tmpPath, cachePath);
    } catch {
        // Ignorar si no es escribible
    }
}

function seedHostOnlyWeightsFromExistingMapa(mapaContent) {
    if (!mapaContent) return;
    const regex = /^\|\s*`([^`|]+)`(?:\s*\(Total\))?\s*\|\s*`?([^`|]+?)`?\s*\|/gm;
    for (const m of mapaContent.matchAll(regex)) {
        const rawPath = m[1].trim();
        const weight = m[2].trim();
        if (!rawPath.startsWith('/') || !isValidHumanSize(weight)) continue;
        // Nunca re-inyectar rutas del contenedor que ya no existan en disco
        if (isContainerScopedPath(rawPath)) {
            const local = hostPathToLocalPath(rawPath);
            if (!local || !fs.existsSync(local)) continue;
        }
        if (!infraState.buckets[rawPath]) {
            infraState.buckets[rawPath] = weight;
        }
    }
}

function formatNowLocal(dateObj = new Date()) {
    const pad = n => String(n).padStart(2, '0');
    const yyyy = dateObj.getFullYear();
    const mm = pad(dateObj.getMonth() + 1);
    const dd = pad(dateObj.getDate());
    const hh = pad(dateObj.getHours());
    const mi = pad(dateObj.getMinutes());
    const ss = pad(dateObj.getSeconds());
    return {
        dateStr: `${yyyy}-${mm}-${dd}`,
        dateTimeStr: `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`
    };
}

function collectDynamicBucketsFromState(state, localSnap) {
    const set = new Set();

    // 1. Si hay snapshot local vivo (p. ej. Linux dentro del contenedor), es autoritativo para ARTURO y WebApps
    if (localSnap && localSnap.arturoExists) {
        set.add('/home/ronald/ARTURO');
        for (const dir of (localSnap.arturoDirs || [])) {
            set.add(`/home/ronald/ARTURO/${dir}`);
        }
        if (localSnap.hasMedia) {
            set.add('/home/ronald/ARTURO/Cerebro/Boveda/Media');
        }
    }
    if (localSnap && localSnap.webappsExists) {
        for (const dir of (localSnap.webappDirs || [])) {
            set.add(`/home/ronald/WebApps/${dir}`);
        }
    }

    // 2. Host-only buckets (o explícitos en state.activeBuckets en tests)
    const explicitActive = Array.isArray(state.activeBuckets) ? state.activeBuckets : state.activeHostBuckets;
    if (Array.isArray(explicitActive) && explicitActive.length > 0) {
        for (const p of explicitActive) {
            if (!p) continue;
            if (isContainerScopedPath(p)) {
                if (p.startsWith('/home/ronald/ARTURO') && localSnap?.arturoExists) continue;
                if (p.startsWith('/home/ronald/WebApps') && localSnap?.webappsExists) continue;
            }
            set.add(p);
        }
    } else {
        // Fallback puro si no llegó feeder aún (ej. tests unitarios aislados sin filesystem local)
        for (const p of Object.keys(state.buckets || {})) {
            if (isContainerScopedPath(p)) {
                if (p.startsWith('/home/ronald/ARTURO') && localSnap?.arturoExists) continue;
                if (p.startsWith('/home/ronald/WebApps') && localSnap?.webappsExists) continue;
            }
            set.add(p);
        }
    }

    return sortBucketPaths(Array.from(set));
}

function deriveImmediateSubdirs(prefix, activeBuckets, explicitList) {
    if (Array.isArray(explicitList)) return explicitList;
    const out = new Set();
    for (const p of activeBuckets) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        if (!rest) continue;
        const first = rest.split('/')[0];
        if (first && !first.startsWith('.')) out.add(first);
    }
    return Array.from(out).sort((a, b) => a.localeCompare(b, 'es'));
}

function buildDynamicTreeSection(disk, activeBuckets, state = {}, metaMap = {}) {
    const totalDesc = disk?.totalGbExact || disk?.totalHuman || 'N/A';
    const freeDesc = disk?.freeGbExact || disk?.freeHuman || 'N/A';
    const ht = state.hostTree || {};
    const lt = state.localTree || {};
    const bset = new Set(activeBuckets);

    const lines = [`/ (Raíz del Servidor Ubuntu — ${totalDesc} Total | ${freeDesc} Libres)`];

    // /etc/
    const hasWolf = bset.has('/etc/wolf') || activeBuckets.some(p => p.startsWith('/etc/wolf/')) || (ht.wolfProfiles || []).length > 0;
    const hasAptHook = ht.hasAptHook !== false;
    if (hasWolf || hasAptHook) {
        lines.push('├── /etc/');
        if (hasAptHook) {
            lines.push(`│   ${hasWolf ? '├' : '└'}── /etc/apt/apt.conf.d/99-arturo-inventario  → Hook automático Post-Invoke de paquetes`);
        }
        if (hasWolf) {
            lines.push('│   └── /etc/wolf/                                → Configuración y perfiles de [[Wolf Gaming]] + [[Moonlight]]');
            const wolfProfiles = deriveImmediateSubdirs('/etc/wolf/profile-data/user/', activeBuckets, ht.wolfProfiles);
            const showCfg = ht.wolfCfg !== false;
            if (showCfg) {
                lines.push(`│       ${wolfProfiles.length > 0 ? '├' : '└'}── cfg/                                  → config.toml y emparejamiento de clientes`);
            }
            if (wolfProfiles.length > 0) {
                lines.push('│       └── profile-data/user/                    → Perfiles aislados de gaming en contenedor');
                wolfProfiles.forEach((prof, idx) => {
                    const branch = idx === wolfProfiles.length - 1 ? '└──' : '├──';
                    lines.push(`│           ${branch} ${prof}/`);
                });
            }
        }
        lines.push('│');
    }

    // /var/lib/docker/
    if (bset.has('/var/lib/docker') || ht.hasDockerRoot) {
        lines.push('├── /var/');
        lines.push('│   └── /var/lib/docker/                          → Volúmenes, imágenes y capas de [[Docker]]');
        lines.push('│');
    }

    // Ollama
    const ollamaDirs = Array.isArray(ht.ollamaDirs) ? ht.ollamaDirs : ['/usr/share/ollama'];
    if (ollamaDirs.length > 0) {
        lines.push(`├── ${ollamaDirs.join(' (y ')}${ollamaDirs.length > 1 ? ')' : '/'}              → Pesos GGUF de [[Ollama]] (ver [[Catálogo de Modelos Locales]])`);
        lines.push('│');
    }

    // /home/ronald/
    const arturoDirs = deriveImmediateSubdirs('/home/ronald/ARTURO/', activeBuckets, lt.arturoDirs || ht.arturoDirs);
    const arturoFiles = lt.arturoFiles || ht.arturoFiles || [];
    const webappDirs = deriveImmediateSubdirs('/home/ronald/WebApps/', activeBuckets, lt.webappDirs || ht.webappDirs);
    const hasUni = bset.has('/home/ronald/Universidad') || Boolean(ht.hasUniversidad);

    lines.push('└── /home/ronald/');
    const homeSections = [];
    if (bset.has('/home/ronald/ARTURO') || arturoDirs.length > 0) homeSections.push('arturo');
    if (webappDirs.length > 0) homeSections.push('webapps');
    if (hasUni) homeSections.push('uni');

    for (let sIdx = 0; sIdx < homeSections.length; sIdx++) {
        const sec = homeSections[sIdx];
        const isLastHome = sIdx === homeSections.length - 1;
        const hPrefix = isLastHome ? '└──' : '├──';
        const hChildPad = isLastHome ? '    ' : '│   ';

        if (sec === 'arturo') {
            lines.push(`    ${hPrefix} ARTURO/                                   → Ecosistema Central (Montado en Windows como Z:\\)`);
            const arturoItems = [
                ...arturoDirs.map(d => ({ kind: 'dir', name: d })),
                ...arturoFiles.map(f => ({ kind: 'file', name: f }))
            ];
            arturoItems.forEach((it, idx) => {
                const isLastA = idx === arturoItems.length - 1;
                const aPrefix = isLastA ? '└──' : '├──';
                const aChildPad = isLastA ? '    ' : '│   ';
                const fullPath = `/home/ronald/ARTURO/${it.name}`;
                if (it.kind === 'dir') {
                    const meta = metaMap[fullPath];
                    const wikiTag = meta && meta.wiki && !meta.wiki.startsWith('*(') ? `${meta.wiki} — ` : '';
                    const desc = meta ? meta.role : `Subdirectorio en ARTURO`;
                    lines.push(`    ${hChildPad}${aPrefix} ${it.name}/`.padEnd(50, ' ') + `→ ${wikiTag}${desc}`);
                    if (it.name === 'API') {
                        const apiSubs = lt.apiSubdirs || ht.apiSubdirs || [];
                        apiSubs.forEach((sub, j) => {
                            const subBranch = j === apiSubs.length - 1 ? '└──' : '├──';
                            lines.push(`    ${hChildPad}${aChildPad}${subBranch} ${sub}/`);
                        });
                    } else if (it.name === 'Cerebro') {
                        const cerSubs = lt.cerebroSubdirs || ht.cerebroSubdirs || [];
                        cerSubs.forEach((sub, j) => {
                            const subBranch = j === cerSubs.length - 1 ? '└──' : '├──';
                            lines.push(`    ${hChildPad}${aChildPad}${subBranch} ${sub}/`);
                        });
                    }
                } else {
                    lines.push(`    ${hChildPad}${aPrefix} ${it.name}`.padEnd(50, ' ') + '→ Modelo GGUF en disco');
                }
            });
            if (!isLastHome) lines.push('    │');
        } else if (sec === 'webapps') {
            lines.push(`    ${hPrefix} WebApps/                                  → Aplicaciones en Producción (Montado en Windows como W:\\)`);
            webappDirs.forEach((w, idx) => {
                const wPrefix = idx === webappDirs.length - 1 ? '└──' : '├──';
                const meta = metaMap[`/home/ronald/WebApps/${w}`];
                const wikiTag = meta && meta.wiki && !meta.wiki.startsWith('*(') ? `${meta.wiki} — ` : '';
                lines.push(`    ${hChildPad}${wPrefix} ${w}/`.padEnd(50, ' ') + `→ ${wikiTag}${meta ? meta.role : 'Aplicación web'}`);
            });
            if (!isLastHome) lines.push('    │');
        } else if (sec === 'uni') {
            lines.push(`    ${hPrefix} Universidad/                              → [[Universidad]] (Proyectos académicos respaldados en Citadel)`);
        }
    }

    return `## 2. Árbol Estructural de Directorios Útiles (Desde Raíz \`/\`)

Se omiten los sistemas de archivos virtuales o efímeros del kernel (\`/proc\`, \`/sys\`, \`/dev\`, \`/run\`, \`/snap\`, \`/tmp\`, \`/lost+found\`) para documentar únicamente las rutas vivas existentes en la [[Hardware y Servidores|Torre]]:

\`\`\`text
${lines.join('\n')}
\`\`\``;
}

/**
 * Renderizador determinista IN-PLACE (auto-reparable) para `Mapa_Directorios_y_Espacio_Servidor.md`.
 * Identidad única: Estado del disco `/`, árbol estructural vivo desde `/` y pesos reales por directorio existente.
 */
function renderMapaDirectorios(existingContent, state, _binariosMap, _notasHerramientas, nowObj = new Date()) {
    let out = String(existingContent || '');
    const { dateStr, dateTimeStr } = formatNowLocal(nowObj);

    // 1. Frontmatter actualizado
    out = out.replace(/^actualizado:\s*.*$/m, `actualizado: ${dateStr}`);

    // 2. Callout descriptivo de arquitectura viva
    out = out.replace(
        /^>\s*\*\*Nota de Infraestructura[^\r\n]*/m,
        '> **Nota de Infraestructura en Texto Plano (`vectorizar: false`):** Este archivo mantiene en vivo el almacenamiento desde `/` y los pesos por carpeta (`infraEventWatcherService.js` + micro-feeder `systemd`), sin consumir inferencia LLM ni duplicar fichas de `OPERACIONES/Herramientas/`.'
    );

    const diskRow = state.disk
        ? `| \`/\` (SSD Principal Torre) | **${state.disk.totalHuman}** | **${state.disk.usedHuman}** | **${state.disk.freeHuman}** | **${state.disk.pct}** | Auditable con [[ncdu]] (\`sudo ncdu -x /\`) |`
        : `| \`/\` (SSD Principal Torre) | **N/A** | **N/A** | **N/A** | **N/A** | Auditable con [[ncdu]] (\`sudo ncdu -x /\`) |`;

    const sec1Block = `## 1. Estado Global del Almacenamiento (\`/\`)\n\n| Punto de Montaje | Capacidad Total | Espacio Usado | Espacio Libre | Uso (%) | Auditoría Interactiva |\n|---|---|---|---|---|---|\n${diskRow}`;

    // Resolver lista dinámica de directorios realmente vivos y sus metadatos
    const activeBuckets = sortBucketPaths(
        Array.isArray(state.activeBuckets) && state.activeBuckets.length > 0
            ? state.activeBuckets
            : Object.keys(state.buckets || {})
    );
    const metaMap = state.bucketMeta || {};
    const resolvedMeta = {};
    for (const p of activeBuckets) {
        resolvedMeta[p] = metaMap[p] || resolveBucketMetadata(p, state.vaultIndex || []);
    }

    const sec2Block = buildDynamicTreeSection(state.disk, activeBuckets, state, resolvedMeta);

    // Sección 3: Tabla Unificada dinámica (solo rutas vivas)
    const sec3Rows = [
        '| Ruta Absoluta en la Torre | Peso Actual | Nodo en Bóveda (`[[Wikilink]]`) | Rol en la Infraestructura |',
        '|---|---|---|---|'
    ];
    for (const hostPath of activeBuckets) {
        const rawPeso = state.buckets ? state.buckets[hostPath] : null;
        const peso = isValidHumanSize(rawPeso) ? rawPeso : 'N/A';
        const meta = resolvedMeta[hostPath];
        sec3Rows.push(`| \`${hostPath}\` | \`${peso}\` | ${meta.wiki} | ${meta.role} |`);
    }
    const sec3Block = `## 3. Mapa de Directorios Clave, Pesos Reales y Vínculos en la Bóveda\n\n${sec3Rows.join('\n')}`;

    const autoFooter = `<!-- auto:begin -->\nactualizado_por_evento: ${dateTimeStr} | origen: ${state.lastTrigger || 'evento'}\n<!-- auto:end -->\n`;

    // Auto-reparación si faltan Secciones 1, 2 o 3
    const hasAllCoreSections = /## 1\. Estado Global/.test(out)
        && /## 2\. Árbol Estructural/.test(out)
        && /## 3\. Mapa de Directorios/.test(out);

    if (!hasAllCoreSections) {
        const prefixMatch = out.match(/^[\s\S]*?(?=\r?\n---\r?\n|\r?\n## \d+\.)/);
        const headerPrefix = prefixMatch ? prefixMatch[0].trimEnd() : out.trimEnd();
        return `${headerPrefix}\n\n---\n\n${sec1Block}\n\n---\n\n${sec2Block}\n\n---\n\n${sec3Block}\n\n${autoFooter}`;
    }

    // Actualización IN-PLACE de Sección 1, Sección 2 (árbol dinámico) y Sección 3 -> EOF
    if (state.disk) {
        const rowRegex = /^\|\s*`\/` \(SSD Principal Torre\)\s*\|.*\|$/m;
        if (rowRegex.test(out)) {
            out = out.replace(rowRegex, diskRow);
        }
    }

    const sec2Regex = /## 2\. Árbol Estructural[\s\S]*?(?=\r?\n---\r?\n|\r?\n## 3\.)/;
    if (sec2Regex.test(out)) {
        out = out.replace(sec2Regex, sec2Block);
    }

    const sec3ToEofRegex = /## 3\. Mapa de Directorios[\s\S]*$/;
    if (sec3ToEofRegex.test(out)) {
        out = out.replace(sec3ToEofRegex, `${sec3Block}\n\n${autoFooter}`);
    } else {
        out = out.trimEnd() + `\n\n${sec3Block}\n\n${autoFooter}`;
    }

    return out;
}

function buildActiveModelsSummaryText(truth) {
    if (!truth) return null;
    const configured = Array.isArray(truth.configuredRoles) ? truth.configuredRoles : [];
    const embedModel = truth.rolesActivos?.embedding || 'qwen3-embedding:8b';
    const embedDim = truth.rolesActivos?.embeddingDim || 4096;

    const genModels = [];
    for (const r of configured) {
        if ((!r.isOllamaModel && !r.isDockerLlm) || r.envKey === 'OLLAMA_MODEL_EMBED') continue;
        const label = r.dockerService?.alias || r.modelo;
        if (label && !genModels.includes(label)) genModels.push(label);
    }
    if (genModels.length === 0 && truth.rolesActivos?.llmPrincipal) {
        genModels.push(truth.rolesActivos.llmPrincipal);
    }

    const parts = [
        ...genModels.map(m => `\`${m}\``),
        `\`${embedModel}\` (${embedDim}d)`
    ];
    if (parts.length === 0) return null;
    if (parts.length === 1) return parts[0];
    return `${parts.slice(0, -1).join(', ')} y ${parts[parts.length - 1]}`;
}

/**
 * Renderizador determinista IN-PLACE para `Hardware y Servidores.md`.
 * Identidad única: Hardware físico, servicios nativos y Topología Docker Viva.
 * (No incluye pesos de disco ni listados duplicados de herramientas CLI).
 */
function renderHardwareServidores(existingContent, state, nowObj = new Date()) {
    let out = String(existingContent || '');
    const { dateStr } = formatNowLocal(nowObj);

    if (Array.isArray(state.dockerContainers) && state.dockerContainers.length > 0) {
        const rows = [
            '| Ecosistema | Contenedor | Imagen / Build | Estado | Puertos Expuestos |',
            '|---|---|---|---|---|',
            ...state.dockerContainers.map(c => `| ${c.ecosystem} | \`${c.name}\` | \`${c.image}\` | ${c.status} | ${c.ports} |`)
        ];
        const secDockerRegex = /### 3\. Topologia Docker Viva[^\n]*\r?\n[\s\S]*?(?=\r?\n### 4\.|\r?\n## )/;
        if (secDockerRegex.test(out)) {
            out = out.replace(
                secDockerRegex,
                `### 3. Topologia Docker Viva (Inspeccionada en vivo vía \`docker-proxy\`)\n${rows.join('\n')}\n`
            );
        }
    }

    if (state.visionModel) {
        out = out.replace(/robit\/ornith-vision:9b/g, state.visionModel);
    }

    if (state.activeModelsDesc) {
        out = out.replace(
            /^(\s*-\s*\*\*Nivel 1\.5 \(Actual\):\*\*[^\r\n]*\bcorriendo\s+)[^\r\n]+/m,
            `$1${state.activeModelsDesc.replace(/\.+$/, '')}.`
        );
    }

    // Actualizar contador en <!-- auto:begin --> preservando anclas_resueltas existentes
    const activeCount = Array.isArray(state.dockerContainers)
        ? state.dockerContainers.filter(c => c.state === 'running').length
        : null;
    if (activeCount !== null && out.includes('<!-- auto:begin -->')) {
        out = out.replace(
            /<!-- auto:begin -->([\s\S]*?)<!-- auto:end -->/,
            (_, inner) => {
                let updated = inner.replace(/^verificado:\s*\S+/m, `verificado: ${dateStr}`);
                if (/docker_activos:\s*\d+/.test(updated)) {
                    updated = updated.replace(/docker_activos:\s*\d+/, `docker_activos: ${activeCount}`);
                } else {
                    updated = updated.replace(/^(verificado:.*)$/m, `$1 | docker_activos: ${activeCount}`);
                }
                return `<!-- auto:begin -->${updated}<!-- auto:end -->`;
            }
        );
    }

    return out;
}

function normalizeForStructuralDiff(md) {
    return String(md || '')
        .replace(/\r\n/g, '\n')
        .replace(/^actualizado:\s*.*$/mg, 'actualizado: _')
        .replace(/^actualizado_por_evento:.*$/mg, 'actualizado_por_evento: _')
        .replace(/^verificado:\s*\S+/mg, 'verificado: _')
        .trim();
}

function atomicWriteIfMeaningfulChange(filePath, nextContent) {
    if (!fs.existsSync(filePath)) return false;
    const prevContent = fs.readFileSync(filePath, 'utf8');

    const prevHash = crypto.createHash('sha256').update(normalizeForStructuralDiff(prevContent), 'utf8').digest('hex');
    const nextHash = crypto.createHash('sha256').update(normalizeForStructuralDiff(nextContent), 'utf8').digest('hex');
    if (prevHash === nextHash) return false;

    const dir = path.dirname(filePath);
    const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp`);

    isSelfWriting = true;
    try {
        fs.writeFileSync(tmpPath, nextContent, 'utf8');
        fs.renameSync(tmpPath, filePath);
        return true;
    } finally {
        setTimeout(() => { isSelfWriting = false; }, 400);
    }
}

function ensureDynamicBucketWatchers(bucketPaths = []) {
    if (process.platform === 'win32' || !isStarted) return;

    for (const hostPath of bucketPaths) {
        const local = hostPathToLocalPath(hostPath);
        if (!local || watchedBucketDirs.has(local) || !fs.existsSync(local)) continue;
        watchedBucketDirs.add(local);
        const slug = path.basename(local).toLowerCase().replace(/[^a-z0-9]/g, '_');
        safeWatchDir(local, (_ev, fname) => {
            if (fname === '.env' || fname === 'docker-compose.yml') {
                ollamaDirty = true;
                scheduleFlush('fs:env_models', 1500);
                return;
            }
            dirtyBuckets.add(hostPath);
            if (hostPath.startsWith('/home/ronald/ARTURO/')) {
                dirtyBuckets.add('/home/ronald/ARTURO');
            }
            scheduleFlush(`fs:${slug || 'dir'}`, 3000);
        });
    }
}

function ensureOllamaManifestWatchers(ollamaManifestsDir) {
    if (process.platform === 'win32' || !isStarted || !ollamaManifestsDir) return;
    const libDir = path.join(ollamaManifestsDir, 'registry.ollama.ai', 'library');
    if (!fs.existsSync(libDir)) return;

    for (const sub of listImmediateSubdirs(libDir)) {
        const full = path.join(libDir, sub);
        if (watchedBucketDirs.has(full)) continue;
        watchedBucketDirs.add(full);
        safeWatchDir(full, () => {
            ollamaDirty = true;
            scheduleFlush('fs:ollama_tag', 2000);
        });
    }
}

async function flushInfraUpdates(reason = 'evento') {
    const t0 = Date.now();
    const mapaPath = path.join(VAULT_PATH, 'OPERACIONES', 'Infraestructura', 'Mapa_Directorios_y_Espacio_Servidor.md');
    const hwPath = path.join(VAULT_PATH, 'OPERACIONES', 'Infraestructura', 'Hardware y Servidores.md');

    const mapaOriginal = fs.existsSync(mapaPath) ? fs.readFileSync(mapaPath, 'utf8') : '';
    seedHostOnlyWeightsFromExistingMapa(mapaOriginal);
    pruneStaleContainerBuckets(infraState.buckets);

    // 1. Medición instantánea de `/` por syscall statfsSync + snapshot vivo de carpetas reales
    const statfs = readHostStatfs(ROOTS['@servidor']);
    if (statfs) {
        infraState.disk = statfs;
    }

    const localSnap = buildLiveLocalFilesystemSnapshot();
    infraState.localTree = localSnap;

    const activeBuckets = collectDynamicBucketsFromState(infraState, localSnap);
    ensureDynamicBucketWatchers(activeBuckets);

    // Si apareció una carpeta nueva sin peso en caché (o primer arranque), encolarla para medir du -sh
    for (const hostPath of activeBuckets) {
        if (!isValidHumanSize(infraState.buckets[hostPath]) && hostPathToLocalPath(hostPath)) {
            dirtyBuckets.add(hostPath);
        }
    }

    // 2. Medir únicamente cubetas sucias accesibles por UID actual (sin recorrer todo el servidor)
    if (dirtyBuckets.size > 0) {
        const targets = Array.from(dirtyBuckets);
        dirtyBuckets.clear();
        await Promise.all(targets.map(async (hostPath) => {
            const localPath = hostPathToLocalPath(hostPath);
            if (!localPath) return;
            if (!fs.existsSync(localPath)) {
                delete infraState.buckets[hostPath];
                return;
            }
            const measured = await measureLocalBucketDu(localPath);
            if (measured && isValidHumanSize(measured)) {
                infraState.buckets[hostPath] = measured;
            }
        }));
    }

    // 3. Refrescar snapshot Docker si marcó cambio o si aún no hay snapshot
    if (dockerDirty || infraState.dockerContainers.length === 0) {
        dockerDirty = false;
        await refreshDockerSnapshot();
    }

    // 4. Sincronizar Catálogo de Modelos y resumen activo cuando cambian manifests de Ollama o archivos .env
    let updatedCatalog = false;
    if (ollamaDirty || !infraState.activeModelsDesc) {
        const shouldSyncCatalog = ollamaDirty;
        ollamaDirty = false;
        try {
            const truth = await descubrirVerdadServidor();
            infraState.visionModel = truth.rolesActivos?.vision || infraState.visionModel;
            infraState.activeModelsDesc = buildActiveModelsSummaryText(truth) || infraState.activeModelsDesc;
            if (shouldSyncCatalog) {
                const catRes = actualizarCatalogoModelosVivo(truth);
                updatedCatalog = Boolean(catRes && catRes.updated);
            }
        } catch (err) {
            console.warn(`[INFRA:OLLAMA_WATCH] ${err.message}`);
        }
    }

    // 5. Descubrir binarios dinámicamente y listar notas de herramientas
    const binariosMap = descubrirBinariosHost({
        hostBinsOverride: infraState.hostBins.length > 0 ? infraState.hostBins : null
    });
    const notasHerramientas = listarHerramientasBoveda();

    // 6. Enriquecer metadatos de cada carpeta activa leyendo las notas reales de la Bóveda
    const vaultIndex = buildVaultProjectIndex();
    const bucketMeta = {};
    for (const p of activeBuckets) {
        bucketMeta[p] = resolveBucketMetadata(p, vaultIndex);
    }

    infraState.lastTrigger = reason;
    infraState.updatedAt = new Date().toISOString();

    let updatedMapa = false;
    let updatedHw = false;

    if (mapaOriginal) {
        const renderState = {
            ...infraState,
            activeBuckets,
            localTree: localSnap,
            bucketMeta
        };
        const nextMapa = renderMapaDirectorios(mapaOriginal, renderState, binariosMap, notasHerramientas);
        updatedMapa = atomicWriteIfMeaningfulChange(mapaPath, nextMapa);
    }

    // Hardware y Servidores.md se actualiza ante Docker, modelos, boot o arranque (evita re-vectorización por disco)
    const shouldRefreshHardware = reason === 'startup'
        || reason === 'host:boot'
        || reason === 'self-heal'
        || reason === 'host:ollama'
        || reason === 'host:env'
        || reason === 'fs:env_models'
        || reason.startsWith('docker:')
        || reason.startsWith('fs:ollama')
        || updatedCatalog;
    if (shouldRefreshHardware && fs.existsSync(hwPath)) {
        const hwOriginal = fs.readFileSync(hwPath, 'utf8');
        const nextHw = renderHardwareServidores(hwOriginal, infraState);
        updatedHw = atomicWriteIfMeaningfulChange(hwPath, nextHw);
    }

    if (updatedMapa || updatedHw || updatedCatalog) {
        persistHostCacheAtomic();
        const changedList = [
            updatedMapa ? 'Mapa_Directorios' : null,
            updatedHw ? 'Hardware_y_Servidores' : null,
            updatedCatalog ? 'Catalogo_Modelos_Locales' : null
        ].filter(Boolean).join('+');
        console.log(`[INFRA:EVENT] actualizado=${changedList} | trigger=${reason} | ${Date.now() - t0}ms`);
    }

    return { updatedMapa, updatedHw, updatedCatalog, reason };
}

function scheduleFlush(reason, delayMs = 2500) {
    pendingTrigger = reason || pendingTrigger;
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
        flushTimer = null;
        flushInfraUpdates(pendingTrigger).catch(err => {
            console.warn(`[INFRA:FLUSH_ERROR] ${err.message}`);
        });
    }, delayMs);
}

/**
 * Procesa notificaciones del micro-feeder del host (`/api/v1/memory/infra-event`).
 */
async function procesarEventoHostFeeder(payload = {}) {
    const trigger = String(payload.trigger || payload.event || 'host-feeder');

    if (payload.hostDisk && typeof payload.hostDisk === 'object') {
        const hd = payload.hostDisk;
        infraState.disk = {
            totalHuman: hd.total || infraState.disk?.totalHuman || 'N/A',
            usedHuman: hd.used || infraState.disk?.usedHuman || 'N/A',
            freeHuman: hd.free || infraState.disk?.freeHuman || 'N/A',
            pct: hd.pct || infraState.disk?.pct || '0%',
            totalGbExact: hd.totalGbExact || infraState.disk?.totalGbExact || null,
            usedGbExact: hd.usedGbExact || infraState.disk?.usedGbExact || null,
            freeGbExact: hd.freeGbExact || infraState.disk?.freeGbExact || null
        };
    }

    // Lista autoritativa de cubetas vivas enviadas por el host -> purgar de inmediato carpetas borradas
    if (Array.isArray(payload.activeBuckets)) {
        const alive = sortBucketPaths(payload.activeBuckets);
        const aliveSet = new Set(alive);
        infraState.activeHostBuckets = alive;
        for (const existingKey of Object.keys(infraState.buckets)) {
            if (!aliveSet.has(existingKey)) {
                delete infraState.buckets[existingKey];
            }
        }
    }

    if (payload.hostTree && typeof payload.hostTree === 'object') {
        infraState.hostTree = payload.hostTree;
    }

    if (payload.buckets && typeof payload.buckets === 'object') {
        for (const [k, v] of Object.entries(payload.buckets)) {
            if (!k) continue;
            if (v === 'No existe') {
                delete infraState.buckets[k];
            } else if (isValidHumanSize(String(v))) {
                infraState.buckets[k] = String(v).trim();
            }
        }
    }

    if (Array.isArray(payload.changedBuckets)) {
        for (const b of payload.changedBuckets) {
            dirtyBuckets.add(b);
        }
    }

    if (Array.isArray(payload.hostBins) && payload.hostBins.length > 0) {
        const filteredBins = payload.hostBins.filter(item => item && isAllowedHostBinPath(item.ruta));
        if (filteredBins.length > 0) {
            infraState.hostBins = filteredBins;
        }
    }

    if (trigger.includes('docker')) dockerDirty = true;
    if (trigger === 'host:boot' || trigger.includes('ollama') || trigger.includes('env')) ollamaDirty = true;

    persistHostCacheAtomic();
    return flushInfraUpdates(trigger);
}

function connectDockerEventsStream() {
    if (!isStarted) return;

    const filters = JSON.stringify({
        type: ['container', 'image', 'volume', 'network'],
        event: ['create', 'start', 'stop', 'die', 'destroy', 'oom', 'health_status: healthy', 'health_status: unhealthy', 'pull', 'delete', 'prune']
    });

    const req = http.request({
        hostname: DOCKER_PROXY_HOST,
        port: DOCKER_PROXY_PORT,
        path: `/v1.41/events?filters=${encodeURIComponent(filters)}`,
        method: 'GET'
    }, (res) => {
        let partial = '';
        res.on('data', (chunk) => {
            partial += chunk.toString('utf8');
            const lines = partial.split('\n');
            partial = lines.pop();
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                try {
                    const ev = JSON.parse(trimmed);
                    dockerDirty = true;
                    dirtyBuckets.add('/var/lib/docker');
                    scheduleFlush(`docker:${ev.Type || 'container'}:${ev.Action || 'change'}`, 1500);
                } catch {
                    // Línea incompleta
                }
            }
        });

        res.on('end', () => {
            if (!isStarted) return;
            dockerReconnectTimer = setTimeout(connectDockerEventsStream, 5000);
        });
    });

    req.on('error', (err) => {
        if (!isStarted) return;
        const now = Date.now();
        if (now - lastDockerLogErrorAt > 60000) {
            lastDockerLogErrorAt = now;
            console.warn(`[INFRA:DOCKER_STREAM] Reintentando conexión a ${DOCKER_PROXY_HOST}:${DOCKER_PROXY_PORT} (${err.message})`);
        }
        dockerReconnectTimer = setTimeout(connectDockerEventsStream, 5000);
    });

    dockerStreamReq = req;
    req.end();
}

function safeWatchDir(dirPath, onEvent) {
    if (!dirPath || !fs.existsSync(dirPath)) return;
    try {
        const w = fs.watch(dirPath, { recursive: false, persistent: false }, (eventType, filename) => {
            if (isSelfWriting) return;
            const fname = filename ? String(filename) : '';
            if (fname.startsWith('.tmp') || fname.endsWith('.tmp') || fname === 'Boveda' || fname === 'lancedb_data' || fname === 'node_modules' || fname === '.git') {
                return;
            }
            onEvent(eventType, fname);
        });
        w.on('error', () => {});
        activeWatchers.push(w);
    } catch {
        // Ignorar si la ruta no existe o no soporta inotify
    }
}

function iniciarWatchersFS() {
    if (process.platform === 'win32') return;

    // 1. Binarios de usuario (en Docker solo el montaje :ro del host, nunca /usr/local/bin del contenedor)
    const isInDocker = fs.existsSync('/.dockerenv');
    const binDirs = [
        process.env.HOST_BIN_DIR,
        !isInDocker ? '/usr/local/bin' : null,
        !isInDocker ? path.join(process.env.HOME || '/home/ronald', '.local', 'bin') : null,
        !isInDocker ? path.join(process.env.HOME || '/home/ronald', '.cargo', 'bin') : null,
        !isInDocker ? path.join(process.env.HOME || '/home/ronald', 'go', 'bin') : null
    ].filter(Boolean);

    for (const d of binDirs) {
        safeWatchDir(d, () => {
            scheduleFlush('fs:bin_dir', 2000);
        });
    }

    // 2. APT / dpkg status (montado como directorio /host/dpkg para sobrevivir reemplazo atómico de inodo)
    const dpkgDir = process.env.HOST_DPKG_DIR || '/var/lib/dpkg';
    safeWatchDir(dpkgDir, (_ev, fname) => {
        if (!fname || fname === 'status') {
            scheduleFlush('fs:dpkg_status', 2500);
        }
    });

    // 3. Manifests de Ollama (directorios raíz + subcarpetas por modelo para capturar ollama rm / pull)
    const ollamaManifests = process.env.HOST_OLLAMA_MANIFESTS || '/home/ronald/.ollama/models/manifests';
    safeWatchDir(ollamaManifests, () => {
        ollamaDirty = true;
        ensureOllamaManifestWatchers(ollamaManifests);
        scheduleFlush('fs:ollama_manifests', 2500);
    });
    safeWatchDir(path.join(ollamaManifests, 'registry.ollama.ai', 'library'), () => {
        ollamaDirty = true;
        ensureOllamaManifestWatchers(ollamaManifests);
        scheduleFlush('fs:ollama_library', 2500);
    });
    ensureOllamaManifestWatchers(ollamaManifests);

    // 4. Watchers dinámicos sobre raíces de proyectos y sus subcarpetas reales actuales
    safeWatchDir(ROOTS['@webapps'], () => {
        scheduleFlush('fs:webapps_root', 2500);
    });
    const localSnap = buildLiveLocalFilesystemSnapshot();
    const initialDynamic = collectDynamicBucketsFromState(infraState, localSnap);
    ensureDynamicBucketWatchers(initialDynamic);
}

function runAndRecordVaultHealth(reason = 'vault', vaultPath = VAULT_PATH) {
    try {
        let report = runVaultHealthCheck({ vaultPath });
        const missingAudience = report?.summary?.missing_audience || 0;
        const brokenWikilinks = report?.summary?.broken_wikilinks || 0;
        const nowMs = Date.now();

        if ((missingAudience > 0 || brokenWikilinks > 0) && (nowMs - lastAutoHealAt >= AUTO_HEAL_COOLDOWN_MS)) {
            lastAutoHealAt = nowMs;
            isSelfWriting = true;
            let healed = null;
            try {
                healed = autoHealVault({ vaultPath });
            } finally {
                const resetTimer = setTimeout(() => { isSelfWriting = false; }, 400);
                if (typeof resetTimer.unref === 'function') resetTimer.unref();
            }

            if (healed && healed.healed_files > 0) {
                console.log(
                    `[VAULT:AUTOHEAL] files=${healed.healed_files} | ` +
                    `audience=${healed.audience_stamped} | ` +
                    `wikilinks=${healed.wikilinks_unwrapped} | trigger=${reason}`
                );
                report = runVaultHealthCheck({ vaultPath });
            }
        }

        setLastHealthReport(report);
        if (lastHealthIssuesTotal === null || report.issues_total !== lastHealthIssuesTotal) {
            lastHealthIssuesTotal = report.issues_total;
            console.log(
                `[VAULT:HEALTH] ok=${report.ok} | notes=${report.total_notes} | ` +
                `issues=${report.issues_total} | trigger=${reason}`
            );
        }
        return report;
    } catch (err) {
        console.warn(`[VAULT:HEALTH_ERROR] ${err.message}`);
        return null;
    }
}

function scheduleVaultHealthCheck(reason = 'fs:vault_md', delayMs = 1500, { vaultPath = VAULT_PATH } = {}) {
    if (vaultHealthTimer) clearTimeout(vaultHealthTimer);
    vaultHealthTimer = setTimeout(() => {
        vaultHealthTimer = null;
        runAndRecordVaultHealth(reason, vaultPath);
    }, delayMs);
    if (typeof vaultHealthTimer.unref === 'function') vaultHealthTimer.unref();
}

function iniciarWatchersBovedaSalud() {
    if (!VAULT_PATH || !fs.existsSync(VAULT_PATH)) return;
    const dirsToWatch = [];
    const walk = (dir) => {
        dirsToWatch.push(dir);
        let entries = [];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const it of entries) {
            if (!it.isDirectory()) continue;
            if (it.name.startsWith('.') || IGNORED_HEALTH_DIRS.has(it.name)) continue;
            walk(path.join(dir, it.name));
        }
    };
    walk(VAULT_PATH);

    for (const dir of dirsToWatch) {
        safeWatchDir(dir, (_ev, fname) => {
            if (!fname || fname.endsWith('.md')) {
                scheduleVaultHealthCheck('fs:vault_md', 1500);
            }
        });
    }
}

function iniciarInfraEventWatchers() {
    if (isStarted) return;
    isStarted = true;
    loadPersistedCache();
    iniciarWatchersFS();
    iniciarWatchersBovedaSalud();
    connectDockerEventsStream();

    // Reconciliación inicial silenciosa 3s después de arrancar (Docker + Ollama/modelos + statfs + cubetas vivas)
    dockerDirty = true;
    ollamaDirty = true;
    const localSnap = buildLiveLocalFilesystemSnapshot();
    for (const b of collectDynamicBucketsFromState(infraState, localSnap)) {
        if (hostPathToLocalPath(b)) dirtyBuckets.add(b);
    }
    scheduleFlush('startup', 3000);
    scheduleVaultHealthCheck('startup', 1500);
    console.log('[INFRA:WATCHER] Observador reactivo de infraestructura activo (0 LLM).');
}

function detenerInfraEventWatchers() {
    isStarted = false;
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (vaultHealthTimer) { clearTimeout(vaultHealthTimer); vaultHealthTimer = null; }
    if (dockerReconnectTimer) { clearTimeout(dockerReconnectTimer); dockerReconnectTimer = null; }
    if (dockerStreamReq) {
        try { dockerStreamReq.destroy(); } catch {}
        dockerStreamReq = null;
    }
    for (const w of activeWatchers) {
        try { w.close(); } catch {}
    }
    activeWatchers = [];
    watchedBucketDirs.clear();
}

/**
 * Devuelve un snapshot de solo lectura del estado de infraestructura en memoria (Docker/host).
 */
function getInfraSnapshot() {
    return {
        dockerContainers: Array.isArray(infraState.dockerContainers)
            ? infraState.dockerContainers.map(c => ({ ...c }))
            : [],
        buckets: { ...(infraState.buckets || {}) },
        activeHostBuckets: Array.isArray(infraState.activeHostBuckets)
            ? [...infraState.activeHostBuckets]
            : [],
        disk: infraState.disk ? { ...infraState.disk } : null,
        updatedAt: infraState.updatedAt || null,
        lastTrigger: infraState.lastTrigger || null
    };
}

module.exports = {
    formatHumanBytes,
    formatDockerPorts,
    resolveComposeEcosystem,
    readHostStatfs,
    collectDynamicBucketsFromState,
    resolveBucketMetadata,
    buildDynamicTreeSection,
    buildActiveModelsSummaryText,
    renderMapaDirectorios,
    renderHardwareServidores,
    normalizeForStructuralDiff,
    atomicWriteIfMeaningfulChange,
    procesarEventoHostFeeder,
    flushInfraUpdates,
    getInfraSnapshot,
    scheduleVaultHealthCheck,
    iniciarInfraEventWatchers,
    detenerInfraEventWatchers
};

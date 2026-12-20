/**
 * src/modules/reconciler/toolLifecycleService.js
 *
 * Motor Autónomo de Ciclo de Vida y Descubrimiento de Herramientas:
 * - Estados: ACTIVE, GHOST (archivado sin borrar sellos), reactivación automática (archivado -> produccion)
 * - Descubre binarios del host desde cache (`host_infra_cache.json`) y rutas POSIX autorizadas
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const {
    VAULT_PATH,
    LANCEDB_PATH,
    ROOT_DIR
} = require('../../core/env');
const {
    withFileLock
} = require('../../core/vaultFs');

const TOOLS_ROOT = path.join(VAULT_PATH, 'OPERACIONES', 'Herramientas');
const CEREBROIGNORE_PATHS = [
    path.join(ROOT_DIR, '.cerebroignore'),
    path.join(VAULT_PATH, '.cerebroignore'),
    path.join(TOOLS_ROOT, '.cerebroignore')
];

const ALIAS_BINARIOS = {
    'rg': 'ripgrep',
    'batcat': 'bat',
    'fdfind': 'fd',
    'restic': 'restic y rclone',
    'rclone': 'restic y rclone'
};

const BASE_SYSTEM_IGNORES = new Set([
    'bash', 'dash', 'sh', 'zsh', 'cron', 'grep', 'egrep', 'fgrep', 'gzip', 'gunzip',
    'hostname', 'login', 'mawk', 'awk', 'sed', 'nano', 'vim', 'vi', 'tar', 'unzip', 'zip',
    'dkms', 'efibootmgr', 'fbset', 'openbox', 'unclutter', 'xclip', 'xdotool', 'xinit', 'xrdp',
    'cmake', 'glslc', 'flatpak', 'python3', 'python', 'pip', 'pip3', 'node', 'nodejs', 'npm',
    'npx', 'yarn', 'yarnpkg', 'corepack', 'docker-entrypoint.sh', 'typer', 'httpx', 'dbgpu'
]);

const ALLOWED_HOST_BIN_PREFIXES = [
    '/usr/local/bin/',
    '/usr/bin/',
    '/bin/',
    '/home/ronald/.local/bin/',
    '/home/ronald/.cargo/bin/',
    '/home/ronald/go/bin/'
];

/**
 * Valida que la ruta de un binario pertenezca estrictamente a directorios binarios autorizados,
 * sin traversal (`..`) ni metacaracteres de shell.
 */
function isAllowedHostBinPath(rawPath) {
    if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0')) return false;
    const trimmed = rawPath.trim();
    if (!/^\/[a-zA-Z0-9._/@+-]+$/.test(trimmed)) return false;
    const norm = path.posix.normalize(trimmed);
    if (norm.includes('..')) return false;

    const prefixes = [...ALLOWED_HOST_BIN_PREFIXES];
    if (process.env.HOST_BIN_DIR) {
        const extra = process.env.HOST_BIN_DIR.trim().replace(/\\/g, '/').replace(/\/+$/, '') + '/';
        if (extra.startsWith('/') && !extra.includes('..')) prefixes.push(extra);
    }
    const base = path.posix.basename(norm);
    return Boolean(base) && prefixes.some(pref => norm.startsWith(pref));
}

let activeAuditPromise = null;

function cargarCerebroIgnore() {
    const ignorados = new Set(BASE_SYSTEM_IGNORES);
    for (const p of CEREBROIGNORE_PATHS) {
        if (fs.existsSync(p)) {
            try {
                const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
                for (const ln of lines) {
                    const trimmed = ln.trim();
                    if (trimmed && !trimmed.startsWith('#')) {
                        ignorados.add(trimmed.toLowerCase());
                    }
                }
            } catch {}
        }
    }
    return ignorados;
}

function listarHerramientasBoveda() {
    const notas = [];
    if (!fs.existsSync(TOOLS_ROOT)) return notas;

    for (const sub of fs.readdirSync(TOOLS_ROOT, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue;
        const subPath = path.join(TOOLS_ROOT, sub.name);
        for (const file of fs.readdirSync(subPath)) {
            if (!file.endsWith('.md')) continue;
            const fullPath = path.join(subPath, file);
            try {
                const raw = fs.readFileSync(fullPath, 'utf8');
                const nombre = file.replace(/\.md$/i, '');

                const idMatch = raw.match(/^id:\s*(\S+)/m);
                const estadoMatch = raw.match(/^estado:\s*(\S+)/m);
                const ignorarMatch = raw.match(/^ignorar:\s*(true|yes|1)/im);
                const binMatch = raw.match(/binario:\s*([^\s|]+)/i) || raw.match(/ruta:\s*["']?([^"'\r\n]+)["']?/i);

                notas.push({
                    nombre,
                    archivo: file,
                    categoria: sub.name,
                    fullPath,
                    raw,
                    id: idMatch ? idMatch[1] : `herramienta.${nombre.toLowerCase().replace(/[^a-z0-9]/g, '_')}`,
                    estado: estadoMatch ? estadoMatch[1] : 'produccion',
                    ignorado: Boolean(ignorarMatch),
                    binarioRegistrado: binMatch ? binMatch[1].trim() : null
                });
            } catch {}
        }
    }
    return notas;
}

function leerCacheBinariosHost() {
    try {
        const cachePath = path.join(LANCEDB_PATH, 'host_infra_cache.json');
        if (!fs.existsSync(cachePath)) return null;
        const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        return parsed && Array.isArray(parsed.hostBins) ? parsed : null;
    } catch {
        return null;
    }
}

/**
 * Descubre dinámicamente los binarios de usuario instalados en el host.
 */
function descubrirBinariosHost({ hostBinsOverride = null } = {}) {
    const binariosEncontrados = new Map();
    const ignorados = cargarCerebroIgnore();
    const isInDocker = process.platform !== 'win32' && fs.existsSync('/.dockerenv');
    let hostVerified = process.platform !== 'win32' && !isInDocker;

    const hostCache = Array.isArray(hostBinsOverride)
        ? { hostBins: hostBinsOverride }
        : leerCacheBinariosHost();
    if (hostCache && Array.isArray(hostCache.hostBins) && hostCache.hostBins.length > 0) {
        hostVerified = true;
        for (const item of hostCache.hostBins) {
            const bname = path.basename(String(item?.nombre || item?.ruta || '')).trim();
            const ruta = String(item?.ruta || '').trim();
            if (!bname || !isAllowedHostBinPath(ruta)) continue;
            const binLeaf = path.posix.basename(ruta).toLowerCase();
            if (!ignorados.has(bname.toLowerCase()) && !ignorados.has(binLeaf)) {
                binariosEncontrados.set(bname.toLowerCase(), {
                    nombre: bname,
                    ruta: path.posix.normalize(ruta),
                    origen: item.origen || 'host-feeder'
                });
            }
        }
    }

    if (process.platform !== 'win32') {
        const dirCandidates = [
            process.env.HOST_BIN_DIR ? { fsDir: process.env.HOST_BIN_DIR, hostPrefix: '/usr/local/bin', verified: true } : null,
            !isInDocker ? { fsDir: '/usr/local/bin', hostPrefix: '/usr/local/bin', verified: true } : null,
            !isInDocker ? { fsDir: path.join(process.env.HOME || '/home/ronald', '.local', 'bin'), hostPrefix: '/home/ronald/.local/bin', verified: true } : null,
            !isInDocker ? { fsDir: path.join(process.env.HOME || '/home/ronald', '.cargo', 'bin'), hostPrefix: '/home/ronald/.cargo/bin', verified: true } : null,
            !isInDocker ? { fsDir: path.join(process.env.HOME || '/home/ronald', 'go', 'bin'), hostPrefix: '/home/ronald/go/bin', verified: true } : null
        ].filter(Boolean);

        for (const entry of dirCandidates) {
            if (fs.existsSync(entry.fsDir)) {
                if (entry.verified) hostVerified = true;
                try {
                    for (const f of fs.readdirSync(entry.fsDir)) {
                        const full = path.join(entry.fsDir, f);
                        try {
                            const st = fs.statSync(full);
                            if (st.isFile() && (st.mode & 0o111)) {
                                const bname = path.basename(f);
                                const logicalPath = entry.hostPrefix ? path.posix.join(entry.hostPrefix, bname) : full;
                                if (!ignorados.has(bname.toLowerCase()) && !binariosEncontrados.has(bname.toLowerCase())) {
                                    binariosEncontrados.set(bname.toLowerCase(), {
                                        nombre: bname,
                                        ruta: logicalPath,
                                        origen: entry.hostPrefix || entry.fsDir
                                    });
                                }
                            }
                        } catch {}
                    }
                } catch {}
            }
        }

        if (!isInDocker) {
            try {
                const npmRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, windowsHide: true }).trim();
                if (npmRoot && fs.existsSync(npmRoot)) {
                    const npmBinDir = path.resolve(npmRoot, '..', 'bin');
                    if (fs.existsSync(npmBinDir)) {
                        for (const f of fs.readdirSync(npmBinDir)) {
                            const full = path.join(npmBinDir, f);
                            const bname = path.basename(f);
                            if (!ignorados.has(bname.toLowerCase()) && !binariosEncontrados.has(bname.toLowerCase())) {
                                binariosEncontrados.set(bname.toLowerCase(), {
                                    nombre: bname,
                                    ruta: full,
                                    origen: 'npm-global'
                                });
                            }
                        }
                    }
                }
            } catch {}

            try {
                const aptOut = execFileSync('apt-mark', ['showmanual'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000, windowsHide: true });
                const excludePrefixes = ['lib', 'python3-', 'ubuntu-', 'linux-', 'fonts-', 'gir1.2-'];
                for (const pkg of aptOut.split(/\r?\n/)) {
                    const p = pkg.trim();
                    if (!p || !/^[a-z0-9][a-z0-9+.-]{0,127}$/i.test(p)) continue;
                    if (excludePrefixes.some(pref => p.startsWith(pref)) || p.endsWith('-data')) continue;
                    if (ignorados.has(p.toLowerCase())) continue;
                    try {
                        const which = execFileSync('which', [p], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500, windowsHide: true }).trim();
                        if (which && isAllowedHostBinPath(which) && !binariosEncontrados.has(p.toLowerCase())) {
                            binariosEncontrados.set(p.toLowerCase(), {
                                nombre: p,
                                ruta: which,
                                origen: 'apt-manual'
                            });
                        }
                    } catch {}
                }
            } catch {}
        }
    }

    Object.defineProperty(binariosEncontrados, '_hostVerified', { value: hostVerified, enumerable: false });
    return binariosEncontrados;
}

/**
 * Reconcilia y audita el ciclo de vida completo de las herramientas del servidor.
 */
async function auditarCicloVidaHerramientas() {
    if (activeAuditPromise) {
        return activeAuditPromise;
    }
    activeAuditPromise = ejecutarAuditoriaHerramientasInterna();
    try {
        return await activeAuditPromise;
    } finally {
        activeAuditPromise = null;
    }
}

async function ejecutarAuditoriaHerramientasInterna() {
    const notasBoveda = listarHerramientasBoveda();
    const binariosHost = descubrirBinariosHost();
    const ignorados = cargarCerebroIgnore();

    const notasMap = new Map();
    for (const n of notasBoveda) {
        notasMap.set(n.nombre.toLowerCase(), n);
        if (n.binarioRegistrado) {
            notasMap.set(path.basename(n.binarioRegistrado).toLowerCase(), n);
        }
    }

    for (const [alias, real] of Object.entries(ALIAS_BINARIOS)) {
        if (notasMap.has(real.toLowerCase()) && !notasMap.has(alias.toLowerCase())) {
            notasMap.set(alias.toLowerCase(), notasMap.get(real.toLowerCase()));
        }
    }

    const resultado = {
        timestamp: new Date().toISOString().slice(0, 10),
        activas: [],
        fantasmasMarcados: [],
        ignoradas: Array.from(ignorados)
    };

    for (const [key, bin] of binariosHost.entries()) {
        const canonical = ALIAS_BINARIOS[key] || key;
        if (ignorados.has(key) || ignorados.has(canonical.toLowerCase())) continue;

        const existingNote = notasMap.get(key) || notasMap.get(canonical.toLowerCase());
        if (existingNote) {
            if (existingNote.estado === 'archivado' && binariosHost._hostVerified) {
                try {
                    await withFileLock(existingNote.fullPath, async () => {
                        const rawActual = fs.existsSync(existingNote.fullPath) ? fs.readFileSync(existingNote.fullPath, 'utf8') : existingNote.raw;
                        const restored = rawActual.replace(/^estado:\s*archivado\b/m, 'estado: produccion');
                        if (restored !== rawActual) {
                            fs.writeFileSync(existingNote.fullPath, restored, 'utf8');
                            console.log(`[TOOL_LIFECYCLE] ♻️ Herramienta reactivada (archivado -> produccion): ${existingNote.nombre}`);
                        }
                    });
                } catch {}
            }
            resultado.activas.push(bin.nombre);
        }
    }

    const canVerifyGhost = Boolean(binariosHost._hostVerified);
    for (const nota of notasBoveda) {
        const key = nota.nombre.toLowerCase();
        const canonical = (ALIAS_BINARIOS[key] || key).toLowerCase();
        const binBase = nota.binarioRegistrado ? path.basename(nota.binarioRegistrado).toLowerCase() : '';
        if (ignorados.has(key)) continue;

        const presentInHost = binariosHost.has(key) || binariosHost.has(canonical) || (binBase && binariosHost.has(binBase));
        if (canVerifyGhost && binariosHost.size > 0 && !presentInHost) {
            const existsLocally = nota.binarioRegistrado && fs.existsSync(nota.binarioRegistrado);
            const existsInMount = nota.binarioRegistrado && process.env.HOST_BIN_DIR && nota.binarioRegistrado.startsWith('/usr/local/bin/')
                && fs.existsSync(path.join(process.env.HOST_BIN_DIR, path.basename(nota.binarioRegistrado)));
            if (nota.binarioRegistrado && process.platform !== 'win32' && !existsLocally && !existsInMount) {
                if (nota.estado !== 'archivado') {
                    await withFileLock(nota.fullPath, async () => {
                        const rawActual = fs.existsSync(nota.fullPath) ? fs.readFileSync(nota.fullPath, 'utf8') : nota.raw;
                        let nuevoContenido = rawActual.replace(/^estado:\s*\S+/m, 'estado: archivado');
                        if (nuevoContenido.includes('<!-- auto:begin -->')) {
                            nuevoContenido = nuevoContenido.replace(
                                /<!-- auto:begin -->([\s\S]*?)<!-- auto:end -->/,
                                (_, inner) => {
                                    const existingSeal = inner.match(/curaduria:\s*v2:[a-f0-9]{8}/i);
                                    const sealSuffix = existingSeal && !/^curaduria:/m.test(inner) ? ` | ${existingSeal[0]}` : '';
                                    const statusLine = `verificado: ${resultado.timestamp} | binario: ${nota.binarioRegistrado} (no encontrado) | estado: archivado${sealSuffix}`;
                                    if (/^verificado:.*$/m.test(inner)) {
                                        return `<!-- auto:begin -->${inner.replace(/^verificado:.*$/m, statusLine)}<!-- auto:end -->`;
                                    }
                                    return `<!-- auto:begin -->\n## Estado verificado\n${statusLine}\n${inner.trim()}\n<!-- auto:end -->`;
                                }
                            );
                        }
                        fs.writeFileSync(nota.fullPath, nuevoContenido, 'utf8');
                    });
                    resultado.fantasmasMarcados.push(nota.nombre);
                    console.log(`[TOOL_LIFECYCLE] 📦 Herramienta desinstalada marcada como archivada: ${nota.nombre}`);
                }
            }
        }
    }

    return resultado;
}

module.exports = {
    auditarCicloVidaHerramientas,
    descubrirBinariosHost,
    listarHerramientasBoveda,
    cargarCerebroIgnore,
    isAllowedHostBinPath
};

/**
 * src/modules/reconciler/toolLifecycleService.js
 *
 * Motor Autónomo de Ciclo de Vida, Contrato Anatómico y Descubrimiento Ontológico de Herramientas:
 * - Estados: ACTIVE, ORPHAN (reconstrucción con Ollama en streaming), GHOST (archivado sin borrar sellos), SILENT
 * - Unifica el evaluador estructural v2 y curaduría (antes duplicados en documentarHerramientasLocal.js)
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const {
    VAULT_PATH,
    LANCEDB_PATH,
    OLLAMA_URL,
    OLLAMA_DOC_MODEL,
    ROOT_DIR
} = require('../../core/env');
const {
    calcularHashCuerpo,
    separarPartesNota,
    estamparSelloEnAutoBlock,
    withFileLock
} = require('../../core/vaultFs');

const TOOLS_ROOT = path.join(VAULT_PATH, 'OPERACIONES', 'Herramientas');
const DEFAULT_MODEL = OLLAMA_DOC_MODEL || 'gemma4:12b-it-qat';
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

/**
 * Normaliza y acota la categoría de herramienta generada por Ollama evitando traversal fuera de TOOLS_ROOT.
 */
function sanitizeToolCategory(rawCat) {
    const fallback = 'Consola y Control Manual';
    if (!rawCat || typeof rawCat !== 'string') return fallback;
    const cat = rawCat.trim();
    if (!cat || cat.includes('/') || cat.includes('\\') || cat.includes('..') || cat.includes('|') || cat.startsWith('.')) {
        return fallback;
    }
    if (cat.includes('Script') || cat.includes('Utilidades')) return 'Utilidades para Scripts';
    if (cat.includes('Motor') || cat.includes('Servicio')) return 'Motores y Servicios';
    if (cat.includes('Lenguaje') || cat.includes('Libreria')) return 'Lenguajes y Librerias';
    if (/^[a-zA-Z0-9 áéíóúÁÉÍÓÚñÑ_-]{1,64}$/.test(cat)) {
        return cat;
    }
    return fallback;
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

/**
 * Evalúa si el cuerpo de una nota de herramienta cumple el contrato anatómico v2 y sello vigente.
 */
function evaluarCalidadEstructural(raw) {
    const { body, autoBlock } = separarPartesNota(raw);
    const bodyHash = calcularHashCuerpo(body);

    const sealMatch = autoBlock.match(/curaduria:\s*v2:([a-f0-9]{8})/);
    const tieneSelloVigente = Boolean(sealMatch && sealMatch[1] === bodyHash);

    const headings = [...body.matchAll(/^##\s+(.+)$/gm)].map(m => m[1].trim());
    const tablas = [...body.matchAll(/^\|.+\|\r?\n\|[-:\s|]+\|/gm)];
    const bloquesCodigo = [...body.matchAll(/```[\w-]*\r?\n([\s\S]*?)```/g)].map(m => m[1].trim());
    const wikilinks = [...body.matchAll(/\[\[([^\]]+)\]\]/g)];

    const lineasCodigoTotales = bloquesCodigo.reduce((acc, blk) => acc + blk.split(/\r?\n/).filter(l => l.trim()).length, 0);
    const filasTablas = (body.match(/^\|(?![-:\s|]+\|).+\|$/gm) || []).length - tablas.length;

    const motivosFaltantes = [];
    if (headings.length < 4) {
        motivosFaltantes.push(`Faltan secciones H2 (${headings.length}/4 mín)`);
    }
    if (filasTablas < 3 && lineasCodigoTotales < 4) {
        motivosFaltantes.push(`Sin tabla técnica (${filasTablas} filas) ni bloque de código (${lineasCodigoTotales}L)`);
    }
    if (wikilinks.length < 3) {
        motivosFaltantes.push(`Pocos Wikilinks (${wikilinks.length}/3 mín)`);
    }

    const pasaAnatomia = motivosFaltantes.length === 0;

    return {
        valida: tieneSelloVigente || pasaAnatomia,
        tieneSelloVigente,
        pasaAnatomia,
        bodyHash,
        motivosFaltantes,
        metricas: {
            seccionesH2: headings.length,
            tablas: tablas.length,
            bloquesCodigo: bloquesCodigo.length,
            lineasCodigo: lineasCodigoTotales,
            wikilinks: wikilinks.length
        }
    };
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
    } else {
        const remoteCachePath = path.join(LANCEDB_PATH, 'host_infra_cache.json');
        if (fs.existsSync(remoteCachePath)) {
            try {
                const parsed = JSON.parse(fs.readFileSync(remoteCachePath, 'utf8'));
                if (Array.isArray(parsed.hostBins)) {
                    for (const item of parsed.hostBins) {
                        const bname = path.basename(String(item?.nombre || item?.ruta || '')).trim();
                        const ruta = String(item?.ruta || '').trim();
                        if (!bname || !isAllowedHostBinPath(ruta)) continue;
                        const binLeaf = path.posix.basename(ruta).toLowerCase();
                        if (!ignorados.has(bname.toLowerCase()) && !ignorados.has(binLeaf)) {
                            binariosEncontrados.set(bname.toLowerCase(), {
                                nombre: bname,
                                ruta: path.posix.normalize(ruta),
                                origen: item.origen || 'host-cache'
                            });
                        }
                    }
                }
            } catch {}
        }
    }

    Object.defineProperty(binariosEncontrados, '_hostVerified', { value: hostVerified, enumerable: false });
    return binariosEncontrados;
}

/**
 * Invoca a Ollama en modo streaming (`stream: true`) leyendo el cuerpo por chunks para evitar bloqueos/timeouts.
 */
async function llamarOllamaStreaming(model, prompt, systemPrompt = null, optionsOverride = {}) {
    const baseUrl = OLLAMA_URL.replace(/\/api\/(generate|embeddings|chat)\/?$/, '');
    const payload = {
        model,
        prompt,
        stream: true,
        options: {
            temperature: 0.2,
            num_ctx: 8192,
            num_predict: 3000,
            ...optionsOverride
        }
    };
    if (systemPrompt) payload.system = systemPrompt;

    const res = await fetch(`${baseUrl}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });

    if (!res.ok) {
        throw new Error(`HTTP ${res.status} desde Ollama`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let fullResponse = '';

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
            if (!line.trim()) continue;
            try {
                const chunk = JSON.parse(line);
                if (chunk.response) fullResponse += chunk.response;
            } catch {}
        }
    }

    return fullResponse.trim();
}

/**
 * Consulta a Ollama en streaming para reconstruir una ficha ontológica v2.
 */
async function inferirFichaOntologicaLocal(toolName, binPath, infoHelp = '') {
    const prompt = `Analiza la siguiente herramienta de servidor: "${toolName}" (Ruta: "${binPath}").
Salida de --help / version:
${infoHelp.slice(0, 1500)}

Genera una respuesta en dos partes:
PARTE 1: Bloque JSON exacto encerrado en \`\`\`json con la Huella Ontológica:
{
  "tool_name": "${toolName}",
  "primary_intent": "propósito nuclear en 3-5 palabras",
  "categoria_sugerida": "Consola y Control Manual | Utilidades para Scripts | Motores y Servicios | Lenguajes y Librerias | [NombreNuevoArquetipoSiEsGenuinamenteUnico]",
  "inputs": ["entradas principales"],
  "outputs": ["salidas producidas"],
  "interaction_model": "terminal_dashboard | cli_stream | background_service",
  "tags": ["infraestructura", "cli", "linux"]
}

PARTE 2: La nota Markdown completa con:
- Frontmatter YAML (id, tipo: herramienta, resumen, estado: produccion, tags, anclas: [], relacionados)
- ## Definicion y Rol en la Torre
- ## ¿Cuándo usar ${toolName} vs alternativas?
- ## Operación y Atajos en Terminal (bloque bash y tabla Markdown de parámetros/atajos)
- ## Modos de Uso para Agentes e IA
- ## Relaciones (con [[Wikilinks]] reales)
No incluyas el bloque <!-- auto:begin -->, el sistema lo estampa deterministamente.`;

    try {
        const out = await llamarOllamaStreaming(DEFAULT_MODEL, prompt);
        return out || null;
    } catch {
        return null;
    }
}

function generarFichaFallback(toolName, binPath) {
    const slug = toolName.toLowerCase().replace(/[^a-z0-9]/g, '_');
    return `---
id: herramienta.${slug}
tipo: herramienta
resumen: "Herramienta detectada en el servidor: ${toolName}. Interfaz y comandos operativos en la Torre."
estado: produccion
tags:
  - infraestructura
  - cli
  - linux
anclas: []
relacionados:
  - sistema.hardware_y_servidores
  - sistema.mapa_directorios_y_espacio_servidor
  - herramienta.btop
  - herramienta.tmux
---

# ${toolName}

## Definicion y Rol en la Torre
\`${toolName}\` es una herramienta operativa detectada automáticamente en [[Hardware y Servidores|La Torre]] en la ruta \`${binPath}\`.

## ¿Cuándo usar \`${toolName}\` vs alternativas?
- **\`${toolName}\`:** Para tareas específicas en el host relacionadas con su ejecución en terminal.
- **Alternativas:** Contrastar con las utilidades de [[Consola y Control Manual]] según el caso de uso.

## Operacion y Atajos en Terminal
\`\`\`bash
${toolName} --help
\`\`\`

| Comando / Atajo | Acción Operativa |
|---|---|
| \`${toolName}\` | Ejecutar la herramienta en modo interactivo o con flags por defecto. |
| \`${toolName} --version\` | Comprobar la versión instalada en el sistema. |
| \`${toolName} --help\` | Consultar el manual de ayuda contextual. |

## Modos de Uso para Agentes e IA
Arturo puede verificar la presencia de \`${toolName}\` en el host para tareas de automatización o diagnóstico asistido.

## Relaciones
- [[Hardware y Servidores]], [[Mapa_Directorios_y_Espacio_Servidor]], [[btop]], [[tmux]].
`;
}

/**
 * Reconcilia y audita el ciclo de vida completo de las herramientas del servidor.
 */
async function auditarCicloVidaHerramientas({ reconstruirHuerfanos = true } = {}) {
    if (activeAuditPromise) {
        return activeAuditPromise;
    }
    activeAuditPromise = ejecutarAuditoriaHerramientasInterna({ reconstruirHuerfanos });
    try {
        return await activeAuditPromise;
    } finally {
        activeAuditPromise = null;
    }
}

async function ejecutarAuditoriaHerramientasInterna({ reconstruirHuerfanos = true } = {}) {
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
        huerfanosReconstruidos: [],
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
        } else if (reconstruirHuerfanos) {
            let infoHelp = '';
            let execBinPath = bin.ruta;
            if (process.env.HOST_BIN_DIR && bin.ruta.startsWith('/usr/local/bin/')) {
                const mapped = path.join(process.env.HOST_BIN_DIR, path.basename(bin.ruta));
                if (fs.existsSync(mapped)) execBinPath = mapped;
            }
            const binLeafName = path.basename(String(bin.ruta || '')).toLowerCase();
            if (
                process.platform !== 'win32'
                && isAllowedHostBinPath(bin.ruta)
                && !ignorados.has(binLeafName)
                && fs.existsSync(execBinPath)
            ) {
                try {
                    const outHelp = execFileSync(execBinPath, ['--help'], {
                        encoding: 'utf8',
                        timeout: 2500,
                        maxBuffer: 256 * 1024,
                        stdio: ['ignore', 'pipe', 'pipe'],
                        windowsHide: true
                    });
                    infoHelp = String(outHelp || '').split('\n').slice(0, 35).join('\n');
                } catch (helpErr) {
                    if (helpErr && (helpErr.stdout || helpErr.stderr)) {
                        const combined = `${helpErr.stdout || ''}\n${helpErr.stderr || ''}`.trim();
                        infoHelp = combined.split('\n').slice(0, 35).join('\n');
                    }
                }
            }

            console.log(`[TOOL_LIFECYCLE] ⚠️ Detectada herramienta huérfana en el host: ${bin.nombre} (${bin.ruta}). Reconstruyendo ficha...`);

            let contenidoNota = await inferirFichaOntologicaLocal(bin.nombre, bin.ruta, infoHelp);
            let categoriaFinal = 'Consola y Control Manual';

            if (contenidoNota) {
                const jsonMatch = contenidoNota.match(/```json\s*([\s\S]*?)\s*```/);
                if (jsonMatch) {
                    try {
                        const parsed = JSON.parse(jsonMatch[1]);
                        if (parsed.categoria_sugerida) {
                            categoriaFinal = sanitizeToolCategory(parsed.categoria_sugerida);
                        }
                    } catch {}
                }
                contenidoNota = contenidoNota.replace(/^[\s\S]*?PARTE 2:[^\n]*\n?/i, '')
                    .replace(/```json[\s\S]*?```/g, '')
                    .trim();
            }

            if (!contenidoNota || !contenidoNota.includes('## Definicion')) {
                contenidoNota = generarFichaFallback(bin.nombre, bin.ruta);
            }

            contenidoNota = contenidoNota
                .replace(/^---\s*\r?\n\s*```(?:markdown|md|yaml)?\s*\r?\n/i, '')
                .replace(/^```(?:markdown|md|yaml)?\s*\r?\n/i, '')
                .replace(/\r?\n```\s*$/i, '')
                .replace(/^---\s*\r?\n---\s*\r?\n/m, '---\n')
                .replace(/^---\r?\n\s*```(?:yaml)?\r?\n([\s\S]*?)\r?\n```\s*\r?\n/m, '---\n$1\n---\n');
            if (!contenidoNota.startsWith('---')) {
                contenidoNota = contenidoNota.replace(/^```(?:yaml)?\r?\n([\s\S]*?)\r?\n```\s*\r?\n?/m, '---\n$1\n---\n\n');
            }

            const resto = contenidoNota.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
            const bodyHash = calcularHashCuerpo(resto);
            const autoBlock = `\n\n<!-- auto:begin -->\n## Estado verificado\nverificado: ${resultado.timestamp} | binario: ${bin.ruta} | estado: produccion | curaduria: v2:${bodyHash}\n<!-- auto:end -->\n`;
            contenidoNota = contenidoNota.trimEnd() + autoBlock;

            const resolvedToolsRoot = path.resolve(TOOLS_ROOT);
            const safeCategory = sanitizeToolCategory(categoriaFinal);
            const targetDir = path.resolve(resolvedToolsRoot, safeCategory);
            if (!targetDir.startsWith(resolvedToolsRoot + path.sep)) {
                throw new Error(`Contención violada: categoría "${categoriaFinal}" escapa TOOLS_ROOT.`);
            }
            if (!fs.existsSync(targetDir)) {
                fs.mkdirSync(targetDir, { recursive: true });
                console.log(`[TOOL_LIFECYCLE] 🌟 Nuevo Arquetipo Emergente creado: OPERACIONES/Herramientas/${safeCategory}`);
            }

            const rawLeaf = path.basename(bin.nombre).replace(/\.md$/i, '').trim();
            const safeName = rawLeaf.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+/, '') || 'herramienta';
            const targetFile = path.resolve(targetDir, `${safeName}.md`);
            if (!targetFile.startsWith(targetDir + path.sep)) {
                throw new Error(`Contención violada: archivo "${safeName}.md" escapa targetDir.`);
            }
            await withFileLock(targetFile, async () => {
                fs.writeFileSync(targetFile, contenidoNota, 'utf8');
            });

            resultado.huerfanosReconstruidos.push({
                nombre: bin.nombre,
                ruta: bin.ruta,
                categoria: categoriaFinal,
                archivo: targetFile
            });
            console.log(`[TOOL_LIFECYCLE] ✅ Ficha reconstruida con éxito: ${targetFile} (curaduria: v2:${bodyHash})`);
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
    evaluarCalidadEstructural,
    estamparSelloEnAutoBlock,
    isAllowedHostBinPath,
    sanitizeToolCategory
};

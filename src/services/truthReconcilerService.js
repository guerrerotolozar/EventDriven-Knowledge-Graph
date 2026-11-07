/**
 * src/services/truthReconcilerService.js
 *
 * Motor Adaptable de Reconciliación Código -> Bóveda (Arquitectura v2):
 * - Cero hardcoding de rutas de notas ni movimientos forzados de carpetas: respeta al 100%
 *   dónde el usuario decida organizar sus carpetas y notas en la Bóveda.
 * - Resuelve todos los alias de raíces (`@api`, `@cerebro`, `@servidor`, `@bot`, `@whisper`, `@webapps`, `@uni`)
 *   de forma compatible con Windows (`Z:/`, `//100.103.230.95/WebApps`) y Linux (`/home/ronald/...`).
 * - Inspecciona en vivo Ollama (`/api/tags`), archivos `.env` y `docker-compose.yml` para conocer
 *   los modelos activos, dimensiones vectoriales y contenedores declarados.
 * - Verifica las `anclas:` declaradas en el frontmatter de cada nota `.md` (sin importar en qué carpeta esté)
 *   y actualiza únicamente su bloque `<!-- auto:begin --> ... <!-- auto:end -->` (preservando cualquier
 *   subsección existente como `## Cambios recientes` o `### 💡 Oportunidades y Conceptos Aplicables (Vigilante)`).
 * - Regenera dinámicamente `000 - Índice Maestro.md` leyendo las carpetas y notas reales que existan
 *   en ese momento en la bóveda (sin recrear notas eliminadas ni forzar taxonomías rígidas).
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { VAULT_PATH, ROOT_DIR, OLLAMA_URL, OLLAMA_MODEL_EMBED } = require('../config/env');
const { leerVaultRecursivo } = require('./vaultBootstrap');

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
    '@webapps': resolveDefaultRoot(process.env.ROOT_ALIAS_WEBAPPS, '//100.103.230.95/WebApps', '/home/ronald/WebApps', '../WebApps'),
    '@uni': resolveDefaultRoot(process.env.ROOT_ALIAS_UNI, 'C:/Servidor/Proyectos Uni', '/home/ronald/Projects', '../Projects')
};

function resolveAliasPath(anchorVal) {
    if (!anchorVal) return null;
    for (const [alias, realBase] of Object.entries(ROOTS)) {
        if (anchorVal === alias || anchorVal.startsWith(alias + '/')) {
            const sub = anchorVal.slice(alias.length).replace(/^\/+/, '');
            return sub ? path.join(realBase, sub) : realBase;
        }
    }
    return path.isAbsolute(anchorVal) ? anchorVal : path.resolve(ROOT_DIR, anchorVal);
}

function parseDotEnv(filePath) {
    const out = {};
    if (!filePath || !fs.existsSync(filePath)) return out;
    try {
        const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
        for (const ln of lines) {
            const trimmed = ln.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const eq = trimmed.indexOf('=');
            if (eq > 0) {
                const k = trimmed.slice(0, eq).trim();
                const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
                out[k] = v;
            }
        }
    } catch {
        // Ignorar errores de lectura
    }
    return out;
}

function parseDockerComposeContainerNames(dcPath) {
    const names = [];
    if (!dcPath || !fs.existsSync(dcPath)) return names;
    try {
        const txt = fs.readFileSync(dcPath, 'utf8');
        for (const m of txt.matchAll(/^\s+container_name:\s*["']?([^"'\r\n#]+)["']?/gm)) {
            names.push(m[1].trim());
        }
        // También incluir nombres de servicios bajo services:
        const lines = txt.split(/\r?\n/);
        let inServices = false;
        for (const ln of lines) {
            if (/^services:\s*$/.test(ln)) {
                inServices = true;
                continue;
            }
            if (/^[a-zA-Z0-9_-]+:\s*$/.test(ln)) {
                inServices = false;
                continue;
            }
            if (inServices) {
                const srv = ln.match(/^  ([a-zA-Z0-9_-]+):\s*$/);
                if (srv) names.push(srv[1].trim());
            }
        }
    } catch {
        // Ignorar errores de lectura
    }
    return names;
}

function discoverDeclaredContainers() {
    const known = new Set();
    const servidorCompose = path.join(ROOTS['@servidor'], 'docker-compose.yml');
    for (const c of parseDockerComposeContainerNames(servidorCompose)) known.add(c);

    const webappsRoot = ROOTS['@webapps'];
    if (webappsRoot && fs.existsSync(webappsRoot)) {
        try {
            for (const entry of fs.readdirSync(webappsRoot, { withFileTypes: true })) {
                if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
                const dc = path.join(webappsRoot, entry.name, 'docker-compose.yml');
                for (const c of parseDockerComposeContainerNames(dc)) known.add(c);
            }
        } catch {
            // Ignorar si la unidad de red no está disponible
        }
    }
    return known;
}

async function fetchOllamaModels() {
    const baseUrl = OLLAMA_URL.replace(/\/api\/(generate|embeddings|chat)\/?$/, '');
    try {
        const res = await fetch(`${baseUrl}/api/tags`);
        if (!res.ok) return { online: false, models: [] };
        const data = await res.json();
        return { online: true, models: data.models || [] };
    } catch {
        return { online: false, models: [] };
    }
}

async function descubrirVerdadServidor() {
    const apiEnv = parseDotEnv(path.join(ROOTS['@api'], '.env'));
    const cerebroEnv = parseDotEnv(path.join(ROOTS['@cerebro'], '.env'));
    const ollamaInfo = await fetchOllamaModels();
    const activeEmbed = cerebroEnv.OLLAMA_MODEL_EMBED || OLLAMA_MODEL_EMBED || 'qwen3-embedding:8b';
    const embedDim = activeEmbed.includes('8b') ? 4096 : 1024;
    const declaredContainers = discoverDeclaredContainers();

    return {
        timestamp: new Date().toISOString().split('T')[0],
        ollamaOnline: ollamaInfo.online,
        ollamaModels: ollamaInfo.models,
        declaredContainers: Array.from(declaredContainers),
        rolesActivos: {
            llmPrincipal: apiEnv.OLLAMA_MODEL || 'gemma4:12b-it-qat',
            vision: apiEnv.OLLAMA_MODEL_VISION || 'robit/ornith-vision:9b',
            embedding: activeEmbed,
            embeddingDim: embedDim,
            semanticBridge: apiEnv.SEMANTIC_BRIDGE_GENERATE_MODEL || 'ornith-1.5:9b'
        }
    };
}

function verificarAnclasNota(contenido, truth) {
    const fmMatch = String(contenido || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fmMatch) return { total: 0, resueltas: 0, ultimoCommit: null };

    const fm = fmMatch[1];
    const anclasMatches = [...fm.matchAll(/^\s*-\s+(ruta|glob|carpeta|repo|contenedor|servicio|url):\s*["']?([^"'\r\n]+)["']?/gm)];
    let resueltas = 0;
    let ultimoCommit = null;
    const containerSet = new Set((truth && truth.declaredContainers) || []);

    for (const m of anclasMatches) {
        const tipo = m[1];
        const rawVal = m[2].trim();

        if (tipo === 'ruta' || tipo === 'carpeta' || tipo === 'repo' || tipo === 'glob') {
            const target = resolveAliasPath(rawVal.replace(/\/\*+$/, ''));
            if (target && fs.existsSync(target)) {
                resueltas++;
                if (tipo === 'repo' && !ultimoCommit) {
                    try {
                        ultimoCommit = execSync(`git -C "${target}" log -n 1 --date=short --format="%h (%ad): %s"`, {
                            encoding: 'utf8',
                            stdio: ['ignore', 'pipe', 'ignore'],
                            timeout: 3500
                        }).trim();
                    } catch {
                        // Ignorar si no tiene commits o git falla
                    }
                }
            }
        } else if (tipo === 'contenedor') {
            if (containerSet.has(rawVal)) {
                resueltas++;
            }
        } else if (tipo === 'servicio') {
            if (rawVal.toLowerCase().startsWith('ollama')) {
                if (truth && truth.ollamaOnline) resueltas++;
            } else {
                resueltas++;
            }
        } else if (tipo === 'url') {
            if (/^https?:\/\//i.test(rawVal)) resueltas++;
        }
    }

    return {
        total: anclasMatches.length,
        resueltas,
        ultimoCommit
    };
}

function slug(s) {
    return String(s || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\.md$/i, '')
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_|_$/g, '');
}

/**
 * Regenera dinámicamente `000 - Índice Maestro.md` leyendo las carpetas y notas reales
 * que existan en este momento en la bóveda, sin forzar rutas ni recrear notas borradas.
 */
function generarIndiceMaestroVivo(truth, notasExistentes = null) {
    const todas = notasExistentes || leerVaultRecursivo(VAULT_PATH);
    const notas = todas.filter(n => n.ruta !== '000 - Índice Maestro.md');

    const grupos = {
        NUCLEO: [],
        OPERACIONES: new Map(), // subcarpeta -> items[]
        VIDA: new Map(),        // subcarpeta -> items[]
        Otros: [],
        Media: []
    };

    for (const n of notas) {
        const rel = n.ruta.replace(/\\/g, '/');
        if (rel.startsWith('Media/')) {
            grupos.Media.push(`- [[${rel.replace(/\.md$/i, '')}|${n.nombre}]]`);
            continue;
        }

        const estadoMatch = (n.contenido || '').match(/^estado:\s*(\S+)/m);
        const idMatch = (n.contenido || '').match(/^id:\s*(\S+)/m);
        const estado = estadoMatch ? estadoMatch[1] : 'activo';
        const id = idMatch ? idMatch[1] : slug(n.nombre);
        const item = `- [[${n.nombre}]] (\`${id}\` · *${estado}*)`;

        const parts = rel.split('/');
        const top = parts[0];

        if (top === 'NUCLEO') {
            grupos.NUCLEO.push(item);
        } else if (top === 'OPERACIONES') {
            const sub = parts.length > 2 ? parts[1] : 'General';
            if (!grupos.OPERACIONES.has(sub)) grupos.OPERACIONES.set(sub, []);
            grupos.OPERACIONES.get(sub).push(item);
        } else if (top === 'VIDA') {
            const sub = parts.length > 2 ? parts[1] : 'General';
            if (!grupos.VIDA.has(sub)) grupos.VIDA.set(sub, []);
            grupos.VIDA.get(sub).push(item);
        } else {
            grupos.Otros.push(item);
        }
    }

    let secNum = 1;
    const secciones = [];

    secciones.push(`## ${secNum++}. NUCLEO (${grupos.NUCLEO.length})\n${grupos.NUCLEO.join('\n')}`);

    // Orden preferido para subcarpetas comunes de OPERACIONES, seguido de cualquier nueva subcarpeta creada por el usuario
    const ordenOperaciones = ['Proyectos', 'Infraestructura', 'Herramientas', 'Conceptos', 'Finanzas', 'Decisiones'];
    const subsOp = Array.from(grupos.OPERACIONES.keys()).sort((a, b) => {
        const ia = ordenOperaciones.indexOf(a);
        const ib = ordenOperaciones.indexOf(b);
        if (ia !== -1 && ib !== -1) return ia - ib;
        if (ia !== -1) return -1;
        if (ib !== -1) return 1;
        return a.localeCompare(b, 'es');
    });

    for (const sub of subsOp) {
        const items = grupos.OPERACIONES.get(sub) || [];
        secciones.push(`## ${secNum++}. OPERACIONES / ${sub} (${items.length})\n${items.join('\n')}`);
    }

    const totalVida = Array.from(grupos.VIDA.values()).reduce((acc, arr) => acc + arr.length, 0);
    const lineasVida = [];
    for (const [sub, items] of Array.from(grupos.VIDA.entries()).sort((a, b) => a[0].localeCompare(b[0], 'es'))) {
        if (grupos.VIDA.size > 1 && sub !== 'General') {
            lineasVida.push(`### ${sub} (${items.length})`);
        }
        lineasVida.push(...items);
    }
    secciones.push(`## ${secNum++}. VIDA (${totalVida})\n${lineasVida.join('\n')}`);

    if (grupos.Otros.length > 0) {
        secciones.push(`## ${secNum++}. Otras Secciones (${grupos.Otros.length})\n${grupos.Otros.join('\n')}`);
    }

    secciones.push(`## ${secNum++}. Media (${grupos.Media.length})\n${grupos.Media.join('\n')}`);

    const embedModel = (truth.rolesActivos && truth.rolesActivos.embedding) || OLLAMA_MODEL_EMBED;
    const embedDim = (truth.rolesActivos && truth.rolesActivos.embeddingDim) || 4096;
    const llmModel = (truth.rolesActivos && truth.rolesActivos.llmPrincipal) || 'gemma4:12b-it-qat';

    const content = `---
id: indice.000_indice_maestro
tipo: nucleo
aliases:
  - Laboratorio Tech
  - Segundo Cerebro
resumen: "Indice maestro auto-generado del Segundo Cerebro de Ronald (estructura adaptable v2, ${notas.length} nodos activos)."
estado: produccion
anclas:
  - ruta: "@cerebro/config/estructura.yaml"
  - ruta: "@cerebro/src/services/truthReconcilerService.js"
relacionados:
  - proyecto.arturo
  - proyecto.memoria_episodica
  - sistema.hardware_y_servidores
  - sistema.catalogo_de_modelos_locales
---

# 000 - Indice Maestro del Segundo Cerebro

## Definicion
Mapa topologico auto-generado dinamicamente sobre las **${notas.length} notas** activas de la Boveda (adaptado en tiempo real a la organizacion de carpetas de Ronald). Cada nodo se indexa en [[LanceDB]] con \`${embedModel}\` (**${embedDim} dimensiones**).

${secciones.join('\n\n')}

<!-- auto:begin -->
## Estado verificado
verificado: ${truth.timestamp} | total_notas: ${notas.length} | embedding_activo: ${embedModel} (${embedDim}d) | llm_activo: ${llmModel}
<!-- auto:end -->
`;

    const idxPath = path.join(VAULT_PATH, '000 - Índice Maestro.md');
    const existingIdx = fs.existsSync(idxPath) ? fs.readFileSync(idxPath, 'utf8') : null;
    if (existingIdx !== content) {
        fs.writeFileSync(idxPath, content, 'utf8');
    }
    return '000 - Índice Maestro.md';
}

async function ejecutarReconciliacionProfunda() {
    const truth = await descubrirVerdadServidor();
    const notas = leerVaultRecursivo(VAULT_PATH);
    const actualizadas = [];

    const embedModel = truth.rolesActivos.embedding;
    const embedDim = truth.rolesActivos.embeddingDim;

    for (const nota of notas) {
        const rel = nota.ruta.replace(/\\/g, '/');
        if (rel.startsWith('Media/') || rel === '000 - Índice Maestro.md') continue;

        const { total, resueltas, ultimoCommit } = verificarAnclasNota(nota.contenido, truth);
        if (total === 0) continue;

        const lineaEstado = [
            `verificado: ${truth.timestamp}`,
            `anclas_resueltas: ${resueltas}/${total}`,
            `embedding_activo: ${embedModel} (${embedDim}d)`,
            ultimoCommit ? `ultimo_commit: ${ultimoCommit}` : null
        ].filter(Boolean).join(' | ');

        const autoBlock = `<!-- auto:begin -->\n## Estado verificado\n${lineaEstado}\n<!-- auto:end -->`;
        let nuevoContenido = nota.contenido;

        if (nuevoContenido.includes('<!-- auto:begin -->')) {
            nuevoContenido = nuevoContenido.replace(
                /<!-- auto:begin -->([\s\S]*?)<!-- auto:end -->/,
                (_, inner) => {
                    if (/^verificado:.*$/m.test(inner)) {
                        return `<!-- auto:begin -->${inner.replace(/^verificado:.*$/m, lineaEstado)}<!-- auto:end -->`;
                    }
                    return `<!-- auto:begin -->\n## Estado verificado\n${lineaEstado}\n${inner.trim()}\n<!-- auto:end -->`;
                }
            );
        } else {
            nuevoContenido = `${nuevoContenido.trimEnd()}\n\n${autoBlock}\n`;
        }

        if (nuevoContenido !== nota.contenido) {
            fs.writeFileSync(path.join(VAULT_PATH, nota.ruta), nuevoContenido, 'utf8');
            actualizadas.push(rel);
        }
    }

    const indiceMaestro = generarIndiceMaestroVivo(truth, notas);

    return {
        timestamp: truth.timestamp,
        ollamaOnline: truth.ollamaOnline,
        modelosDetectados: truth.ollamaModels.length,
        rolesActivos: truth.rolesActivos,
        fichasMaestrasReescritas: actualizadas,
        indiceMaestro
    };
}

module.exports = {
    descubrirVerdadServidor,
    ejecutarReconciliacionProfunda,
    generarIndiceMaestroVivo,
    verificarAnclasNota,
    resolveAliasPath,
    ROOTS
};

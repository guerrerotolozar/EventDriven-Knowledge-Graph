/**
 * src/modules/reconciler/reconcilerService.js
 *
 * Micro-Monolito Reconciliador de Verdad e Índice Maestro:
 * - Orquesta el ciclo del Cerebro Vivo (Reconciliación Profunda + Indexación Vectorial + Compactación LanceDB)
 * - Verifica anclas reales (@api, @cerebro, @servidor, Docker, Ollama, URLs) sin pisar notas de autor
 * - Sincroniza dinámicamente `Catálogo de Modelos Locales.md` y regenera `000 - Índice Maestro.md`
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const {
    VAULT_PATH,
    ROOT_DIR,
    OLLAMA_URL,
    OLLAMA_MODEL_EMBED,
    ROOTS,
    resolveAliasPath
} = require('../../core/env');
const { leerVaultRecursivo, withFileLock } = require('../../core/vaultFs');
const { compactarTablasLanceDb, getPendingCompactionWrites } = require('../../core/vectorStore');
const { sincronizarVaultIncremental } = require('../memory/memoryService');
const cognitiveStore = require('../memory/cognitiveStore');
const { auditarCicloVidaHerramientas } = require('./toolLifecycleService');

let isRunningCycle = false;
let lastCycleCompletedAt = 0;
const MIN_CYCLE_COOLDOWN_MS = 120000;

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

const ENV_ROLE_CATALOG = [
    { scope: '@api', envKey: 'OLLAMA_MODEL', rol: 'Razonamiento, Agente y Curaduria', isOllamaModel: true },
    { scope: '@api', envKey: 'CONCEPT_REFACTOR_MODEL', rol: 'Refactorización de Conceptos (Vigilante)', isOllamaModel: true },
    { scope: '@cerebro', envKey: 'OLLAMA_DOC_MODEL', rol: 'Auto-documentación de Herramientas', isOllamaModel: true },
    { scope: '@api', envKey: 'OLLAMA_MODEL_VISION', rol: 'Visión Multimodal Bajo Demanda', isOllamaModel: true },
    { scope: '@api', envKey: 'SEMANTIC_BRIDGE_GENERATE_MODEL', rol: 'Puente Semántico & Subagente Rápido', isOllamaModel: true },
    { scope: '@api', envKey: 'OLLAMA_MODEL_EMBED', rol: 'Motor de Embeddings (RAG y Grafo)', isOllamaModel: true },
    { scope: '@cerebro', envKey: 'OLLAMA_MODEL_EMBED', rol: 'Motor de Embeddings (RAG y Grafo)', isOllamaModel: true },
    { scope: '@bot', envKey: 'OLLAMA_MODEL', rol: 'Agente de Trading (@bot)', isOllamaModel: true },
    { scope: '@api', envKey: 'WHISPER_MODEL', rol: 'Transcripción STT GPU (Audio/Video)', isOllamaModel: false },
    { scope: '@api', envKey: 'PIPER_MODEL', rol: 'Síntesis de Voz TTS (Piper)', isOllamaModel: false }
];

const IGNORED_SCAN_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', 'lancedb_data', 'database', 'Boveda']);

function scanCodeReferencesForEnvVars(varNames = []) {
    const refs = {};
    for (const v of varNames) refs[v] = [];
    if (varNames.length === 0) return refs;

    const searchRoots = [
        { alias: '@api', dir: ROOTS['@api'] ? path.join(ROOTS['@api'], 'src') : null, prefix: '@api/src' },
        { alias: '@cerebro', dir: ROOTS['@cerebro'] ? path.join(ROOTS['@cerebro'], 'src') : null, prefix: '@cerebro/src' }
    ].filter(r => r.dir && fs.existsSync(r.dir));

    const regexMap = new Map(varNames.map(v => [v, new RegExp(`\\b${v}\\b`)]));

    function walk(dir, rootPrefix, baseDir) {
        let items = [];
        try {
            items = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const it of items) {
            if (it.name.startsWith('.') || IGNORED_SCAN_DIRS.has(it.name)) continue;
            const full = path.join(dir, it.name);
            if (it.isDirectory()) {
                walk(full, rootPrefix, baseDir);
            } else if (/\.(js|py|mjs|cjs)$/i.test(it.name)) {
                try {
                    const st = fs.statSync(full);
                    if (st.size > 300 * 1024) continue;
                    const txt = fs.readFileSync(full, 'utf8');
                    const rel = path.relative(baseDir, full).replace(/\\/g, '/');
                    const tag = `${rootPrefix}/${rel}`;
                    for (const [v, rx] of regexMap.entries()) {
                        if (rx.test(txt) && !refs[v].includes(tag)) {
                            refs[v].push(tag);
                        }
                    }
                } catch {}
            }
        }
    }

    for (const sr of searchRoots) {
        walk(sr.dir, sr.prefix, sr.dir);
    }

    for (const v of Object.keys(refs)) {
        refs[v].sort((a, b) => a.localeCompare(b));
    }
    return refs;
}

function formatCodeRefsCell(files = [], scope = '@api') {
    if (!Array.isArray(files) || files.length === 0) {
        return `\`${scope}/.env\``;
    }
    const maxShown = 4;
    const shown = files.slice(0, maxShown).map(f => `\`${f}\``);
    if (files.length > maxShown) {
        shown.push(`*(+${files.length - maxShown} más)*`);
    }
    return shown.join(', ');
}

function inferEmbeddingDim(embedModel) {
    const low = String(embedModel || '').toLowerCase();
    if (low.includes('8b')) return 4096;
    if (low.includes('4b')) return 2560;
    return 1024;
}

function discoverConfiguredRoles(envsByScope, codeRefsByVar = {}) {
    const roles = [];
    const seenMerged = new Set();

    for (const def of ENV_ROLE_CATALOG) {
        const envObj = envsByScope[def.scope] || {};
        const rawVal = (envObj[def.envKey] || '').trim();
        if (!rawVal) continue;

        const cleanModel = def.isOllamaModel ? rawVal : path.basename(rawVal);

        // Si OLLAMA_MODEL_EMBED coincide en @api y @cerebro, consolidar en un solo rol con ambos archivos
        if (def.envKey === 'OLLAMA_MODEL_EMBED') {
            const apiEmbed = (envsByScope['@api']?.OLLAMA_MODEL_EMBED || '').trim();
            const cerEmbed = (envsByScope['@cerebro']?.OLLAMA_MODEL_EMBED || '').trim();
            if (apiEmbed && cerEmbed && apiEmbed === cerEmbed) {
                if (seenMerged.has('OLLAMA_MODEL_EMBED')) continue;
                seenMerged.add('OLLAMA_MODEL_EMBED');
            }
        }

        const dim = def.envKey === 'OLLAMA_MODEL_EMBED' ? inferEmbeddingDim(cleanModel) : null;
        const rolLabel = dim ? `Motor de Embeddings (RAG ${dim}d y Grafo)` : def.rol;

        roles.push({
            rol: rolLabel,
            scope: def.scope,
            envKey: def.envKey,
            variable: `\`${def.envKey}\``,
            modelo: cleanModel,
            rawValue: rawVal,
            isOllamaModel: def.isOllamaModel,
            archivos: formatCodeRefsCell(codeRefsByVar[def.envKey] || [], def.scope)
        });
    }

    // Descubrir dinámicamente cualquier variable adicional *_MODEL* definida en .env
    const knownKeys = new Set(ENV_ROLE_CATALOG.map(d => `${d.scope}:${d.envKey}`));
    for (const [scope, envObj] of Object.entries(envsByScope)) {
        for (const [k, raw] of Object.entries(envObj || {})) {
            const val = String(raw || '').trim();
            if (!val || knownKeys.has(`${scope}:${k}`)) continue;
            if (!/(?:^OLLAMA_.*MODEL|_MODEL(?:_[A-Z0-9]+)?)$/i.test(k)) continue;
            if (/(?:URL|TIMEOUT|KEY|CONCURRENCY|PREDICT|KEEP_ALIVE|DIM|THRESHOLD)/i.test(k)) continue;
            const isLocalFile = /[\\/]|\.(bin|onnx|gguf)$/i.test(val);
            roles.push({
                rol: `Rol configurado (${scope})`,
                scope,
                envKey: k,
                variable: `\`${k}\``,
                modelo: isLocalFile ? path.basename(val) : val,
                rawValue: val,
                isOllamaModel: !isLocalFile,
                archivos: formatCodeRefsCell(codeRefsByVar[k] || [], scope)
            });
        }
    }

    return roles;
}

async function fetchOllamaModels() {
    const baseUrl = OLLAMA_URL.replace(/\/api\/(generate|embeddings|chat)\/?$/, '');
    try {
        const res = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) return { online: false, models: [] };
        const data = await res.json();
        return { online: true, models: data.models || [] };
    } catch {
        return { online: false, models: [] };
    }
}

async function descubrirVerdadServidor() {
    const apiEnv = parseDotEnv(path.join(ROOTS['@api'], '.env'));
    const cerebroFileEnv = parseDotEnv(path.join(ROOTS['@cerebro'], '.env'));
    // Los env vars inyectados por docker-compose en Cerebro prevalecen sobre .env si están presentes
    const cerebroEnv = {
        ...cerebroFileEnv,
        ...(process.env.OLLAMA_MODEL_EMBED ? { OLLAMA_MODEL_EMBED: process.env.OLLAMA_MODEL_EMBED } : {}),
        ...(process.env.OLLAMA_DOC_MODEL ? { OLLAMA_DOC_MODEL: process.env.OLLAMA_DOC_MODEL } : {})
    };
    const botEnv = ROOTS['@bot'] ? parseDotEnv(path.join(ROOTS['@bot'], '.env')) : {};

    const envsByScope = { '@api': apiEnv, '@cerebro': cerebroEnv, '@bot': botEnv };
    const allVarNames = Array.from(new Set([
        ...ENV_ROLE_CATALOG.map(d => d.envKey),
        ...Object.keys(apiEnv),
        ...Object.keys(cerebroEnv),
        ...Object.keys(botEnv)
    ])).filter(k => /(MODEL|EMBED|WHISPER|PIPER|SEMANTIC_BRIDGE)/i.test(k));

    const codeRefsByVar = scanCodeReferencesForEnvVars(allVarNames);
    const configuredRoles = discoverConfiguredRoles(envsByScope, codeRefsByVar);

    const ollamaInfo = await fetchOllamaModels();
    const activeEmbed = cerebroEnv.OLLAMA_MODEL_EMBED || apiEnv.OLLAMA_MODEL_EMBED || OLLAMA_MODEL_EMBED || 'qwen3-embedding:8b';
    const embedDim = inferEmbeddingDim(activeEmbed);
    const declaredContainers = discoverDeclaredContainers();

    return {
        timestamp: new Date().toISOString().split('T')[0],
        ollamaOnline: ollamaInfo.online,
        ollamaModels: ollamaInfo.models,
        declaredContainers: Array.from(declaredContainers),
        configuredRoles,
        rolesActivos: {
            llmPrincipal: apiEnv.OLLAMA_MODEL || '',
            conceptRefactor: apiEnv.CONCEPT_REFACTOR_MODEL || '',
            docModel: cerebroEnv.OLLAMA_DOC_MODEL || '',
            vision: apiEnv.OLLAMA_MODEL_VISION || '',
            embedding: activeEmbed,
            embeddingDim: embedDim,
            semanticBridge: apiEnv.SEMANTIC_BRIDGE_GENERATE_MODEL || ''
        }
    };
}

function verificarAnclasNota(contenido, truth) {
    const fmMatch = String(contenido || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fmMatch) return { total: 0, resueltas: 0, ultimoCommit: null };

    const fm = fmMatch[1];
    const estadoMatch = fm.match(/^estado:\s*(\S+)/m);
    const isArchivedTool = /\btipo:\s*herramienta\b/i.test(fm)
        && Boolean(estadoMatch && estadoMatch[1].toLowerCase() === 'archivado');

    const anclasMatches = [...fm.matchAll(/^\s*-\s+(ruta|glob|carpeta|repo|contenedor|servicio|url):\s*["']?([^"'\r\n]+)["']?/gm)];
    let resueltas = 0;
    let ultimoCommit = null;
    const containerSet = new Set((truth && truth.declaredContainers) || []);

    for (const m of anclasMatches) {
        const tipo = m[1];
        const rawVal = m[2].trim();

        if (/^https?:\/\//i.test(rawVal)) {
            if (!isArchivedTool) resueltas++;
            continue;
        }

        if (tipo === 'ruta' || tipo === 'carpeta' || tipo === 'repo' || tipo === 'glob') {
            const target = resolveAliasPath(rawVal.replace(/\/\*+$/, ''));
            if (target && fs.existsSync(target)) {
                resueltas++;
                if (tipo === 'repo' && !ultimoCommit) {
                    try {
                        if (fs.statSync(target).isDirectory()) {
                            ultimoCommit = execFileSync(
                                'git',
                                ['-c', `safe.directory=${target}`, '-C', target, 'log', '-n', '1', '--date=short', '--format=%h (%ad): %s'],
                                {
                                    encoding: 'utf8',
                                    stdio: ['ignore', 'pipe', 'ignore'],
                                    timeout: 3500,
                                    windowsHide: true
                                }
                            ).trim();
                        }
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
 * Regenera dinámicamente `000 - Índice Maestro.md` leyendo las carpetas y notas reales actuales.
 */
function generarIndiceMaestroVivo(truth, notasExistentes = null) {
    const todas = notasExistentes || leerVaultRecursivo(VAULT_PATH);
    const notas = todas.filter(n => n.ruta !== '000 - Índice Maestro.md');

    const grupos = {
        NUCLEO: [],
        OPERACIONES: new Map(),
        VIDA: new Map(),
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
  - ruta: "@cerebro/src/index.js"
  - ruta: "@cerebro/src/modules/reconciler/reconcilerService.js"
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

function matchesOllamaModelName(installedName, configuredName) {
    const inst = String(installedName || '').trim().toLowerCase();
    const cfg = String(configuredName || '').trim().toLowerCase();
    if (!inst || !cfg) return false;
    if (inst === cfg) return true;
    if (!cfg.includes(':') && inst === `${cfg}:latest`) return true;
    if (!inst.includes(':') && `${inst}:latest` === cfg) return true;
    return false;
}

function formatOllamaSpec(m) {
    if (!m) return null;
    const sizeGb = (Number(m.size || 0) / 1e9).toFixed(2) + ' GB';
    const quant = (m.details && m.details.quantization_level) || '';
    const params = (m.details && m.details.parameter_size) || '';
    const meta = [quant, params].filter(Boolean).join(', ');
    return meta ? `${sizeGb} (${meta})` : sizeGb;
}

/**
 * Renderizador 100% dinámico e idempotente para `Catálogo de Modelos Locales.md`.
 * Cero nombres de modelos ni rutas hardcodeadas: todo proviene de `.env`, escaneo real de código y `/api/tags`.
 */
function renderCatalogoModelosMarkdown(original, truth) {
    const configuredRoles = Array.isArray(truth?.configuredRoles) ? truth.configuredRoles : [];
    const ollamaModels = Array.isArray(truth?.ollamaModels)
        ? [...truth.ollamaModels].sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'es'))
        : [];
    const ollamaOnline = Boolean(truth?.ollamaOnline);

    function specForRole(role) {
        if (!role.isOllamaModel) {
            return role.envKey === 'WHISPER_MODEL'
                ? 'GPU (Contenedor `Whisper-Service`)'
                : 'Archivo local en disco';
        }
        const m = ollamaModels.find(item => matchesOllamaModelName(item.name, role.modelo));
        if (m) return formatOllamaSpec(m);
        return ollamaOnline
            ? '⚠️ No instalado en Ollama (`/api/tags`)'
            : 'Configurado en `.env` (Ollama offline)';
    }

    const tablaRoles = [
        '| Rol | Variable | Modelo Activo | Peso / Spec | Archivos donde se ejecuta |',
        '|---|---|---|---|---|',
        ...configuredRoles.map(r => `| ${r.rol} | ${r.variable} | \`${r.modelo}\` | ${specForRole(r)} | ${r.archivos} |`)
    ].join('\n');

    let actualizado = String(original || '');

    const matchRoles = actualizado.match(/### 1\. Roles Activos en Produccion[\s\S]*?(?=\r?\n### 2\.|$)/);
    if (matchRoles) {
        actualizado = actualizado.replace(matchRoles[0], `### 1. Roles Activos en Produccion (verificados en \`.env\` y codigo)\n${tablaRoles}\n\n`);
    }

    if (ollamaOnline) {
        const lineasInventario = [
            '| Modelo en Ollama | Tamano en Disco | Parametros | Cuantizacion | Estado y Rol Detectado |',
            '|---|---|---|---|---|'
        ];

        for (const m of ollamaModels) {
            const sizeGb = (Number(m.size || 0) / 1e9).toFixed(2) + ' GB';
            const params = (m.details && m.details.parameter_size) || '-';
            const quant = (m.details && m.details.quantization_level) || '-';
            const usedBy = configuredRoles.filter(r => r.isOllamaModel && matchesOllamaModelName(m.name, r.modelo));

            const estadoRol = usedBy.length > 0
                ? `**Activo:** ${usedBy.map(u => `${u.rol} (${u.variable})`).join(' · ')}`
                : `Standby en Ollama (sin asignación en \`.env\` actual${m.details?.family ? ` · familia \`${m.details.family}\`` : ''})`;

            lineasInventario.push(`| \`${m.name}\` | ${sizeGb} | ${params} | ${quant} | ${estadoRol} |`);
        }

        const tablaInventario = lineasInventario.join('\n');
        const matchInv = actualizado.match(/### 2\. Inventario Completo Instalado en Ollama[\s\S]*?(?=\r?\n## |$)/);
        if (matchInv) {
            actualizado = actualizado.replace(matchInv[0], `### 2. Inventario Completo Instalado en Ollama (\`/api/tags\`)\n${tablaInventario}\n\n`);
        }
    }

    // Sección Operación y Especialidades generada 100% desde roles activos + modelos reales en standby
    const byModel = new Map();
    for (const r of configuredRoles) {
        const key = r.modelo;
        if (!byModel.has(key)) byModel.set(key, { modelo: key, isOllama: r.isOllamaModel, items: [] });
        byModel.get(key).items.push(r);
    }

    const opBullets = [];
    for (const grp of byModel.values()) {
        const rolesDesc = grp.items.map(i => `${i.rol} (${i.variable})`).join(', ');
        if (grp.isOllama) {
            const m = ollamaModels.find(item => matchesOllamaModelName(item.name, grp.modelo));
            const spec = m ? ` — ${formatOllamaSpec(m)}` : '';
            opBullets.push(`- **\`${grp.modelo}\`${spec}:** ${rolesDesc}.`);
        } else {
            opBullets.push(`- **\`${grp.modelo}\`:** ${rolesDesc}.`);
        }
    }

    if (ollamaOnline) {
        const standby = ollamaModels
            .filter(m => !configuredRoles.some(r => r.isOllamaModel && matchesOllamaModelName(m.name, r.modelo)))
            .map(m => `\`${m.name}\``);
        if (standby.length > 0) {
            opBullets.push(`- **Standby instalados en Ollama (\`/api/tags\`):** ${standby.join(', ')} (disponibles bajo demanda sin asignación fija en \`.env\`).`);
        }
    }

    if (opBullets.length > 0) {
        const seccionOperacion = `## Operacion y Especialidades\n${opBullets.join('\n')}`;
        const matchOp = actualizado.match(/## Operacion[\s\S]*?(?=\r?\n## |<!-- auto:begin -->|$)/);
        if (matchOp) {
            actualizado = actualizado.replace(matchOp[0], `${seccionOperacion}\n\n`);
        }
    }

    // Actualizar <!-- auto:begin --> preservando conteo real de anclas e inventario
    const { total, resueltas } = verificarAnclasNota(actualizado, truth);
    const embedModel = truth?.rolesActivos?.embedding || OLLAMA_MODEL_EMBED;
    const embedDim = truth?.rolesActivos?.embeddingDim || inferEmbeddingDim(embedModel);
    const fechaVerif = truth?.timestamp || new Date().toISOString().split('T')[0];
    const autoLine = `verificado: ${fechaVerif} | anclas_resueltas: ${resueltas}/${total} | embedding_activo: ${embedModel} (${embedDim}d) | modelos_instalados: ${ollamaModels.length}`;

    if (actualizado.includes('<!-- auto:begin -->')) {
        actualizado = actualizado.replace(
            /<!-- auto:begin -->([\s\S]*?)<!-- auto:end -->/,
            `<!-- auto:begin -->\n## Estado verificado\n${autoLine}\n<!-- auto:end -->`
        );
    }

    return actualizado;
}

/**
 * Actualiza dinámicamente 'Catálogo de Modelos Locales.md' con los modelos vivos de Ollama y .env.
 */
function actualizarCatalogoModelosVivo(truth) {
    const candidatePath = path.join(VAULT_PATH, 'OPERACIONES', 'Infraestructura', 'Modelos', 'Catálogo de Modelos Locales.md');
    let targetPath = candidatePath;
    if (!fs.existsSync(candidatePath)) {
        const notas = leerVaultRecursivo(VAULT_PATH);
        const hit = notas.find(n => n.nombre.toLowerCase().includes('catalogo de modelos') || n.nombre.toLowerCase().includes('catálogo de modelos'));
        if (hit) targetPath = hit.fullPath;
        else return { updated: false, path: null };
    }

    if (!fs.existsSync(targetPath)) return { updated: false, path: null };

    const original = fs.readFileSync(targetPath, 'utf8');
    const actualizado = renderCatalogoModelosMarkdown(original, truth);

    const norm = s => String(s || '').replace(/\r\n/g, '\n').replace(/^verificado:\s*\S+/m, 'verificado: _').trim();
    if (norm(actualizado) !== norm(original)) {
        const tmpPath = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.tmp`);
        fs.writeFileSync(tmpPath, actualizado, 'utf8');
        fs.renameSync(tmpPath, targetPath);
        console.log(`[TRUTH_RECONCILER] Catálogo de Modelos Locales sincronizado automáticamente con Ollama (${(truth?.ollamaModels || []).length} modelos).`);
        return { updated: true, path: targetPath };
    }

    return { updated: false, path: targetPath };
}

async function ejecutarReconciliacionProfunda() {
    const truth = await descubrirVerdadServidor();
    const notas = leerVaultRecursivo(VAULT_PATH);
    const actualizadas = [];

    actualizarCatalogoModelosVivo(truth);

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
        const fullNotePath = path.join(VAULT_PATH, nota.ruta);

        let changed = false;
        await withFileLock(fullNotePath, async () => {
            const current = fs.existsSync(fullNotePath) ? fs.readFileSync(fullNotePath, 'utf8') : nota.contenido;
            let nuevoContenido = current;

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

            if (nuevoContenido !== current) {
                fs.writeFileSync(fullNotePath, nuevoContenido, 'utf8');
                changed = true;
            }
        });

        if (changed) {
            actualizadas.push(rel);
        }
    }

    let cicloVida = null;
    try {
        cicloVida = await auditarCicloVidaHerramientas({ reconstruirHuerfanos: true });
    } catch (errLifecycle) {
        console.warn(`[TRUTH_RECONCILER] Advertencia en ciclo de vida de herramientas: ${errLifecycle.message}`);
    }

    const notasActuales = (cicloVida && (cicloVida.huerfanosReconstruidos.length > 0 || cicloVida.fantasmasMarcados.length > 0))
        ? leerVaultRecursivo(VAULT_PATH)
        : notas;

    const indiceMaestro = generarIndiceMaestroVivo(truth, notasActuales);

    return {
        timestamp: truth.timestamp,
        ollamaOnline: truth.ollamaOnline,
        modelosDetectados: truth.ollamaModels.length,
        rolesActivos: truth.rolesActivos,
        cicloVidaHerramientas: cicloVida,
        fichasMaestrasReescritas: actualizadas,
        indiceMaestro
    };
}

/**
 * Orquestador Central del Cerebro Vivo (Reconciliación + Indexación Vectorial + Compactación LanceDB).
 */
async function ejecutarCicloCerebro({
    maxVaultFiles = 60,
    force = false
} = {}) {
    if (isRunningCycle) {
        return { status: 'busy', message: 'Ya hay un ciclo del Cerebro en ejecución.' };
    }

    if (!force && (Date.now() - lastCycleCompletedAt) < MIN_CYCLE_COOLDOWN_MS) {
        return { status: 'cooldown', message: 'Ciclo omitido por ventana de enfriamiento.' };
    }

    isRunningCycle = true;
    const t0 = Date.now();

    try {
        const reconciliacion = await ejecutarReconciliacionProfunda();
        const vaultSync = await sincronizarVaultIncremental({ maxFilesPerRun: maxVaultFiles });

        let cognitiveSleep = null;
        try {
            const db = cognitiveStore.getCognitiveDb();
            cognitiveSleep = cognitiveStore.runCognitiveSleepConsolidation(db);
        } catch (sleepErr) {
            console.warn(`[CEREBRO:SLEEP] Aviso en consolidación cognitiva: ${sleepErr.message}`);
        }

        // Compactación controlada de LanceDB: solo en consolidación 24h o >= 25 escrituras acumuladas
        const sleepRan = Boolean(cognitiveSleep && !cognitiveSleep.skipped);
        const pendingWrites = getPendingCompactionWrites();
        if (sleepRan || pendingWrites >= 25) {
            compactarTablasLanceDb({ force: true }).catch(err => {
                console.warn(`[LANCEDB_COMPACT] ${err.message}`);
            });
        }

        // Evaluación de ciclo de vida de proyectos: solo cuando corrió consolidación 24h (fuera del tick de 45s)
        let projectLifecycle = null;
        if (sleepRan) {
            try {
                // eslint-disable-next-line global-require
                const { evaluarCicloVidaProyectos } = require('./projectLifecycleService');
                projectLifecycle = await evaluarCicloVidaProyectos({
                    db: cognitiveStore.getCognitiveDb()
                });
            } catch (lcErr) {
                console.warn(`[CEREBRO:LIFECYCLE] Aviso evaluando ciclo de vida de proyectos: ${lcErr.message}`);
            }
        }

        const nReconciliadas = reconciliacion?.fichasMaestrasReescritas?.length || 0;
        const nIndexadas = vaultSync?.processed_notes || 0;
        const nBorradas = vaultSync?.deleted_notes || 0;

        if ((nReconciliadas + nIndexadas + nBorradas) > 0 || force === true) {
            console.log(`[CEREBRO:CICLO] reconciliadas=${nReconciliadas} | indexadas=${nIndexadas} (${vaultSync?.chunks_indexed || 0} chunks) | ${Date.now() - t0}ms`);
        }

        lastCycleCompletedAt = Date.now();
        return {
            status: 'completed',
            elapsed_ms: Date.now() - t0,
            truth_reconciliation: reconciliacion,
            vault_vectors: vaultSync,
            cognitive_sleep: cognitiveSleep,
            project_lifecycle: projectLifecycle
        };
    } finally {
        isRunningCycle = false;
    }
}

module.exports = {
    ejecutarCicloCerebro,
    ejecutarReconciliacionProfunda,
    descubrirVerdadServidor,
    discoverConfiguredRoles,
    verificarAnclasNota,
    generarIndiceMaestroVivo,
    renderCatalogoModelosMarkdown,
    actualizarCatalogoModelosVivo,
    ROOTS,
    resolveAliasPath
};

/**
 * src/services/sessionKnowledgeExtractorService.js
 *
 * Motor Autónomo de Destilación de Conocimiento de Sesiones (Chat -> Bóveda):
 * - Inspecciona los transcripts de chats de Antigravity en busca de nuevo conocimiento
 *   técnico que no debe perderse como texto plano (repositorios de GitHub, herramientas CLI,
 *   servicios, bibliotecas y patrones de arquitectura diseñados o analizados).
 * - Filtro anti-duplicados riguroso: verifica si la entidad o su repositorio ya está
 *   documentado en la Bóveda (por nombre, frontmatter 'anclas:' o 'ruta:').
 * - Síntesis Cognitiva Local (0 tokens externos):
 *   Usa el modelo local de Ollama en la Torre (qwen3.5:9b-q8_0 o gemma4:12b-it-qat)
 *   para redactar la nota con anatomía técnica v2, anclas reales y tablas operativas.
 * - Ubicación taxonómica precisa dentro de OPERACIONES/Herramientas o OPERACIONES/Conceptos.
 * - Vinculación automática en el archivo del proyecto activo (ej. Arturo.md -> ## Relaciones).
 * - Liberación inmediata de VRAM (keep_alive: 0) tras finalizar la síntesis.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
    VAULT_PATH,
    TRANSCRIPTS_PATH,
    OLLAMA_URL,
    LANCEDB_PATH,
    ROOT_DIR
} = require('../config/env');
const { leerVaultRecursivo } = require('./vaultBootstrap');

const DEFAULT_EXTRACT_MODEL = process.env.OLLAMA_DOC_MODEL || 'gemma4:12b-it-qat';
const PRIMARY_LLM_MODEL = process.env.OLLAMA_MODEL || 'gemma4:12b-it-qat';
const STATE_FILE = path.join(LANCEDB_PATH, 'session_knowledge_state.json');

// Dominios permitidos para clasificación limpia
const TOOL_SUBDIRS = [
    'Motores y Servicios',
    'Consola y Control Manual',
    'Utilidades para Scripts',
    'Lenguajes y Librerias'
];

const CONCEPT_SUBDIRS = [
    'Agentes',
    'Automatizacion',
    'Datos',
    'Desarrollo',
    'IA',
    'Multimedia'
];

// Lista negra de repositorios o dominios genéricos que no ameritan nota
const IGNORED_REPOS = new Set([
    'npm/cli',
    'actions/checkout',
    'actions/setup-node',
    'actions/cache',
    'github/docs',
    'facebook/react',
    'nodejs/node'
]);

function cargarEstado() {
    if (fs.existsSync(STATE_FILE)) {
        try {
            return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        } catch {
            // Re-iniciar si está corrupto
        }
    }
    return {
        last_run_iso: new Date().toISOString(),
        chats: {}
    };
}

function guardarEstado(estado) {
    try {
        const dir = path.dirname(STATE_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        estado.last_run_iso = new Date().toISOString();
        fs.writeFileSync(STATE_FILE, JSON.stringify(estado, null, 2), 'utf8');
    } catch (err) {
        console.warn(`[EXTRACTOR] No se pudo guardar estado: ${err.message}`);
    }
}

/**
 * Escanea la Bóveda para construir un índice rápido de entidades ya documentadas
 * (nombres de notas, aliases y URLs de anclas).
 */
function construirIndiceBoveda() {
    const notas = leerVaultRecursivo(VAULT_PATH, VAULT_PATH, false);
    const indice = {
        nombres: new Set(),
        rutasUrls: new Set(),
        notasMap: new Map() // nombre -> rutaRelativa
    };

    for (const nota of notas) {
        const nombreLower = nota.nombre.toLowerCase().trim();
        indice.nombres.add(nombreLower);
        indice.notasMap.set(nombreLower, nota.ruta);

        if (nota.contenido) {
            // Extraer URLs de anclas o cuerpo
            const fmMatch = nota.contenido.match(/^---\r?\n([\s\S]*?)\r?\n---/);
            if (fmMatch) {
                const urls = [...fmMatch[1].matchAll(/https?:\/\/[^\s"'\r\n]+/g)].map(m => m[0].toLowerCase().trim());
                for (const u of urls) {
                    indice.rutasUrls.add(u.replace(/\.git$/, ''));
                }
                const aliases = [...fmMatch[1].matchAll(/aliases:\s*\r?\n((?:\s+-\s+.+\r?\n?)+)/gm)];
                if (aliases.length > 0) {
                    const lineas = aliases[0][1].split(/\r?\n/).map(l => l.replace(/^\s+-\s+/, '').replace(/^["']|["']$/g, '').trim().toLowerCase());
                    for (const a of lineas) {
                        if (a) indice.nombres.add(a);
                    }
                }
            }
        }
    }

    return indice;
}

/**
 * Extrae candidatos de entidades técnicas a partir de los turnos de un transcript.jsonl.
 */
function extraerCandidatosDeTranscript(transcriptPath, desdeStepIndex = 0) {
    if (!fs.existsSync(transcriptPath)) return [];

    let raw = '';
    try {
        raw = fs.readFileSync(transcriptPath, 'utf8');
    } catch {
        return [];
    }

    const lines = raw.trim().split(/\r?\n/);
    const candidatos = [];
    const seenUrls = new Set();

    let maxStep = desdeStepIndex;

    for (const ln of lines) {
        if (!ln.trim()) continue;
        let step = null;
        try {
            step = JSON.parse(ln);
        } catch {
            continue;
        }

        const stepIdx = typeof step.step_index === 'number' ? step.step_index : 0;
        if (stepIdx > maxStep) maxStep = stepIdx;
        if (stepIdx <= desdeStepIndex) continue;

        // Inspeccionar texto del usuario, respuesta del modelo y llamadas a herramientas
        let textoAnalisis = '';
        if (step.content && typeof step.content === 'string') {
            textoAnalisis += ' ' + step.content;
        }
        if (Array.isArray(step.tool_calls)) {
            for (const tc of step.tool_calls) {
                textoAnalisis += ' ' + (tc.name || '');
                let args = tc.args || tc.arguments || {};
                if (typeof args === 'string') {
                    try { args = JSON.parse(args); } catch { args = {}; }
                }
                textoAnalisis += ' ' + JSON.stringify(args);
            }
        }

        // 1. Detectar Repositorios de GitHub
        const githubMatches = [...textoAnalisis.matchAll(/https?:\/\/github\.com\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)/gi)];
        for (const m of githubMatches) {
            const rawUrl = m[0].replace(/\.git$/i, '').trim();
            const cleanUrl = rawUrl.toLowerCase();
            const ownerRepo = `${m[1]}/${m[2].replace(/\.git$/i, '')}`.toLowerCase();

            if (IGNORED_REPOS.has(ownerRepo) || seenUrls.has(cleanUrl)) continue;
            seenUrls.add(cleanUrl);

            candidatos.push({
                tipo: 'github_repo',
                identificador: cleanUrl,
                urlOriginal: rawUrl,
                owner: m[1],
                repoName: m[2].replace(/\.git$/i, ''),
                stepIndex: stepIdx,
                contexto: textoAnalisis.substring(0, 3000)
            });
        }
    }

    return { candidatos, maxStep };
}

/**
 * Consulta a Ollama local para generar o estructurar la nota en formato v2.
 */
async function generarNotaConOllama(candidato, contextoChat, modelo = DEFAULT_EXTRACT_MODEL) {
    const baseUrl = OLLAMA_URL.replace(/\/api\/(generate|embeddings|chat)\/?$/, '');

    const systemPrompt = `Eres el "Curador Cognitivo" de Arturo (el Segundo Cerebro de Ronald).
Tu misión es destilar herramientas de software, utilidades, librerías o patrones técnicos analizados en chats de Antigravity hacia la Bóveda en formato Markdown Obsidian v2.

REGLAS TAXONÓMICAS ESTRICTAS:
1. Si es una herramienta/software/librería, debe ir dentro de "OPERACIONES/Herramientas/<Subcarpeta>".
   Subcarpetas permitidas de Herramientas:
   - "Motores y Servicios" (para daemons, runtimes, proxies, servidores, bases de datos o pasarelas)
   - "Consola y Control Manual" (para utilidades interactivas de terminal como btop, ncdu, tmux)
   - "Utilidades para Scripts" (para CLI de scripts, automatización, yt-dlp, jq, ffmpeg)
   - "Lenguajes y Librerias" (para frameworks, SDKs, módulos npm/pip)
2. Si es un concepto o patrón de arquitectura, debe ir en "OPERACIONES/Conceptos/<Subcarpeta>":
   - "Agentes", "Automatizacion", "Datos", "Desarrollo", "IA", "Multimedia"
3. El frontmatter YAML debe tener la anatomía v2:
   ---
   id: <tipo>.<slug_identificador>
   tipo: <herramienta | concepto>
   autor: Ronald
   curado: true
   resumen: "<1 a 2 lineas concisas y profesionales de su rol>"
   estado: produccion
   tags:
     - ia (u otros tags relevantes)
     - servidor (si aplica)
   anclas:
     - ruta: "${candidato.urlOriginal || candidato.identificador}"
   relacionados:
     - proyecto.arturo
   ---
4. El cuerpo Markdown debe incluir:
   # <Título de la Entidad>
   ## Definicion
   ## Componentes y Arquitectura
   ## Operacion / Comandos
   (Incluye comandos reales, tablas de parámetros o bloques de código útiles)
   ## Relaciones e Integracion en Arturo
5. Devuelve ÚNICAMENTE el bloque Markdown completo de la nota, sin saludos ni explicaciones adicionales. En la primera línea antes del frontmatter incluye exactamente:
<!-- RUTA: OPERACIONES/<Carpeta>/<Subcarpeta>/<NombreArchivo>.md -->`;

    const prompt = `Analiza este repositorio/entidad técnica detectada en una sesión de trabajo de Ronald:
Entidad: ${candidato.urlOriginal || candidato.identificador}
Nombre sugerido: ${candidato.repoName || candidato.identificador}

CONTEXTO DE LA SESIÓN (qué se discutió, qué se probó o para qué se usó):
"""
${candidato.contexto.substring(0, 2500)}
"""

Genera la nota técnica oficial completa para la Bóveda, respetando todas las reglas del sistema.`;

    try {
        const res = await fetch(`${baseUrl}/api/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: modelo,
                system: systemPrompt,
                prompt,
                stream: false,
                options: {
                    temperature: 0.2,
                    top_p: 0.9
                }
            })
        });

        if (!res.ok) {
            throw new Error(`Ollama respondió HTTP ${res.status}`);
        }

        const data = await res.json();
        return (data.response || '').trim();
    } finally {
        // Solo descargar de VRAM si es un modelo secundario distinto al residente principal (gemma4)
        if (modelo !== PRIMARY_LLM_MODEL) {
            try {
                await fetch(`${baseUrl}/api/generate`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ model: modelo, keep_alive: 0 })
                });
            } catch {
                // Ignorar error al descargar VRAM
            }
        }
    }
}

/**
 * Enlaza una nueva nota en el archivo markdown del proyecto activo (ej. Arturo.md).
 */
function enlazarNotaEnProyecto(nombreNota, rutaProyecto = 'OPERACIONES/Proyectos/Arturo/Arturo.md') {
    const fullProjPath = path.join(VAULT_PATH, rutaProyecto);
    if (!fs.existsSync(fullProjPath)) return;

    try {
        let content = fs.readFileSync(fullProjPath, 'utf8');
        const wikilink = `[[${nombreNota}]]`;
        if (content.includes(wikilink)) return; // Ya enlazado

        // Buscar sección de ## Relaciones
        const relMatch = content.match(/^##\s+Relaciones\r?\n([\s\S]*?)(?=\r?\n##\s+|$)/m);
        if (relMatch) {
            const nuevaRelacion = `- ${wikilink}: entidad destilada automáticamente desde sesiones de trabajo.\n`;
            content = content.replace(relMatch[0], `${relMatch[0].trimEnd()}\n${nuevaRelacion}`);
            fs.writeFileSync(fullProjPath, content, 'utf8');
            console.log(`[EXTRACTOR] Vinculado ${wikilink} en ${rutaProyecto}`);
        }
    } catch (err) {
        console.warn(`[EXTRACTOR] No se pudo enlazar en proyecto: ${err.message}`);
    }
}

/**
 * Función principal: ejecuta la destilación de conocimiento de las sesiones recientes.
 *
 * @param {object} opciones
 * @param {number} opciones.maxHorasAtras Horas de antigüedad máxima de transcripts a inspeccionar (default 72h)
 * @param {boolean} opciones.dryRun Si es true, solo reporta candidatos sin escribir notas
 * @param {string} opciones.modelo Modelo de Ollama a utilizar
 * @param {string|null} opciones.chatEspecifico Si se especifica, solo procesa este chat UUID
 */
async function destilarConocimientoDeSesiones({
    maxHorasAtras = 72,
    dryRun = false,
    modelo = DEFAULT_EXTRACT_MODEL,
    chatEspecifico = null,
    candidatosRemotos = null
} = {}) {
    const estado = cargarEstado();
    const indiceBoveda = construirIndiceBoveda();

    let lotesChat = [];

    if (Array.isArray(candidatosRemotos) && candidatosRemotos.length > 0) {
        const uuid = chatEspecifico || 'remote_session';
        lotesChat.push({
            chatUuid: uuid,
            candidatos: candidatosRemotos,
            maxStep: candidatosRemotos.reduce((acc, c) => Math.max(acc, c.stepIndex || 0), 0)
        });
    } else if (fs.existsSync(TRANSCRIPTS_PATH)) {
        let chatDirs = fs.readdirSync(TRANSCRIPTS_PATH, { withFileTypes: true })
            .filter(d => d.isDirectory())
            .map(d => {
                const transcriptFile = path.join(TRANSCRIPTS_PATH, d.name, '.system_generated', 'logs', 'transcript.jsonl');
                const mtime = fs.existsSync(transcriptFile) ? fs.statSync(transcriptFile).mtimeMs : 0;
                return {
                    chatUuid: d.name,
                    transcriptPath: transcriptFile,
                    mtime
                };
            })
            .filter(d => d.mtime > 0);

        const limiteTiempoMs = Date.now() - (maxHorasAtras * 3600 * 1000);
        chatDirs = chatDirs.filter(d => d.mtime >= limiteTiempoMs);

        if (chatEspecifico) {
            chatDirs = chatDirs.filter(d => d.chatUuid === chatEspecifico);
        }

        chatDirs.sort((a, b) => b.mtime - a.mtime);

        for (const chat of chatDirs) {
            const estadoChat = estado.chats[chat.chatUuid] || { last_step_index: 0, processed_entities: [] };
            const desdeStep = estadoChat.last_step_index || 0;
            const { candidatos, maxStep } = extraerCandidatosDeTranscript(chat.transcriptPath, desdeStep);
            lotesChat.push({
                chatUuid: chat.chatUuid,
                candidatos,
                maxStep
            });
        }
    } else {
        return { creados: [], omitidos: [], chatsRevisados: 0 };
    }

    const notasCreadas = [];
    const entidadesOmitidas = [];

    for (const lote of lotesChat) {
        const estadoChat = estado.chats[lote.chatUuid] || { last_step_index: 0, processed_entities: [] };
        const desdeStep = estadoChat.last_step_index || 0;
        const { candidatos, maxStep } = lote;

        for (const cand of candidatos) {
            const cleanUrl = cand.identificador;
            const repoSimple = cand.repoName.toLowerCase();

            // 1. Verificar si ya fue procesado en este chat
            if (estadoChat.processed_entities && estadoChat.processed_entities.includes(cleanUrl)) {
                continue;
            }

            // 2. Verificar si ya existe en la Bóveda (por URL en anclas o por nombre de archivo/alias)
            const yaExistePorUrl = indiceBoveda.rutasUrls.has(cleanUrl);
            const yaExistePorNombre = indiceBoveda.nombres.has(repoSimple);

            if (yaExistePorUrl || yaExistePorNombre) {
                entidadesOmitidas.push({
                    url: cand.urlOriginal,
                    razon: 'ya_existe_en_boveda',
                    chat: lote.chatUuid
                });
                if (!estadoChat.processed_entities) estadoChat.processed_entities = [];
                estadoChat.processed_entities.push(cleanUrl);
                continue;
            }

            console.log(`[EXTRACTOR] ⭐ NUEVA ENTIDAD DETECTADA en chat ${lote.chatUuid}: ${cand.urlOriginal}`);

            if (dryRun) {
                notasCreadas.push({
                    url: cand.urlOriginal,
                    repo: cand.repoName,
                    nombre: cand.repoName,
                    ruta: `[Simulacion: OPERACIONES/Herramientas/.../${cand.repoName}.md]`,
                    chat: lote.chatUuid,
                    dryRun: true
                });
                continue;
            }

            // 3. Generar la nota con Ollama local
            console.log(`[EXTRACTOR] Invocando a ${modelo} en la Torre para sintetizar la nota...`);
            try {
                const markdownGenerado = await generarNotaConOllama(cand, cand.contexto, modelo);

                if (!markdownGenerado || markdownGenerado.length < 150) {
                    console.warn(`[EXTRACTOR] Respuesta de Ollama insuficiente para ${cand.urlOriginal}`);
                    continue;
                }

                // Extraer la ruta sugerida en la primera línea o aplicar fallback seguro
                let targetRelPath = '';
                const rutaHeaderMatch = markdownGenerado.match(/<!--\s*RUTA:\s*([^\r\n>]+)\s*-->/i);
                if (rutaHeaderMatch) {
                    targetRelPath = rutaHeaderMatch[1].trim().replace(/\\/g, '/');
                }

                if (!targetRelPath || !targetRelPath.endsWith('.md')) {
                    // Fallback seguro a Herramientas/Motores y Servicios
                    const cleanTitle = cand.repoName
                        .replace(/[-_]/g, ' ')
                        .replace(/\b\w/g, l => l.toUpperCase());
                    targetRelPath = `OPERACIONES/Herramientas/Motores y Servicios/${cleanTitle}.md`;
                }

                const fullTarget = path.join(VAULT_PATH, targetRelPath);
                const dirTarget = path.dirname(fullTarget);
                if (!fs.existsSync(dirTarget)) fs.mkdirSync(dirTarget, { recursive: true });

                // Limpiar marcador de ruta del markdown final
                const contenidoLimpio = markdownGenerado.replace(/<!--\s*RUTA:[^\r\n>]+-->\r?\n?/i, '').trim();

                fs.writeFileSync(fullTarget, contenidoLimpio, 'utf8');
                console.log(`[EXTRACTOR]  Nota creada con éxito en: ${targetRelPath}`);

                const nombreNotaBase = path.basename(fullTarget, '.md');
                indiceBoveda.nombres.add(nombreNotaBase.toLowerCase());
                indiceBoveda.rutasUrls.add(cleanUrl);
                indiceBoveda.notasMap.set(nombreNotaBase.toLowerCase(), targetRelPath);

                // Enlazar al proyecto Arturo si corresponde
                enlazarNotaEnProyecto(nombreNotaBase);

                if (!estadoChat.processed_entities) estadoChat.processed_entities = [];
                estadoChat.processed_entities.push(cleanUrl);

                notasCreadas.push({
                    ruta: targetRelPath,
                    url: cand.urlOriginal,
                    nombre: nombreNotaBase,
                    chat: lote.chatUuid
                });
            } catch (err) {
                console.error(`[EXTRACTOR] Error generando nota para ${cand.urlOriginal}:`, err.message);
            }
        }

        // Actualizar último step escaneado del chat
        estadoChat.last_step_index = Math.max(desdeStep, maxStep);
        estado.chats[lote.chatUuid] = estadoChat;
    }

    guardarEstado(estado);

    if (notasCreadas.length > 0) {
        console.log(`[EXTRACTOR] Destilación finalizada. Creadas: ${notasCreadas.length}, Omitidas: ${entidadesOmitidas.length}`);
    }
    return {
        creados: notasCreadas,
        omitidos: entidadesOmitidas,
        chatsRevisados: lotesChat.length
    };
}

module.exports = {
    destilarConocimientoDeSesiones,
    extraerCandidatosDeTranscript,
    construirIndiceBoveda
};

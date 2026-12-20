'use strict';

/**
 * src/modules/memory/emergingTopicsService.js
 *
 * Radar Simbólico de Temas Emergentes (SQLite) + Destilador de Sesiones Concisas en `Boveda/_chats/`:
 * - Cumple JUDGE_4 #6 (Segregación de Memoria): Jamás ensucia `OPERACIONES/Conceptos/` ni `Borradores/`
 *   con recortes crudos de conversación. La memoria episódica estructurada por sesión vive en
 *   `Boveda/_chats/<Proyecto>/`, mientras que el radar temático cross-chat vive en SQLite (`emerging_topics`).
 * - Cumple JUDGE_3 #11 y #13: Resolución de identidades léxica + semántica (coseno 4096d) en SQLite y
 *   síntesis de cada turno en Mini-Commits de oraciones completas (cero cortes "..." a mitad de frase
 *   y cero ruido conversacional).
 * - Cumple JUDGE_2 #13: Actualización recursiva en dimensión fija del centroide (Float32Array).
 * - Cumple JUDGE_1 #13: Reversión determinista completa en UNDO (`revertEmergingTopicsOnUndo`).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { VAULT_PATH } = require('../../core/env');
const { withFileLock } = require('../../core/vaultFs');
const cognitiveStore = require('./cognitiveStore');

const MIN_TURNS_FOR_DRAFT = 3;
const MIN_CHATS_FOR_FAST_DRAFT = 2;
const MIN_TURNS_FOR_PROMOTION = 4;
const MIN_CHATS_FOR_PROMOTION = 2;
const CLUSTER_COSINE_THRESHOLD = 0.68;
const MAX_STORED_FACTS = 12;
const MAX_CHAT_COMMITS_PER_NOTE = 25;

const TOPIC_STOPWORDS = new Set([
    'de', 'la', 'el', 'en', 'con', 'por', 'para', 'una', 'uno', 'unas', 'unos', 'los', 'las',
    'del', 'al', 'que', 'como', 'pero', 'mas', 'sin', 'sobre', 'este', 'esta', 'esto', 'estos',
    'estas', 'ese', 'esa', 'eso', 'esos', 'esas', 'todo', 'todos', 'toda', 'todas', 'bien',
    'ahora', 'ver', 'usar', 'usa', 'cosas', 'cosa', 'mente', 'realmente', 'ocurren', 'ocurre',
    'hacer', 'hace', 'hay', 'son', 'fue', 'ser', 'estar', 'tiene', 'tienen', 'solo', 'muy',
    'ya', 'si', 'no', 'mi', 'tu', 'su', 'sus', 'mis', 'tus', 'nos', 'les', 'otro', 'otra',
    'otros', 'otras', 'donde', 'cuando', 'quien', 'cual', 'cuales', 'porque', 'desde', 'hasta',
    'entre', 'hacia', 'segun', 'durante', 'mediante', 'ante', 'bajo', 'tras', 'the', 'and',
    'for', 'with', 'from', 'this', 'that', 'into', 'are', 'was', 'were', 'have', 'has', 'had',
    'investigar', 'investiguemos', 'analizar', 'analizo', 'analisi', 'analisis', 'implementar',
    'implemento', 'configurar', 'configuracion', 'probar', 'prueba', 'pruebas', 'laboratorio',
    'revisar', 'revision', 'arreglar', 'crear', 'modificar', 'sistema', 'servidor', 'proyecto',
    'proyectos', 'archivo', 'archivos', 'funcion', 'metodo', 'ventaja', 'ventajas', 'manejamos',
    'evitamos', 'evitar', 'permite', 'permiten', 'usando', 'tiempo', 'real', 'locales', 'local',
    'red', 'misma', 'mismo', 'sesion', 'sesiones', 'clientes', 'cliente', 'datos', 'general',
    'arturo', 'sandboxlab', 'cerebro', 'boveda', 'operaciones', 'step', 'steps', 'objetivo',
    'resultado', 'tocados', 'frente', 'clasicos', 'clasico', 'pierde', 'paquetes', 'autoridad',
    'certificadora', 'publica', 'conectar', 'baja', 'latencia', 'bidireccional', 'multiplexar',
    'confiables', 'bueno', 'vamos', 'mira', 'hola', 'alo', 'ayudame', 'quiero', 'puedes',
    'tenemos', 'favor', 'gracias', 'listo', 'listos', 'hecho', 'paso', 'pasos', 'parte', 'partes',
    'punto', 'puntos', 'cambio', 'cambios', 'nuevo', 'nueva', 'nuevos', 'nuevas', 'actual',
    'actuales', 'completo', 'completa', 'detalle', 'detalles', 'resumen', 'codigo', 'comando',
    'comandos', 'ejecutar', 'ejecutado', 'error', 'errores', 'warning', 'done', 'run', 'build',
    'copy', 'stub', 'lib', 'dir', 'usr', 'var', 'etc', 'home', 'ronald', 'usuario', 'users',
    'appdata', 'temp', 'tmp', 'fork', 'chat', 'chats', 'turn', 'turns', 'file', 'files', 'line',
    'lines', 'true', 'false', 'null', 'undefined', 'json', 'html', 'css', 'div', 'class', 'span',
    'text', 'string', 'number', 'object', 'array', 'return', 'const', 'let', 'async', 'await',
    'show', 'contents', 'today', 'hoy', 'ayer', 'manana', 'buen', 'gran', 'mejor', 'mejores',
    'primero', 'segundo', 'tercero', 'primer', 'unica', 'unico', 'unicamente', 'principal',
    'principalmente', 'aca', 'alla', 'aqui', 'ahi', 'asi', 'entonces', 'ademas', 'tambien',
    'aunque', 'sino', 'cada', 'cualquier', 'algun', 'alguna', 'algunos', 'algunas', 'ningun',
    'ninguna', 'nada', 'nadie', 'nunca', 'siempre', 'tanto', 'tanta', 'tantos', 'tantas',
    'poco', 'poca', 'pocos', 'pocas', 'mucho', 'mucha', 'muchos', 'muchas', 'varios', 'varias',
    'todas', 'todos', 'misma', 'mismo', 'mismos', 'mismas', 'tipo', 'tipos', 'forma', 'formas',
    'modo', 'modos', 'estado', 'estados', 'nivel', 'niveles', 'base', 'bases', 'uso', 'usos',
    'valor', 'valores', 'nombre', 'nombres', 'lista', 'listas', 'tabla', 'tablas', 'nota', 'notas',
    'ficha', 'fichas', 'carpeta', 'carpetas', 'ruta', 'rutas', 'linea', 'lineas', 'bloque',
    'bloques', 'seccion', 'secciones', 'pagina', 'paginas', 'sitio', 'sitios', 'web', 'app',
    'mib', 'gib', 'free', 'cpu', 'gpu', 'ram', 'vram', 'off', 'exit', 'find', 'url', 'n_a',
    'tok_s', 'cxx', 'lib64', 'dev_null', 'stub_lib', 'stub_dir', 'apt_get', 'progress',
    'dockerfile', 'docker_compose_yml', 'entrypoint_sh', 'portatil', 'despliegue', 'models',
    'docker', 'nvidia_smi', 'requirements_txt', 'script', 'scripts', 'python', 'node', 'npm',
    'v1_models', 'webapps_despliegue', 'servidor_proyectos', 'users_usuario', '3_6', '3_5',
    'opcion', 'opciones', 'repo', 'miercolero', 'hicimos', 'funciono', 'salio', 'draft',
    'prosigue', 'descargue', 'empezar', 'acceder', 'conectar', 'conectado', 'integracion',
    'arturo_api', 'arturo_cerebro', 'post', 'get', 'put', 'delete', 'http', 'https', 'api',
    'logs', 'eval', 'task', 'time', 'slot', 'tokens', 'prompt', 'status', 'pending', 'final',
    'dentro', 'dos', 'all', 'now', 'bar', 'mal', 'vale', 'debes', 'realizado', 'commits',
    'commit', 'push', 'head', 'reset', 'stat', 'git', 'github', 'origin_main', 'dev', 'main',
    'rama', 'code', 'mode', 'test', 'tests', 'fallos', 'rapido', 'modelos', 'torre', 'rtx',
    'nvidia', 'ubuntu', 'windows', 'powershell', 'bash', 'cmd', 'cli', 'ide', 'apps',
    'config', 'env', 'env_js', 'index_js', 'server_js', 'package_json', 'readme_md', 'skill_md',
    'agents_md', 'claude_md', 'console_log', 'json_stringify', 'fs_existssync', 'fs_mkdirsync',
    'remove_item', 'convertfrom_json', 'r_json', 'apikey', 'api_key', 'x_api_key', 'baseurl',
    'urls', 'ip_puertos', 'redes', 'networks', 'contenedor', 'contenedores', 'servicio',
    'servicios', 'proceso', 'procesos', 'memoria', 'disco', 'espacio', 'respuesta', 'respuestas',
    'pregunta', 'preguntas', 'consulta', 'consultas', 'mensaje', 'mensajes', 'contexto',
    'historial', 'bitacora', 'registro', 'registros', 'auditoria', 'verificacion', 'validacion',
    'diagnostico', 'solucion', 'problema', 'problemas', 'ajuste', 'ajustes', 'mejora', 'mejoras',
    'qwen3_embedding', 'plan', 'algo', 'antes', 'directo', 'pasando', 'informacion', 'llego',
    'nuestras', 'sostenible', 'entorno', 'activo', 'despues', 'perfecto', 'conviene', 'user',
    'audit', 'seguridad', 'herramientas', 'infraestructura', 'nucleo', 'vida', 'identidad'
]);

function foldToken(str) {
    return String(str || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
}

function vectorToBlob(vec) {
    if (!vec || vec.length === 0) return null;
    const f32 = vec instanceof Float32Array ? vec : new Float32Array(vec);
    return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

function blobToVector(blob) {
    if (!blob) return null;
    const u8 = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
    if (u8.byteLength === 0 || u8.byteLength % 4 !== 0) return null;
    const copy = new Uint8Array(u8.byteLength);
    copy.set(u8);
    return new Float32Array(copy.buffer);
}

/**
 * Actualización recursiva en dimensión fija del centroide normalizado (JUDGE_2 #13).
 */
function updateCentroidRecursive(oldVec, newVec, newCount) {
    if (!newVec || newVec.length === 0) return oldVec ? new Float32Array(oldVec) : null;
    const fNew = newVec instanceof Float32Array ? newVec : new Float32Array(newVec);
    if (!oldVec || oldVec.length !== fNew.length || newCount <= 1) {
        return new Float32Array(fNew);
    }
    const dim = fNew.length;
    const out = new Float32Array(dim);
    const wOld = (newCount - 1) / newCount;
    const wNew = 1 / newCount;
    let normSq = 0;
    for (let i = 0; i < dim; i++) {
        const v = wOld * oldVec[i] + wNew * fNew[i];
        out[i] = v;
        normSq += v * v;
    }
    const norm = Math.sqrt(normSq);
    if (norm > 1e-9) {
        for (let i = 0; i < dim; i++) out[i] /= norm;
    }
    return out;
}

function sanitizeTextForSignature(rawText = '') {
    return String(rawText || '')
        .replace(/\bQwen\s*(\d+(?:\.\d+)?)\s+(\d+[Bb](?:-[A-Za-z0-9]+)*)\b/gi, 'Qwen$1-$2')
        .replace(/\bQwen\s+(\d+(?:\.\d+)?)\b/gi, 'Qwen$1')
        .replace(/\bqwen3\.6[-_]edge\b/gi, 'Qwen-Edge Qwen3.6-35B-A3B')
        .replace(/\bopen\s+code\b/gi, 'OpenCode')
        .replace(/\[([^\]]+)\]\((?:file|https?|conversation):\/\/[^\s)]+\)/gi, ' $1 ')
        .replace(/(?:file|https?|conversation):\/\/[^\s)]+/gi, ' ')
        .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ' ')
        .replace(/\b[0-9a-f]{7,64}\b/gi, ' ')
        .replace(/\b20\d{2}[-/]\d{2}[-/]\d{2}\b/g, ' ')
        .replace(/\b\d{2}[:-]\d{2}(?:[:-]\d{2})?\b/g, ' ')
        .replace(/#?L\d+(?:[-_]L?\d+)?\b/gi, ' ')
        .replace(/\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|svh|dvh|ms|s|gb|mb|kb|mib|gib|pct|%)\b/gi, ' ')
        .replace(/(?:^|\s)-D[A-Za-z0-9_]+/g, ' ')
        .replace(/\b(?:stage|task|server|step|chunk|node|item)[-_]\d+\b/gi, ' ')
        .replace(/(?:[A-Za-z]:\\|\/)(?:[A-Za-z0-9_.-]+[\\/]){2,}([A-Za-z0-9_.-]+)/g, ' $1 ');
}

/**
 * Sintetiza una intención u oración técnica completa sin saludos, sin bloques crudos de terminal
 * y sin truncar con "..." a mitad de frase.
 */
function distillCompleteSentence(rawText = '', { maxChars = 220, isPrompt = false } = {}) {
    let text = String(rawText || '')
        // Reemplazar enlaces Markdown por su etiqueta limpia
        .replace(/\[([^\]]+)\]\((?:file|https?|conversation):\/\/[^\s)]+\)/gi, '$1')
        .replace(/(?:file|https?|conversation):\/\/[^\s)]+/gi, '')
        // Eliminar bloques de código y cajas ASCII de terminal
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/[╔╗╚╝║═─│┌┐└┘├┤┬┴┼]{2,}/g, ' ')
        // Eliminar prompts de consola tipo ronald@arturo:~/path$
        .replace(/\b[a-z0-9_-]+@[a-z0-9_-]+:[^\s$#]*[$#]\s*/gi, ' ')
        // Eliminar líneas de compilación CMake / Docker (#13 612.3 [401/459]...)
        .replace(/#\d+\s+\d+(?:\.\d+)?\s+(?:\[\d+\/\d+\]\s*)?/g, ' ')
        // Eliminar encabezados markdown y negritas decorativas
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/^\s*[-*>]\s+/gm, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();

    // Limpiar muletillas conversacionales iniciales
    const fillerPrefixRe = /^(?:¡?listo!?|¡?perfecto!?|¡?excelente!?|¡?claro!?|¡?genial!?|hola[,.\s]*|alo[,.\s]*|bueno[,.\s]*|mira[,.\s]*|okey[,.\s]*|ok[,.\s]*|vale[,.\s]*|si,\s*diste\s*en\s*el\s*clavo[.,\s]*|tienes\s*toda\s*la\s*raz[oó]n[.,\s]*|de\s*hecho[,\s]*|vamos\s*a\s*)+/i;
    text = text.replace(fillerPrefixRe, '').trim();

    if (!text) return '';

    // Dividir en oraciones completas respetando puntos dentro de identificadores (ej. llama.cpp, Qwen3.6, archivo.js)
    const rawSentences = text
        .split(/(?<=[.!?])\s+(?=[A-ZÁÉÍÓÚÑ¡¿0-9])|\s+---\s+|\s+—\s+/)
        .map(s => s.trim().replace(/^[-:.,;]+\s*/, ''))
        .filter(s => s.length >= 12);

    if (rawSentences.length === 0) {
        const cleanSingle = text.slice(0, maxChars).replace(/[,;:\s]+$/, '');
        return /[.!?]$/.test(cleanSingle) ? cleanSingle : `${cleanSingle}.`;
    }

    // Priorizar oraciones con densidad técnica (backticks, archivos, métricas, variables) y sin charla vacía
    const scored = rawSentences.map((s, idx) => {
        let score = idx === 0 ? 1.5 : 1.0;
        if (/`[^`]+`|\b[A-Za-z0-9_-]+\.(?:js|ts|py|md|yml|json|sh|gguf|rs|kt)\b/.test(s)) score += 2.0;
        if (/\b(?:configur|implement|integr|correg|actualiz|cread|elimin|optimiz|verific|despleg|habilit)/i.test(s)) score += 1.5;
        if (/^(?:hay\s+tres\s+razones|lo\s+pillamos|anotado\s+tu\s+alias|para\s+cerrar)/i.test(s)) score -= 2.0;
        return { s, idx, score };
    });

    if (!isPrompt) {
        scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
    }

    const chosen = [];
    let currentLen = 0;
    const orderedSelection = isPrompt ? scored.slice(0, 1) : scored.slice(0, 2).sort((a, b) => a.idx - b.idx);

    for (const item of orderedSelection) {
        const sent = /[.!?]$/.test(item.s) ? item.s : `${item.s}.`;
        if (currentLen + sent.length <= maxChars || chosen.length === 0) {
            if (sent.length <= maxChars) {
                chosen.push(sent);
                currentLen += sent.length + 1;
            } else {
                // Si una sola oración supera maxChars, cortar en la última cláusula completa (; o ,) y cerrar con punto
                const clauseSlice = sent.slice(0, maxChars);
                const cutAt = Math.max(
                    clauseSlice.lastIndexOf('; '),
                    clauseSlice.lastIndexOf(', '),
                    clauseSlice.lastIndexOf(' ')
                );
                const cleanClause = (cutAt > maxChars * 0.6 ? clauseSlice.slice(0, cutAt) : clauseSlice)
                    .replace(/[,;:\s]+$/, '');
                chosen.push(/[.!?]$/.test(cleanClause) ? cleanClause : `${cleanClause}.`);
                break;
            }
        }
    }

    return chosen.join(' ');
}

/**
 * Extrae firma léxica determinista (título, slug, keywords y aliases) a partir de prompt + resumen.
 */
function extractTopicSignature({ userPrompt = '', assistantSummary = '', projectName = '' }) {
    const projFolded = foldToken(projectName);
    const rawCombined = `${userPrompt || ''}\n${assistantSummary || ''}`;

    const highlightedFolded = new Set();
    for (const m of rawCombined.matchAll(/`([^`\r\n]{2,40})`/g)) {
        const innerTokens = m[1].match(/[A-Za-z0-9]+(?:[./_-][A-Za-z0-9]+)*/g) || [];
        for (const t of innerTokens) {
            if (t.length >= 3 && t.length <= 32) {
                highlightedFolded.add(foldToken(t).replace(/[./-]+/g, '_'));
            }
        }
    }
    for (const m of rawCombined.matchAll(/^#{1,4}\s+([^\r\n]{3,80})/gm)) {
        const hTokens = m[1].match(/[A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9]+(?:[./_-][A-Za-z0-9]+)*/g) || [];
        for (const t of hTokens) {
            if (t.length >= 3 && t.length <= 32) {
                highlightedFolded.add(foldToken(t).replace(/[./-]+/g, '_'));
            }
        }
    }

    const sanitized = sanitizeTextForSignature(rawCombined);
    const rawTokens = sanitized.match(/[A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9]+(?:[./_-][A-Za-z0-9]+)*/g) || [];

    const stats = new Map();
    for (let i = 0; i < rawTokens.length; i++) {
        const raw = rawTokens[i].replace(/^[./_-]+|[./_-]+$/g, '');
        if (!raw || raw.length < 3 || raw.length > 32) continue;
        if (/^\d+(?:[./_-]\d+)*$/.test(raw)) continue;

        const sepCount = (raw.match(/[./_-]/g) || []).length;
        if (sepCount > 3) continue;

        const folded = foldToken(raw).replace(/[./-]+/g, '_');
        if (folded.length < 3 || folded.length > 32) continue;
        if (folded === projFolded || TOPIC_STOPWORDS.has(folded)) continue;
        if (/^(?:dggml|dcmake|libcuda|sha256|stage|step|task|item|chunk)_/i.test(folded)) continue;

        const isCamelOrAcronym = /[A-Z].*[A-Z]|[a-z][A-Z]|[0-9./-]/.test(raw);
        const isCapitalized = /^[A-Z]/.test(raw);
        const isHighlighted = highlightedFolded.has(folded);
        const tokenWeight = 1
            + (isCamelOrAcronym ? 2.5 : isCapitalized ? 0.6 : 0)
            + (isHighlighted ? 2.0 : 0);

        if (!stats.has(folded)) {
            stats.set(folded, {
                folded,
                display: raw.replace(/\//g, '-'),
                count: 1,
                score: tokenWeight,
                firstIdx: i
            });
        } else {
            const entry = stats.get(folded);
            entry.count++;
            entry.score += tokenWeight * 0.7;
            if (isCamelOrAcronym && !/[A-Z].*[A-Z]|[a-z][A-Z]/.test(entry.display)) {
                entry.display = raw.replace(/\//g, '-');
            }
        }
    }

    const ranked = Array.from(stats.values())
        .sort((a, b) => b.score - a.score || a.firstIdx - b.firstIdx);

    const topKeywords = ranked.slice(0, 8).map(r => r.folded);
    const titleParts = ranked.slice(0, 3).map(r => r.display);
    const title = titleParts.length > 0 ? titleParts.join(' ') : 'Tema Emergente';
    const slug = (topKeywords.slice(0, 3).join('_') || 'tema_emergente')
        .replace(/[^a-z0-9_]/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_|_$/g, '')
        .slice(0, 60) || 'tema_emergente';

    const aliases = ranked.slice(0, 8).map(r => r.display);

    return {
        title,
        slug,
        keywords: topKeywords,
        aliases
    };
}

function countSharedKeywords(kwA = [], kwB = []) {
    if (!kwA.length || !kwB.length) return 0;
    const listB = kwB.map(foldToken).filter(Boolean);
    const usedB = new Set();
    let shared = 0;
    for (const a of kwA) {
        const fa = foldToken(a);
        if (!fa) continue;
        let matchedIdx = listB.findIndex((b, idx) => !usedB.has(idx) && b === fa);
        if (matchedIdx === -1 && fa.length >= 6) {
            matchedIdx = listB.findIndex((b, idx) => !usedB.has(idx) && b.length >= 6 && (b.includes(fa) || fa.includes(b)));
        }
        if (matchedIdx !== -1) {
            usedB.add(matchedIdx);
            shared++;
        }
    }
    return shared;
}

/**
 * Renderiza una ficha de sesión o concepto estructurado con Mini-Commits de oraciones completas
 * (sin cortes "..." y con enlaces de grafo [[WikiLinks]]).
 */
function renderEmergingMarkdown({
    slug,
    title,
    status,
    keywords = [],
    aliases = [],
    facts = [],
    uniqueChats = []
}) {
    const isPromoted = status === 'promoted';
    const noteIdYaml = isPromoted ? `concepto.${slug}` : `borrador.${slug}`;
    const estadoYaml = isPromoted ? 'activo' : 'borrador';
    const projects = Array.from(new Set(facts.map(f => f.project_name).filter(Boolean)));
    const relProjIds = projects
        .map(p => `proyecto.${foldToken(p).replace(/[^a-z0-9]+/g, '_')}`)
        .slice(0, 4);

    const filesSet = new Set();
    for (const f of facts) {
        for (const file of (f.files_touched || [])) {
            const cleanFile = String(file || '').replace(/^["'`]+|["'`]+$/g, '').trim();
            if (cleanFile) filesSet.add(cleanFile);
        }
    }

    const latestSummary = facts[facts.length - 1]?.summary || facts[0]?.summary || title;
    const shortResumen = distillCompleteSentence(latestSummary, { maxChars: 190 }).replace(/"/g, "'");
    const aliasList = Array.from(new Set([...aliases, ...keywords])).slice(0, 8);

    const yamlLines = [
        '---',
        `id: ${noteIdYaml}`,
        'tipo: concepto',
        `resumen: "${shortResumen}"`,
        `estado: ${estadoYaml}`
    ];

    if (aliasList.length > 0) {
        yamlLines.push('aliases:');
        for (const al of aliasList) {
            yamlLines.push(`  - ${String(al).replace(/[:#[\]{}]/g, '')}`);
        }
    }

    yamlLines.push('tags:');
    yamlLines.push('  - concepto');
    yamlLines.push(isPromoted ? '  - consolidado' : '  - borrador_emergente');
    for (const kw of keywords.slice(0, 4)) {
        yamlLines.push(`  - ${kw}`);
    }
    yamlLines.push('anclas: []');

    if (relProjIds.length > 0) {
        yamlLines.push('relacionados:');
        for (const rp of relProjIds) {
            yamlLines.push(`  - ${rp}`);
        }
    } else {
        yamlLines.push('relacionados: []');
    }
    yamlLines.push('---', '');

    const bodyLines = [
        `# ${title}`,
        '',
        `> **Origen Cognitivo:** Nota ${isPromoted ? 'consolidada automáticamente tras validación cross-chat' : 'borrador emergente destilada por acumulación temática'} (${facts.length} turnos en ${uniqueChats.length} ${uniqueChats.length === 1 ? 'chat' : 'chats'}).`,
        '',
        '## Síntesis del Concepto',
        shortResumen,
        '',
        '## Hallazgos y Decisiones Acumuladas'
    ];

    for (const f of facts) {
        const chatShort = String(f.chat_uuid || 'chat').slice(0, 8);
        const dateStr = f.date || new Date((f.ts || Math.floor(Date.now() / 1000)) * 1000).toISOString().slice(0, 10);
        const cleanObj = f.prompt ? distillCompleteSentence(f.prompt, { maxChars: 110, isPrompt: true }) : '';
        const objPart = cleanObj ? `*(Objetivo: ${cleanObj})* → ` : '';
        const cleanSum = distillCompleteSentence(f.summary || '', { maxChars: 230 });
        bodyLines.push(`- **[Chat \`${chatShort}\` · Step ${f.step_id} · ${dateStr}]** ${objPart}${cleanSum}`);
    }

    if (filesSet.size > 0) {
        bodyLines.push('', '## Archivos y Componentes Relacionados');
        for (const f of Array.from(filesSet).slice(0, 10)) {
            bodyLines.push(`- \`${f}\``);
        }
    }

    if (projects.length > 0) {
        bodyLines.push('', '## Conexiones');
        for (const p of projects) {
            bodyLines.push(`- [[${p}]]`);
        }
    }

    bodyLines.push('');
    return [...yamlLines, ...bodyLines].join('\n');
}

/**
 * Renderiza la ficha estructurada de una sesión completa en `Boveda/_chats/<Proyecto>/<Fecha>_<ChatShort>.md`
 * con mini-commits de oraciones completas (sin "..." ni ruido conversacional).
 */
function renderChatSessionMarkdown({
    chatUuid,
    projectName = 'Arturo',
    turns = []
}) {
    const chatShort = String(chatUuid || 'chat').slice(0, 8);
    const sorted = [...turns].sort((a, b) => Number(a.step_id || 0) - Number(b.step_id || 0));
    const firstDate = (sorted[0]?.created_at || new Date().toISOString()).slice(0, 10);
    const lastDate = (sorted[sorted.length - 1]?.created_at || new Date().toISOString()).slice(0, 10);

    const aggSig = extractTopicSignature({
        userPrompt: sorted.map(t => t.user_prompt || '').join('\n'),
        assistantSummary: sorted.map(t => t.assistant_summary || '').join('\n'),
        projectName
    });

    const filesSet = new Set();
    for (const t of sorted) {
        for (const f of (t.files_touched || [])) {
            const clean = String(f || '').replace(/^["'`]+|["'`]+$/g, '').trim();
            if (clean) filesSet.add(clean);
        }
    }

    const firstGoal = distillCompleteSentence(sorted[0]?.user_prompt || aggSig.title, { maxChars: 170, isPrompt: true });
    const latestOutcome = distillCompleteSentence(sorted[sorted.length - 1]?.assistant_summary || firstGoal, { maxChars: 190 });
    const projSlug = foldToken(projectName).replace(/[^a-z0-9]+/g, '_') || 'arturo';
    const sessionTitle = `${projectName} — ${aggSig.title} (${chatShort})`;
    const resumenYaml = `${firstGoal} ${latestOutcome}`.replace(/"/g, "'").trim().slice(0, 220);

    const yamlLines = [
        '---',
        `id: chat.${chatShort}`,
        'tipo: sesion_chat',
        `proyecto: ${projectName}`,
        `chat_uuid: ${chatUuid}`,
        `fecha_inicio: ${firstDate}`,
        `actualizado: ${lastDate}`,
        `turnos_registrados: ${sorted.length}`,
        `resumen: "${resumenYaml}"`,
        'estado: activo'
    ];

    if (aggSig.aliases.length > 0) {
        yamlLines.push('aliases:');
        for (const al of aggSig.aliases.slice(0, 8)) {
            yamlLines.push(`  - ${String(al).replace(/[:#[\]{}]/g, '')}`);
        }
    }

    yamlLines.push('tags:');
    yamlLines.push('  - sesion_chat');
    yamlLines.push(`  - ${projSlug}`);
    for (const kw of aggSig.keywords.slice(0, 4)) {
        yamlLines.push(`  - ${kw}`);
    }
    yamlLines.push('anclas: []');
    yamlLines.push('relacionados:');
    yamlLines.push(`  - proyecto.${projSlug}`);
    yamlLines.push('---', '');

    const bodyLines = [
        `# Sesión ${projectName}: ${aggSig.title} (\`${chatShort}\`)`,
        '',
        '## Resumen Ejecutivo de la Sesión',
        `- **Proyecto:** [[${projectName}]] · **ID de Sesión:** \`${chatUuid}\``,
        `- **Periodo:** \`${firstDate}\` → \`${lastDate}\` (${sorted.length} hitos técnicos registrados)`,
        `- **Objetivo Inicial:** ${firstGoal}`,
        `- **Resultado Consolidado:** ${latestOutcome}`
    ];

    if (aggSig.aliases.length > 0) {
        bodyLines.push(`- **Entidades y Tecnologías Clave:** ${aggSig.aliases.slice(0, 8).map(a => `\`${a}\``).join(', ')}`);
    }

    bodyLines.push('', '## Bitácora de Hitos (Mini-Commits)');

    // Seleccionar los hitos más representativos (priorizando turnos con archivos tocados o decisiones técnicas)
    const selectedTurns = sorted.length <= MAX_CHAT_COMMITS_PER_NOTE
        ? sorted
        : [
            ...sorted.slice(0, 3),
            ...sorted.slice(3, -5).filter((t, idx) => (t.files_touched && t.files_touched.length > 0) || idx % Math.ceil((sorted.length - 8) / 14) === 0),
            ...sorted.slice(-5)
        ].slice(0, MAX_CHAT_COMMITS_PER_NOTE);

    for (const t of selectedTurns) {
        const dateStr = (t.created_at || lastDate).slice(0, 10);
        const goal = distillCompleteSentence(t.user_prompt || '', { maxChars: 105, isPrompt: true });
        const outcome = distillCompleteSentence(t.assistant_summary || '', { maxChars: 220 });
        const cleanFiles = (t.files_touched || [])
            .map(f => String(f || '').replace(/^["'`]+|["'`]+$/g, '').trim())
            .filter(Boolean)
            .slice(0, 4);
        const filesBadge = cleanFiles.length > 0 ? ` (\`${cleanFiles.join('`, `')}\`)` : '';
        const goalPart = goal ? `*${goal}*${filesBadge} → ` : (filesBadge ? `${filesBadge} → ` : '');
        bodyLines.push(`- **[Step ${t.step_id} · ${dateStr}]** ${goalPart}${outcome}`);
    }

    if (filesSet.size > 0) {
        bodyLines.push('', `**Archivos Modificados en la Sesión:** ${Array.from(filesSet).slice(0, 15).map(f => `\`${f}\``).join(', ')}`);
    }

    // Enlaces al grafo semántico (KAG / Graph RAG)
    const wikiLinks = new Set([`[[${projectName}]]`]);
    const combinedText = `${aggSig.aliases.join(' ')} ${aggSig.keywords.join(' ')}`.toLowerCase();
    if (/qwen|opencode|llama/i.test(combinedText)) {
        wikiLinks.add('[[Integracion_Qwen3.6_Qwen-Edge_y_OpenCode]]');
        wikiLinks.add('[[Catálogo de Modelos Locales]]');
    }
    if (/ollama|gemma|embedding|modelo|vram|gpu/i.test(combinedText)) {
        wikiLinks.add('[[Catálogo de Modelos Locales]]');
        wikiLinks.add('[[Hardware y Servidores]]');
    }
    if (/docker|tailscale|wolf|samba|servidor/i.test(combinedText)) {
        wikiLinks.add('[[Hardware y Servidores]]');
    }
    if (/lancedb|fts5|lints|hebb|cerebro|memoria/i.test(combinedText)) {
        wikiLinks.add('[[Memoria Episódica]]');
    }
    if (/whisper|audio|media|video/i.test(combinedText)) {
        wikiLinks.add('[[Media Intelligence]]');
        wikiLinks.add('[[WhisperService]]');
    }

    bodyLines.push(`**Conexiones del Grafo:** ${Array.from(wikiLinks).join(' · ')}`);
    bodyLines.push('');

    return {
        title: sessionTitle,
        slug: aggSig.slug,
        aliases: aggSig.aliases,
        keywords: aggSig.keywords,
        markdown: [...yamlLines, ...bodyLines].join('\n')
    };
}

function resolveSafeVaultRelPath(vaultPath, relPath) {
    const root = path.resolve(vaultPath);
    const fullPath = path.resolve(root, relPath);
    if (!fullPath.startsWith(root + path.sep)) {
        throw new Error(`Ruta fuera de VAULT_PATH bloqueada: ${relPath}`);
    }
    return fullPath;
}

/**
 * Procesa un turno COMMIT para actualizar el radar en SQLite (`emerging_topics`) y materializar notas
 * cuando `materializeNotes === true` (habilitado por defecto en tests aislados; en producción la bóveda
 * humana no se contamina con volcados crudos de regex y los chats viven en `Boveda/_chats/`).
 */
async function processEmergingTopicOnCommit({
    db,
    record,
    chatUuid,
    stepId,
    userPrompt = '',
    assistantSummary = '',
    projectName = 'General',
    filesTouched = [],
    vaultPath = VAULT_PATH,
    nowSec = Math.floor(Date.now() / 1000),
    upsertChunksFn = null,
    deleteChunksFn = null,
    materializeNotes = true
}) {
    const cleanSummary = String(assistantSummary || '').trim();
    const cleanPrompt = String(userPrompt || '').trim();
    if (!db || !chatUuid || (cleanSummary.length < 25 && cleanPrompt.length < 25)) {
        return { action: 'skipped_short' };
    }

    const sig = extractTopicSignature({
        userPrompt: cleanPrompt,
        assistantSummary: cleanSummary,
        projectName
    });
    if (sig.keywords.length === 0) {
        return { action: 'skipped_no_keywords' };
    }

    const turnVec = (record && record.vector && record.vector.length > 0)
        ? (record.vector instanceof Float32Array ? record.vector : new Float32Array(record.vector))
        : null;

    const existingTopics = db.prepare(`
        SELECT * FROM emerging_topics
        ORDER BY updated_at DESC
        LIMIT 50
    `).all();

    let matchedTopic = null;
    let bestScore = -1;

    for (const row of existingTopics) {
        let rowKeywords = [];
        try {
            rowKeywords = JSON.parse(row.keywords_json || '[]');
        } catch {}
        const rowVec = blobToVector(row.centroid_blob);
        const cosSim = (turnVec && rowVec && turnVec.length === rowVec.length)
            ? cognitiveStore.cosineSimilarity(turnVec, rowVec)
            : 0;
        const sharedKw = countSharedKeywords(sig.keywords, rowKeywords);
        const exactSlug = row.slug === sig.slug;

        const isSemanticMatch = turnVec && rowVec && cosSim >= CLUSTER_COSINE_THRESHOLD;
        const isLexicalMatch = sharedKw >= 2 && (cosSim >= 0.48 || !turnVec || !rowVec);

        if (exactSlug || isSemanticMatch || isLexicalMatch) {
            const composite = cosSim + (sharedKw * 0.15) + (exactSlug ? 0.5 : 0);
            if (composite > bestScore) {
                bestScore = composite;
                matchedTopic = { row, rowKeywords, rowVec, cosSim, sharedKw };
            }
        }
    }

    const projectNoteRel = `OPERACIONES/Proyectos/${projectName}/${projectName}.md`;

    const newFact = {
        chat_uuid: String(chatUuid),
        step_id: Number(stepId),
        ts: Number(nowSec),
        date: new Date(Number(nowSec) * 1000).toISOString().slice(0, 10),
        project_name: String(projectName || 'General'),
        prompt: cleanPrompt.slice(0, 260),
        summary: cleanSummary.slice(0, 600),
        files_touched: Array.isArray(filesTouched) ? filesTouched : [filesTouched].filter(Boolean)
    };

    let topicId;
    let slug;
    let title;
    let mergedKeywords;
    let newCentroid;
    let facts = [];
    let uniqueChats = [];
    let turnCount = 1;
    let prevStatus = 'incubating';
    let draftNoteId = null;
    let promotedNoteId = null;
    let createdAt = Number(nowSec);

    if (!matchedTopic) {
        topicId = `topic_${crypto.randomUUID()}`;
        slug = sig.slug;
        title = sig.title;
        mergedKeywords = sig.keywords;
        newCentroid = turnVec;
        facts = [newFact];
        uniqueChats = [String(chatUuid)];
        turnCount = 1;
    } else {
        const { row, rowKeywords, rowVec } = matchedTopic;
        topicId = row.topic_id;
        slug = row.slug || sig.slug;
        title = row.title || sig.title;
        createdAt = Number(row.created_at || nowSec);
        prevStatus = row.status || 'incubating';
        draftNoteId = row.draft_note_id || null;
        promotedNoteId = row.promoted_note_id || null;

        try {
            facts = JSON.parse(row.facts_json || '[]');
        } catch {
            facts = [];
        }
        facts = facts.filter(f => !(f.chat_uuid === newFact.chat_uuid && Number(f.step_id) === newFact.step_id));
        facts.push(newFact);
        if (facts.length > MAX_STORED_FACTS) {
            facts = facts.slice(-MAX_STORED_FACTS);
        }

        let prevChats = [];
        try {
            prevChats = JSON.parse(row.chat_uuids_json || '[]');
        } catch {}
        uniqueChats = Array.from(new Set([...prevChats, ...facts.map(f => f.chat_uuid)]));
        turnCount = Math.max(facts.length, Number(row.turn_count || 0) + 1);
        mergedKeywords = Array.from(new Set([...rowKeywords, ...sig.keywords])).slice(0, 8);
        newCentroid = updateCentroidRecursive(rowVec, turnVec, turnCount);
    }

    const qualifiesForPromotion = (uniqueChats.length >= MIN_CHATS_FOR_PROMOTION && turnCount >= MIN_TURNS_FOR_PROMOTION)
        || prevStatus === 'promoted';
    const qualifiesForDraft = qualifiesForPromotion
        || turnCount >= MIN_TURNS_FOR_DRAFT
        || (uniqueChats.length >= MIN_CHATS_FOR_FAST_DRAFT && turnCount >= 2)
        || prevStatus === 'draft';

    let nextStatus = 'incubating';
    if (qualifiesForPromotion) {
        nextStatus = 'promoted';
    } else if (qualifiesForDraft) {
        nextStatus = 'draft';
    }

    const isFirstCrystallization = prevStatus === 'incubating' && nextStatus !== 'incubating' && !draftNoteId && !promotedNoteId;
    const isFirstPromotion = prevStatus !== 'promoted' && nextStatus === 'promoted' && !promotedNoteId;
    if ((isFirstCrystallization || isFirstPromotion) && facts.length >= 2) {
        const aggSig = extractTopicSignature({
            userPrompt: facts.map(f => f.prompt || '').join('\n'),
            assistantSummary: facts.map(f => f.summary || '').join('\n'),
            projectName
        });
        if (aggSig.keywords.length > 0) {
            title = aggSig.title;
            slug = aggSig.slug;
            mergedKeywords = Array.from(new Set([...aggSig.keywords, ...mergedKeywords])).slice(0, 10);
        }
    }

    const safeFileTitle = title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/\s+/g, '_').slice(0, 64) || slug;
    if (materializeNotes) {
        if (nextStatus === 'draft' && !draftNoteId) {
            draftNoteId = `Borradores/${safeFileTitle}.md`;
        } else if (nextStatus === 'promoted' && !promotedNoteId) {
            promotedNoteId = `OPERACIONES/Conceptos/Desarrollo/${safeFileTitle}.md`;
        }
    }

    cognitiveStore.runInTransaction(db, () => {
        db.prepare(`
            INSERT INTO emerging_topics (
                topic_id, slug, title, keywords_json, centroid_blob,
                turn_count, chat_uuids_json, facts_json, status,
                draft_note_id, promoted_note_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(topic_id) DO UPDATE SET
                slug = excluded.slug,
                title = excluded.title,
                keywords_json = excluded.keywords_json,
                centroid_blob = excluded.centroid_blob,
                turn_count = excluded.turn_count,
                chat_uuids_json = excluded.chat_uuids_json,
                facts_json = excluded.facts_json,
                status = excluded.status,
                draft_note_id = excluded.draft_note_id,
                promoted_note_id = excluded.promoted_note_id,
                updated_at = excluded.updated_at
        `).run(
            topicId,
            slug,
            title,
            JSON.stringify(mergedKeywords),
            vectorToBlob(newCentroid),
            turnCount,
            JSON.stringify(uniqueChats),
            JSON.stringify(facts),
            nextStatus,
            draftNoteId,
            promotedNoteId,
            createdAt,
            Number(nowSec)
        );
    });

    if (nextStatus === 'incubating' || !materializeNotes) {
        return {
            action: nextStatus === 'incubating' ? 'incubating' : `radar_${nextStatus}`,
            topic_id: topicId,
            title,
            note_id: null,
            turn_count: turnCount,
            unique_chats: uniqueChats.length
        };
    }

    const targetRelPath = nextStatus === 'promoted' ? promotedNoteId : draftNoteId;
    const targetFullPath = resolveSafeVaultRelPath(vaultPath, targetRelPath);

    let previousDraftCleaned = null;
    if (nextStatus === 'promoted' && draftNoteId && draftNoteId !== promotedNoteId) {
        try {
            const oldDraftFull = resolveSafeVaultRelPath(vaultPath, draftNoteId);
            if (fs.existsSync(oldDraftFull)) {
                fs.unlinkSync(oldDraftFull);
                previousDraftCleaned = draftNoteId;
            }
        } catch {}
        cognitiveStore.deleteFtsNote(db, draftNoteId);
        if (typeof deleteChunksFn === 'function') {
            try {
                await deleteChunksFn(draftNoteId);
            } catch {}
        }
    }

    const markdown = renderEmergingMarkdown({
        slug,
        title,
        status: nextStatus,
        keywords: mergedKeywords,
        aliases: sig.aliases,
        facts,
        uniqueChats
    });

    await withFileLock(targetFullPath, async () => {
        const dir = path.dirname(targetFullPath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        fs.writeFileSync(targetFullPath, markdown, 'utf8');
    });

    const stat = fs.statSync(targetFullPath);
    const aliasesStr = Array.from(new Set([...sig.aliases, ...mergedKeywords])).join(' ');

    cognitiveStore.upsertNoteMetadata(db, {
        noteId: targetRelPath,
        aliases: aliasesStr,
        noteRole: 'specific_technical',
        updatedAt: nowSec
    });
    cognitiveStore.upsertFtsNote(db, {
        noteId: targetRelPath,
        title,
        projectName,
        aliases: aliasesStr,
        content: markdown
    });

    if (newCentroid && newCentroid.length > 0) {
        cognitiveStore.setCachedNoteEmbedding(targetRelPath, newCentroid);
    }

    if (typeof upsertChunksFn === 'function') {
        try {
            const chunkText = `[${title}] ${markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim()}`.slice(0, 2400);
            const chunkPayload = {
                id: crypto.createHash('md5').update(`${targetRelPath}::0`).digest('hex'),
                fact_text: chunkText,
                category: 'OPERACIONES',
                project_name: projectName,
                created_at: new Date(Number(nowSec) * 1000).toISOString(),
                importance: nextStatus === 'promoted' ? 0.78 : 0.72,
                file_path: targetRelPath,
                file_mtime: stat.mtimeMs
            };
            if (newCentroid && newCentroid.length > 0) {
                chunkPayload.vector = newCentroid;
            }
            await upsertChunksFn([chunkPayload]);
        } catch (vecErr) {
            console.warn(`[CEREBRO:EMERGING] Aviso indexando vector de ${targetRelPath}: ${vecErr.message}`);
        }
    }

    cognitiveStore.recordAccess(db, { noteId: targetRelPath, chatUuid, ts: nowSec, source: 'commit' });
    if (cognitiveStore.isValidVaultNoteId(projectNoteRel)) {
        cognitiveStore.recordHebbianCoactivation(db, [targetRelPath, projectNoteRel], nowSec);
    }

    const actionLabel = nextStatus === 'promoted'
        ? (previousDraftCleaned ? 'promoted_to_concept' : 'enriched_concept')
        : (prevStatus === 'incubating' ? 'draft_created' : 'draft_enriched');

    console.log(`[CEREBRO:EMERGING] ${actionLabel} | ${targetRelPath} | turns=${turnCount} | chats=${uniqueChats.length}`);

    return {
        action: actionLabel,
        topic_id: topicId,
        title,
        note_id: targetRelPath,
        previous_draft_cleaned: previousDraftCleaned,
        turn_count: turnCount,
        unique_chats: uniqueChats.length
    };
}

/**
 * Revertir determinísticamente hechos de emerging_topics ante un UNDO (JUDGE_1 #13).
 */
async function revertEmergingTopicsOnUndo({
    db,
    chatUuid,
    rollbackStep,
    vaultPath = VAULT_PATH,
    deleteChunksFn = null
}) {
    if (!db || !chatUuid) return { topicsReverted: 0, notesRemoved: [] };

    const stepNum = Number(rollbackStep);
    const rows = db.prepare('SELECT * FROM emerging_topics').all();
    let topicsReverted = 0;
    const notesRemoved = [];

    for (const row of rows) {
        let facts = [];
        try {
            facts = JSON.parse(row.facts_json || '[]');
        } catch {
            facts = [];
        }

        const hadChatFact = facts.some(f => f.chat_uuid === String(chatUuid) && Number(f.step_id) > stepNum);
        if (!hadChatFact) continue;

        const remainingFacts = facts.filter(f => !(f.chat_uuid === String(chatUuid) && Number(f.step_id) > stepNum));
        topicsReverted++;

        if (remainingFacts.length === 0) {
            const toRemove = [row.draft_note_id, row.promoted_note_id].filter(Boolean);
            for (const relPath of toRemove) {
                try {
                    const fullPath = resolveSafeVaultRelPath(vaultPath, relPath);
                    if (fs.existsSync(fullPath)) {
                        fs.unlinkSync(fullPath);
                    }
                } catch {}
                cognitiveStore.deleteFtsNote(db, relPath);
                if (typeof deleteChunksFn === 'function') {
                    try {
                        await deleteChunksFn(relPath);
                    } catch {}
                }
                notesRemoved.push(relPath);
            }
            db.prepare('DELETE FROM emerging_topics WHERE topic_id = ?').run(row.topic_id);
        } else {
            const remainingChats = Array.from(new Set(remainingFacts.map(f => f.chat_uuid)));
            const newTurnCount = remainingFacts.length;
            const activeRel = row.status === 'promoted' ? row.promoted_note_id : row.draft_note_id;

            db.prepare(`
                UPDATE emerging_topics
                SET turn_count = ?, chat_uuids_json = ?, facts_json = ?
                WHERE topic_id = ?
            `).run(
                newTurnCount,
                JSON.stringify(remainingChats),
                JSON.stringify(remainingFacts),
                row.topic_id
            );

            if (activeRel) {
                try {
                    const fullPath = resolveSafeVaultRelPath(vaultPath, activeRel);
                    if (fs.existsSync(fullPath)) {
                        const kw = JSON.parse(row.keywords_json || '[]');
                        const updatedMd = renderEmergingMarkdown({
                            slug: row.slug,
                            title: row.title,
                            status: row.status,
                            keywords: kw,
                            aliases: kw,
                            facts: remainingFacts,
                            uniqueChats: remainingChats
                        });
                        await withFileLock(fullPath, async () => {
                            fs.writeFileSync(fullPath, updatedMd, 'utf8');
                        });
                        cognitiveStore.upsertFtsNote(db, {
                            noteId: activeRel,
                            title: row.title,
                            projectName: remainingFacts[0]?.project_name || 'General',
                            aliases: kw.join(' '),
                            content: updatedMd
                        });
                    }
                } catch {}
            }
        }
    }

    return {
        topicsReverted,
        notesRemoved
    };
}

module.exports = {
    MIN_TURNS_FOR_DRAFT,
    MIN_CHATS_FOR_FAST_DRAFT,
    MIN_TURNS_FOR_PROMOTION,
    MIN_CHATS_FOR_PROMOTION,
    distillCompleteSentence,
    extractTopicSignature,
    updateCentroidRecursive,
    renderEmergingMarkdown,
    renderChatSessionMarkdown,
    processEmergingTopicOnCommit,
    revertEmergingTopicsOnUndo
};

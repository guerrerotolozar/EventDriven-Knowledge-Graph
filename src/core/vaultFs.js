/**
 * src/core/vaultFs.js
 *
 * Módulo centralizado de sistema de archivos para la Bóveda Markdown:
 * - Bootstrap seguro de estructura (NUCLEO, OPERACIONES, VIDA, Media)
 * - Lectura recursiva con exclusión estricta (BotTrading, Boveda anidada, etc.)
 * - Utilidades compartidas de hashing, partición frontmatter/cuerpo/auto:begin y sellado v2
 * - Mutex en memoria por ruta de archivo para escrituras concurrentes sin pérdida de actualizaciones
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { VAULT_PATH, IGNORED_VAULT_DIRS } = require('./env');

const fileLocks = new Map();

const DEFAULT_INDEX_MD = `---
tipo: indice
fecha_actualizacion: ${new Date().toISOString().split('T')[0]}
descripcion: Índice Maestro del Segundo Cerebro (Dataview)
---

# 🧠 Segundo Cerebro — Event-Driven Knowledge Graph

---

## 🔴 NUCLEO — Directrices y Arquitectura del Agente

\`\`\`dataview
TABLE descripcion AS "Descripción", fecha_actualizacion AS "Actualizado"
FROM "NUCLEO"
SORT file.name ASC
\`\`\`

---

## 🟢 OPERACIONES — Proyectos y Bitácoras Deterministas

\`\`\`dataview
TABLE descripcion AS "Descripción", fecha_actualizacion AS "Último Turno"
FROM "OPERACIONES"
SORT file.mtime DESC
\`\`\`

---

## 🔵 VIDA — Metas y Contexto Personal

\`\`\`dataview
TABLE descripcion AS "Descripción"
FROM "VIDA"
SORT file.mtime DESC
\`\`\`

---

## 🎬 MEDIA — Inspiración e Ideas (Reels / Videos)

\`\`\`dataview
TABLE fuente_original AS "Autor", tags AS "Categorías"
FROM "Media"
SORT file.mtime DESC
\`\`\`
`;

const DEFAULT_NUCLEO_MD = `---
tipo: nucleo
fecha_actualizacion: ${new Date().toISOString().split('T')[0]}
descripcion: Reglas operativas base y protocolo de memoria determinista
---

# Directrices Operativas del Agente

1. **Estado Determinista:** Cada turno relevante se registra con su \`step_id\` y \`chat_uuid\`.
2. **Soporte de Undo:** Cualquier reversión de pasos elimina determinísticamente los hechos posteriores al \`rollback_step\`.
3. **Cero Alucinación en Base de Datos:** Los vectores se calculan algebraicamente mediante embeddings locales sin usar un LLM intermedio para mutar el estado.
`;

/**
 * Ejecuta una función asíncrona serializada por ruta de archivo para evitar condiciones de carrera.
 */
async function withFileLock(filePath, asyncFn) {
    const key = path.resolve(String(filePath));
    const prev = fileLocks.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => asyncFn());
    fileLocks.set(key, run);
    try {
        return await run;
    } finally {
        if (fileLocks.get(key) === run) {
            fileLocks.delete(key);
        }
    }
}

/**
 * Inicializa la bóveda del usuario si no existe.
 */
function ensureVaultStructure(vaultDir = VAULT_PATH) {
    let created = false;
    const subdirs = ['NUCLEO', 'OPERACIONES', 'VIDA', 'Media'];

    if (!fs.existsSync(vaultDir)) {
        fs.mkdirSync(vaultDir, { recursive: true });
        created = true;
    }

    for (const dir of subdirs) {
        const fullDir = path.join(vaultDir, dir);
        if (!fs.existsSync(fullDir)) {
            fs.mkdirSync(fullDir, { recursive: true });
        }
    }

    const indexPath = path.join(vaultDir, '000 - Índice Maestro.md');
    if (created && !fs.existsSync(indexPath)) {
        fs.writeFileSync(indexPath, DEFAULT_INDEX_MD, 'utf8');
        const nucleoSeed = path.join(vaultDir, 'NUCLEO', '01_Directrices_Agente.md');
        if (!fs.existsSync(nucleoSeed)) {
            fs.writeFileSync(nucleoSeed, DEFAULT_NUCLEO_MD, 'utf8');
        }
        console.log(`[VAULT_BOOTSTRAP] ✨ Nueva bóveda generada automáticamente en: ${vaultDir}`);
    }

    return { vaultDir, created };
}

/**
 * Determina la categoría del esquema según la ruta relativa en la bóveda.
 */
function inferCategoryFromPath(relativePath) {
    const normalized = relativePath.replace(/\\/g, '/');
    const topFolder = normalized.split('/')[0].toUpperCase();

    if (topFolder === 'MEDIA') return 'MEDIA_INSPIRATION';
    if (topFolder === 'NUCLEO' || topFolder === 'NÚCLEO') return 'NUCLEO';
    if (topFolder === 'VIDA') return 'VIDA';
    return 'OPERACIONES';
}

/**
 * Lee recursivamente todas las notas .md del vault aplicando la lista negra de directorios.
 */
function leerVaultRecursivo(dir = VAULT_PATH, rootDir = VAULT_PATH, lazyContent = false) {
    if (dir === rootDir) {
        ensureVaultStructure(rootDir);
    }
    const resultados = [];

    let entries = [];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
        console.warn(`[VAULT_READER] No se pudo leer directorio ${dir}: ${err.message}`);
        return resultados;
    }

    for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        if (IGNORED_VAULT_DIRS.includes(entry.name)) continue;

        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
            resultados.push(...leerVaultRecursivo(fullPath, rootDir, lazyContent));
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
            if (entry.name.includes('Bitacora_Ordenes_OasisStore') || entry.name.includes('Mapa_Directorios_y_Espacio_Servidor')) continue;
            try {
                const stats = fs.statSync(fullPath);
                const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');
                const contenido = lazyContent ? null : fs.readFileSync(fullPath, 'utf8');

                resultados.push({
                    ruta: relPath,
                    fullPath,
                    nombre: path.basename(fullPath, '.md'),
                    contenido,
                    mtimeMs: Math.floor(stats.mtimeMs),
                    size: Number(stats.size || 0),
                    createdIso: new Date(stats.mtimeMs).toISOString(),
                    category: inferCategoryFromPath(relPath)
                });
            } catch {
                // Ignorar archivos bloqueados temporalmente
            }
        }
    }

    return resultados;
}

/**
 * Hash corto determinista del cuerpo Markdown (curaduría v2).
 */
function calcularHashCuerpo(body) {
    const norm = String(body || '').replace(/\r\n/g, '\n').trim();
    return crypto.createHash('sha256').update(norm, 'utf8').digest('hex').slice(0, 8);
}

/**
 * Extrae frontmatter, cuerpo y bloque auto:begin/end de una nota.
 */
function separarPartesNota(raw) {
    let frontmatter = '';
    let resto = String(raw || '');

    const fmMatch = resto.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
    if (fmMatch) {
        frontmatter = fmMatch[0].trim();
        resto = resto.slice(fmMatch[0].length);
    }

    let autoBlock = '';
    const autoMatch = resto.match(/<!-- auto:begin -->[\s\S]*?<!-- auto:end -->/);
    if (autoMatch) {
        autoBlock = autoMatch[0].trim();
        resto = resto.replace(autoMatch[0], '');
    }

    return {
        frontmatter,
        body: resto.trim(),
        autoBlock
    };
}

/**
 * Estampa el sello `curaduria: v2:<hash8>` dentro de `<!-- auto:begin --> ... <!-- auto:end -->`
 * sin alterar el YAML frontmatter ni el cuerpo de la nota.
 */
function estamparSelloEnAutoBlock(raw) {
    const { frontmatter, body, autoBlock } = separarPartesNota(raw);
    const bodyHash = calcularHashCuerpo(body);
    const fechaHoy = new Date().toISOString().slice(0, 10);
    const selloTag = `curaduria: v2:${bodyHash}`;

    let nuevoAuto = autoBlock;
    if (!nuevoAuto) {
        nuevoAuto = `<!-- auto:begin -->\n## Estado verificado\nverificado: ${fechaHoy} | contrato: v2 | tipo: herramienta | ${selloTag}\n<!-- auto:end -->`;
    } else if (/curaduria:\s*v2:[a-f0-9]{8}/.test(nuevoAuto)) {
        nuevoAuto = nuevoAuto.replace(/curaduria:\s*v2:[a-f0-9]{8}/, selloTag);
    } else if (/^verificado:.*$/m.test(nuevoAuto)) {
        nuevoAuto = nuevoAuto.replace(/^verificado:.*$/m, (line) => `${line.trim()} | ${selloTag}`);
    } else {
        nuevoAuto = nuevoAuto.replace(/<!-- auto:end -->/, `${selloTag}\n<!-- auto:end -->`);
    }

    return [frontmatter, body, nuevoAuto].filter(Boolean).join('\n\n') + '\n';
}

module.exports = {
    withFileLock,
    ensureVaultStructure,
    inferCategoryFromPath,
    leerVaultRecursivo,
    calcularHashCuerpo,
    separarPartesNota,
    estamparSelloEnAutoBlock
};

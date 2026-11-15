/**
 * src/services/toolLifecycleService.js
 *
 * Motor Autónomo de Ciclo de Vida y Descubrimiento Ontológico de Herramientas:
 * - Clasificación en Máquina de Estados de 4 Fases:
 *     1. ACTIVE:  Binario existe en host + Ficha .md existe en la Bóveda.
 *     2. ORPHAN:  Binario existe en host + Ficha .md ausente/borrada (Auto-reconstrucción).
 *     3. GHOST:   Ficha .md existe + Binario desinstalado del host (Marcado como archivado).
 *     4. SILENT:  Exclusión voluntaria (listado en .cerebroignore o frontmatter 'ignorar: true').
 * - Filtro Ontológico Primero ("¿Qué es?"):
 *     En lugar de clasificar por interfaz (TUI vs CLI), analiza el propósito funcional,
 *     entradas, salidas y modelo operativo de la herramienta.
 * - Plasticidad Taxonómica:
 *     Ubica la herramienta en la categoría más afín o propone un nuevo arquetipo
 *     si la distancia semántica es genuinamente alta.
 * - Sello Determinista de Curaduría v2 (<!-- auto:begin --> ... <!-- auto:end -->).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');
const { VAULT_PATH, ROOT_DIR, OLLAMA_URL } = require('../config/env');
const { leerVaultRecursivo } = require('./vaultBootstrap');

const TOOLS_ROOT = path.join(VAULT_PATH, 'OPERACIONES', 'Herramientas');
const DEFAULT_MODEL = process.env.OLLAMA_DOC_MODEL || 'gemma4:12b-it-qat';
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

function cargarCerebroIgnore() {
    const ignorados = new Set();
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

function calcularHashCuerpo(body) {
    const norm = String(body || '').replace(/\r\n/g, '\n').trim();
    return crypto.createHash('sha256').update(norm, 'utf8').digest('hex').slice(0, 8);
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

/**
 * Descubre dinámicamente los binarios de usuario instalados en el host.
 * Compatible con ejecución en Linux (nativa) y en Windows (a través del mapa de servidor).
 */
function descubrirBinariosHost() {
    const binariosEncontrados = new Map(); // nombre -> { nombre, ruta, origen }
    const ignorados = cargarCerebroIgnore();

    if (process.platform !== 'win32') {
        // 1. Escaneo de directorios de binarios de usuario explícitos (0 primitivas de sistema base)
        const userDirs = [
            '/usr/local/bin',
            path.join(process.env.HOME || '/home/ronald', '.local', 'bin'),
            path.join(process.env.HOME || '/home/ronald', '.cargo', 'bin'),
            path.join(process.env.HOME || '/home/ronald', 'go', 'bin')
        ];

        for (const udir of userDirs) {
            if (fs.existsSync(udir)) {
                try {
                    for (const f of fs.readdirSync(udir)) {
                        const full = path.join(udir, f);
                        try {
                            const st = fs.statSync(full);
                            if (st.isFile() && (st.mode & 0o111)) {
                                const bname = path.basename(f);
                                if (!ignorados.has(bname.toLowerCase())) {
                                    binariosEncontrados.set(bname.toLowerCase(), {
                                        nombre: bname,
                                        ruta: full,
                                        origen: udir
                                    });
                                }
                            }
                        } catch {}
                    }
                } catch {}
            }
        }

        // 2. Módulos globales de Node / NPM
        try {
            const npmRoot = execSync('npm root -g 2>/dev/null', { encoding: 'utf8', timeout: 3000, windowsHide: true }).trim();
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

        // 3. Paquetes manuales de APT (filtrando librerías y componentes base)
        try {
            const aptOut = execSync('apt-mark showmanual 2>/dev/null', { encoding: 'utf8', timeout: 4000, windowsHide: true });
            const excludePrefixes = ['lib', 'python3-', 'ubuntu-', 'linux-', 'fonts-', 'gir1.2-'];
            for (const pkg of aptOut.split(/\r?\n/)) {
                const p = pkg.trim();
                if (!p || excludePrefixes.some(pref => p.startsWith(pref)) || p.endsWith('-data')) continue;
                if (ignorados.has(p.toLowerCase())) continue;
                try {
                    const which = execSync(`command -v ${p} 2>/dev/null`, { encoding: 'utf8', timeout: 1500, windowsHide: true }).trim();
                    if (which && !binariosEncontrados.has(p.toLowerCase())) {
                        binariosEncontrados.set(p.toLowerCase(), {
                            nombre: p,
                            ruta: which,
                            origen: 'apt-manual'
                        });
                    }
                } catch {}
            }
        } catch {}
    } else {
        // Modo Windows / Remoto: Inspecciona la sección de binarios de Mapa_Directorios_y_Espacio_Servidor.md
        const mapaPath = path.join(VAULT_PATH, 'OPERACIONES', 'Infraestructura', 'Mapa_Directorios_y_Espacio_Servidor.md');
        if (fs.existsSync(mapaPath)) {
            try {
                const content = fs.readFileSync(mapaPath, 'utf8');
                const binSecMatch = content.match(/### Binarios CLI Útiles Detectados en el Servidor[\s\S]*?(?=<!-- auto:end -->|$)/i);
                if (binSecMatch) {
                    const binContent = binSecMatch[0];
                    const regex = /\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*\[\[([^\]]+)\]\]/g;
                    for (const match of binContent.matchAll(regex)) {
                        const bname = path.basename(match[1].trim());
                        const ruta = match[2].trim();
                        if (!ignorados.has(bname.toLowerCase()) && ruta.startsWith('/')) {
                            binariosEncontrados.set(bname.toLowerCase(), {
                                nombre: bname,
                                ruta: ruta,
                                origen: 'servidor-mapa'
                            });
                        }
                    }
                }
            } catch {}
        }
    }

    return binariosEncontrados;
}

/**
 * Consulta a Ollama local para extraer la huella ontológica y redactar la ficha v2.
 */
async function inferirFichaOntologicaLocal(toolName, binPath, infoHelp = '') {
    const baseUrl = OLLAMA_URL.replace(/\/api\/(generate|embeddings|chat)\/?$/, '');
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
        const res = await fetch(`${baseUrl}/api/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: DEFAULT_MODEL,
                prompt: prompt,
                stream: false,
                options: {
                    temperature: 0.2,
                    num_ctx: 8192,
                    num_predict: 3000
                }
            })
        });

        if (res.ok) {
            const data = await res.json();
            return data.response;
        }
    } catch {}

    return null;
}

/**
 * Genera una plantilla base de alta calidad si Ollama no está disponible.
 */
function generarFichaFallback(toolName, binPath, infoHelp = '') {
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

    // 1. Identificar herramientas ACTIVE y ORPHAN (Binarios en host)
    for (const [key, bin] of binariosHost.entries()) {
        const canonical = ALIAS_BINARIOS[key] || key;
        if (ignorados.has(key) || ignorados.has(canonical.toLowerCase())) continue;

        if (notasMap.has(key) || notasMap.has(canonical.toLowerCase())) {
            // Estado: ACTIVE
            resultado.activas.push(bin.nombre);
        } else if (reconstruirHuerfanos) {
            // Estado: ORPHAN (Binario en host pero nota ausente/borrada) -> AUTO-RECONSTRUCCIÓN
            let infoHelp = '';
            if (process.platform !== 'win32') {
                try {
                    infoHelp = execSync(`${bin.ruta} --help 2>&1 | head -n 35`, { encoding: 'utf8', timeout: 2500, windowsHide: true });
                } catch {}
            }

            console.log(`[TOOL_LIFECYCLE] ⚠️ Detectada herramienta huérfana en el host: ${bin.nombre} (${bin.ruta}). Reconstruyendo ficha...`);

            let contenidoNota = await inferirFichaOntologicaLocal(bin.nombre, bin.ruta, infoHelp);
            let categoriaFinal = 'Consola y Control Manual';

            if (contenidoNota) {
                // Extraer categoría del JSON ontológico si vino
                const jsonMatch = contenidoNota.match(/```json\s*([\s\S]*?)\s*```/);
                if (jsonMatch) {
                    try {
                        const parsed = JSON.parse(jsonMatch[1]);
                        if (parsed.categoria_sugerida) {
                            const cat = parsed.categoria_sugerida.trim();
                            if (cat.includes('Script') || cat.includes('Utilidades')) categoriaFinal = 'Utilidades para Scripts';
                            else if (cat.includes('Motor') || cat.includes('Servicio')) categoriaFinal = 'Motores y Servicios';
                            else if (cat.includes('Lenguaje') || cat.includes('Libreria')) categoriaFinal = 'Lenguajes y Librerias';
                            else if (!cat.includes('|')) categoriaFinal = cat; // Plasticidad taxonómica (nuevo arquetipo)
                        }
                    } catch {}
                }
                // Limpiar respuesta para dejar solo el Markdown
                contenidoNota = contenidoNota.replace(/^[\s\S]*?PARTE 2:[^\n]*\n?/i, '')
                                             .replace(/```json[\s\S]*?```/g, '')
                                             .trim();
            }

            if (!contenidoNota || !contenidoNota.includes('## Definicion')) {
                contenidoNota = generarFichaFallback(bin.nombre, bin.ruta, infoHelp);
            }

            // Limpiar posible envoltura de código en el frontmatter (ej. ```yaml ... ```)
            contenidoNota = contenidoNota.replace(/^---\r?\n\s*```(?:yaml)?\r?\n([\s\S]*?)\r?\n```\s*\r?\n/m, '---\n$1\n---\n');
            if (!contenidoNota.startsWith('---')) {
                contenidoNota = contenidoNota.replace(/^```(?:yaml)?\r?\n([\s\S]*?)\r?\n```\s*\r?\n?/m, '---\n$1\n---\n\n');
            }

            // Estampar sello determinista de curaduría v2
            const resto = contenidoNota.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
            const bodyHash = calcularHashCuerpo(resto);
            const autoBlock = `\n\n<!-- auto:begin -->\n## Estado verificado\nverificado: ${resultado.timestamp} | binario: ${bin.ruta} | estado: produccion | curaduria: v2:${bodyHash}\n<!-- auto:end -->\n`;
            contenidoNota = contenidoNota.trimEnd() + autoBlock;

            // Asegurar directorio destino (existente o nuevo arquetipo plástico)
            const targetDir = path.join(TOOLS_ROOT, categoriaFinal);
            if (!fs.existsSync(targetDir)) {
                fs.mkdirSync(targetDir, { recursive: true });
                console.log(`[TOOL_LIFECYCLE] 🌟 Nuevo Arquetipo Emergente creado: OPERACIONES/Herramientas/${categoriaFinal}`);
            }

            const safeName = path.basename(bin.nombre).replace(/\.md$/i, '').trim();
            const targetFile = path.join(targetDir, `${safeName}.md`);
            fs.writeFileSync(targetFile, contenidoNota, 'utf8');

            resultado.huerfanosReconstruidos.push({
                nombre: bin.nombre,
                ruta: bin.ruta,
                categoria: categoriaFinal,
                archivo: targetFile
            });
            console.log(`[TOOL_LIFECYCLE] ✅ Ficha reconstruida con éxito: ${targetFile} (curaduria: v2:${bodyHash})`);
        }
    }

    // 2. Identificar herramientas GHOST (Nota existe pero el binario fue desinstalado)
    for (const nota of notasBoveda) {
        const key = nota.nombre.toLowerCase();
        if (ignorados.has(key)) continue;

        // Solo evaluamos si tenemos una lista de binarios completa del host
        if (binariosHost.size > 0 && !binariosHost.has(key)) {
            // Verificar si el binario registrado ya no existe en el sistema
            if (nota.binarioRegistrado && process.platform !== 'win32' && !fs.existsSync(nota.binarioRegistrado)) {
                if (nota.estado !== 'archivado') {
                    let nuevoContenido = nota.raw.replace(/^estado:\s*\S+/m, 'estado: archivado');
                    if (nuevoContenido.includes('<!-- auto:begin -->')) {
                        nuevoContenido = nuevoContenido.replace(
                            /<!-- auto:begin -->([\s\S]*?)<!-- auto:end -->/,
                            `<!-- auto:begin -->\n## Estado verificado\nverificado: ${resultado.timestamp} | binario: ${nota.binarioRegistrado} (no encontrado) | estado: archivado\n<!-- auto:end -->`
                        );
                    }
                    fs.writeFileSync(nota.fullPath, nuevoContenido, 'utf8');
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
    cargarCerebroIgnore
};

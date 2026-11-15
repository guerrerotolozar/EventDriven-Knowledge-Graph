/**
 * src/scripts/documentarHerramientasLocal.js
 *
 * Motor Local de Auditoría Estructural y Documentación de Herramientas (0 Tokens Cloud / 100% Ollama Local):
 *
 * En lugar de medir calidad por "cantidad de líneas", aplica un Evaluador de Contrato Estructural
 * + Sello de Curaduría en la Zona de Máquina (`<!-- auto:begin --> ... <!-- auto:end -->`), sin tocar
 * ni contaminar el frontmatter YAML original:
 *
 * 1. Anatomía Técnica Verificada (`evaluarCalidadEstructural`):
 *    - Secciones de arquitectura presentes (Definición, Rol/Uso/Componentes, Operación/Comandos, Relaciones).
 *    - Densidad ejecutable: bloques de código no triviales (no un simple `btop` o `tmux a` de 1 línea)
 *      y/o tablas Markdown de parámetros/banderas/componentes (`| ... | ... |`).
 *    - Conectividad en el grafo: presencia de `[[Wikilinks]]` reales en el cuerpo.
 * 2. Sello Determinista en Zona de Máquina (`curaduria: v2:<hash8>` dentro de `<!-- auto:begin -->`):
 *    - No altera el YAML frontmatter ni entra en los embeddings de LanceDB.
 *    - Si una nota cumple la anatomía técnica (o ya fue curada) se sella con el hash corto de su cuerpo
 *      para saber con certeza que ya está bien hecha, sin importar si mide 40 o 120 líneas.
 *
 * Uso (desde ~/ARTURO o ~/ARTURO/Cerebro):
 *   npm run doc-tools -- --audit
 *   npm run doc-tools -- --tool "jq"
 *   npm run doc-tools -- --all-pending [--model gemma4:12b-it-qat]
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');
const { VAULT_PATH, OLLAMA_URL } = require('../config/env');

const TOOLS_ROOT = path.join(VAULT_PATH, 'OPERACIONES', 'Herramientas');
const DEFAULT_MODEL = process.env.OLLAMA_DOC_MODEL || 'gemma4:12b-it-qat';

const SERVER_ROOTS = [
    { label: '@api', dir: process.platform === 'win32' ? 'Z:/API/src' : '/home/ronald/ARTURO/API/src' },
    { label: '@cerebro', dir: process.platform === 'win32' ? 'Z:/Cerebro/src' : '/home/ronald/ARTURO/Cerebro/src' },
    { label: '@scripts', dir: process.platform === 'win32' ? 'Z:/scripts' : '/home/ronald/ARTURO/scripts' },
    { label: '@servidor', dir: process.platform === 'win32' ? 'Z:/' : '/home/ronald/ARTURO', topOnly: true }
];

const SEARCH_TERMS_OVERRIDES = {
    'bat': ['batcat', 'bat'],
    'lazydocker': ['lazydocker', 'docker-compose', 'docker'],
    'ripgrep': ['rg', 'ripgrep'],
    'restic y rclone': ['restic', 'rclone', 'backup_citadel'],
    'Protocolo SSH': ['ssh', 'sshd', 'authorized_keys'],
    'Kotlin y Compose': ['kotlin', 'compose', 'ArturoApp'],
    'Wolf Gaming': ['wolf', '/etc/wolf', 'WolfSteam'],
    'Moonlight': ['moonlight', 'wolf', 'sunshine']
};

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
 * Evalúa profesionalmente si el cuerpo de una nota de herramienta está bien hecho
 * basándose en su anatomía técnica real (no en el número de líneas) y en el sello de `auto:begin`.
 */
function evaluarCalidadEstructural(raw) {
    const { body, autoBlock } = separarPartesNota(raw);
    const bodyHash = calcularHashCuerpo(body);

    // 1. Verificar si ya tiene sello válido de curaduría v2 para este contenido exacto
    const sealMatch = autoBlock.match(/curaduria:\s*v2:([a-f0-9]{8})/);
    const tieneSelloVigente = Boolean(sealMatch && sealMatch[1] === bodyHash);

    // 2. Auditar anatomía del Markdown
    const headings = [...body.matchAll(/^##\s+(.+)$/gm)].map(m => m[1].trim());
    const tablas = [...body.matchAll(/^\|.+\|\r?\n\|[-:\s|]+\|/gm)];
    const bloquesCodigo = [...body.matchAll(/```[\w-]*\r?\n([\s\S]*?)```/g)].map(m => m[1].trim());
    const wikilinks = [...body.matchAll(/\[\[([^\]]+)\]\]/g)];

    // Líneas totales de código/comandos reales dentro de bloques ```
    const lineasCodigoTotales = bloquesCodigo.reduce((acc, blk) => acc + blk.split(/\r?\n/).filter(l => l.trim()).length, 0);
    // Filas de datos en tablas markdown (excluyendo cabeceras y separadores)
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

/**
 * Estampa el sello `curaduria: v2:<hash8>` dentro de `<!-- auto:begin --> ... <!-- auto:end -->`
 * sin tocar el YAML frontmatter ni el cuerpo de la nota.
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

function listarNotasHerramientas() {
    const out = [];
    if (!fs.existsSync(TOOLS_ROOT)) return out;
    for (const entry of fs.readdirSync(TOOLS_ROOT, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const groupDir = path.join(TOOLS_ROOT, entry.name);
        for (const f of fs.readdirSync(groupDir)) {
            if (!f.endsWith('.md')) continue;
            const fullPath = path.join(groupDir, f);
            const raw = fs.readFileSync(fullPath, 'utf8');
            const cal = evaluarCalidadEstructural(raw);
            out.push({
                grupo: entry.name,
                archivo: f,
                nombre: f.replace(/\.md$/i, ''),
                fullPath,
                raw,
                calidad: cal
            });
        }
    }
    return out.sort((a, b) => Number(a.calidad.valida) - Number(b.calidad.valida) || a.nombre.localeCompare(b.nombre));
}

function recolectarEvidenciaServidor(nombreHerramienta) {
    const terms = SEARCH_TERMS_OVERRIDES[nombreHerramienta] || [nombreHerramienta.toLowerCase()];
    const evidencias = [];

    function scanDir(dir, label, depth = 0, topOnly = false) {
        if (!fs.existsSync(dir) || depth > 4 || evidencias.length >= 12) return;
        let entries = [];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const e of entries) {
            if (evidencias.length >= 12) break;
            if (e.name === 'node_modules' || e.name.startsWith('.') || e.name === 'lancedb_data') continue;
            const full = path.join(dir, e.name);
            if (e.isDirectory()) {
                if (!topOnly) scanDir(full, `${label}/${e.name}`, depth + 1, false);
            } else if (/\.(js|py|sh|yml|yaml|json|conf)$/i.test(e.name)) {
                try {
                    const txt = fs.readFileSync(full, 'utf8');
                    const lines = txt.split(/\r?\n/);
                    for (let i = 0; i < lines.length; i++) {
                        const ln = lines[i];
                        if (terms.some(t => ln.toLowerCase().includes(t.toLowerCase()))) {
                            evidencias.push(`${label}/${e.name}:${i + 1}: ${ln.trim().slice(0, 140)}`);
                            break;
                        }
                    }
                } catch {}
            }
        }
    }

    for (const r of SERVER_ROOTS) {
        scanDir(r.dir, r.label, 0, Boolean(r.topOnly));
    }

    let infoBinarioLinux = '';
    if (process.platform !== 'win32') {
        const binCandidate = terms[0];
        try {
            const whichOut = execSync(`command -v ${binCandidate}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
            if (whichOut) {
                const verOut = execSync(`${binCandidate} --version 2>&1 | head -n 2`, { encoding: 'utf8', timeout: 2000 }).trim();
                infoBinarioLinux = `Binario en Linux: ${whichOut} (${verOut})`;
            }
        } catch {}
    }

    return {
        archivosDondeSeUsa: evidencias,
        infoBinarioLinux
    };
}

async function llamarOllamaStreaming(model, prompt, systemPrompt) {
    const baseUrl = OLLAMA_URL.replace(/\/api\/(generate|embeddings|chat)\/?$/, '');
    const res = await fetch(`${baseUrl}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model,
            system: systemPrompt,
            prompt,
            stream: true,
            options: {
                temperature: 0.2,
                num_ctx: 16384,
                num_predict: 4096
            }
        })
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

async function liberarVramModelo(model) {
    const baseUrl = OLLAMA_URL.replace(/\/api\/(generate|embeddings|chat)\/?$/, '');
    try {
        await fetch(`${baseUrl}/api/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model, prompt: '', keep_alive: 0 })
        });
    } catch {}
}

async function documentarHerramienta(nota, model = DEFAULT_MODEL) {
    const { frontmatter, body, autoBlock } = separarPartesNota(nota.raw);
    const evidencia = recolectarEvidenciaServidor(nota.nombre);

    const explicacionGrupo = {
        'Consola y Control Manual': 'Herramienta interactiva de terminal o administración manual operada directamente por Ronald (sysadmin) en sesiones SSH para diagnosticar, navegar, buscar o controlar procesos.',
        'Utilidades para Scripts': 'Binario o utilidad ejecutable que los scripts (.sh) o servicios de Arturo-Api invocan programáticamente por debajo dentro de pipelines automatizados.',
        'Motores y Servicios': 'Motor residente, demonio de infraestructura, plataforma de contenedores/streaming, red virtual o base de datos que sostiene la arquitectura viva de La Torre.',
        'Lenguajes y Librerias': 'Lenguaje de programación, runtime o librería de código fuente importada para construir los sistemas del ecosistema.'
    }[nota.grupo] || nota.grupo;

    const systemPrompt = `Eres el Arquitecto Técnico del Segundo Cerebro de Arturo (servidor Ubuntu Server "La Torre" con Ryzen 5 5600G, RTX 5060 Ti 16GB VRAM, Docker, Ollama, LanceDB, Tailscale).
Rutas reales verificadas en La Torre (NO inventes rutas distintas):
- ~/ARTURO/docker-compose.yml (orquestador principal)
- ~/ARTURO/API/ (código de Arturo-Api, .env, src/)
- ~/ARTURO/Cerebro/ (código de Memoria Episódica y Boveda/)
- ~/ARTURO/scripts/ (mapear_servidor_vivo.sh, backup_citadel.sh)
- ~/WebApps/OasisStore/ y ~/WebApps/FloresByDolly/
- /etc/wolf/profile-data/user/ (WolfSteam, WolfHeroic, WolfPegasus)
- /var/lib/docker/ (volúmenes y contenedores Docker)

Tu misión es redactar documentación técnica REALMENTE ÚTIL, densa y práctica para una nota de herramienta en Obsidian, cumpliendo la Ley de Densidad Útil (08_Pensamiento_Sistemico_y_Ontologia.md):
- PROHIBIDO escribir stubs flojos de 1 línea o ejemplos baratos sin contexto.
- PROHIBIDO escribir teoría escolar genérica o relleno conversacional.
- PROHIBIDO incluir frontmatter YAML (---) ni bloques <!-- auto:begin --> (esos los inyecta el sistema).
- Empieza directamente con el título principal: # <Nombre de la Herramienta>
- Usa formato Markdown limpio con tablas y bloques de código comentados con las rutas reales listadas arriba.`;

    const prompt = `Redacta la versión mejorada, completa y aterrizada a nuestro servidor de la nota de herramienta "${nota.nombre}".

=== CLASIFICACIÓN ONTOLÓGICA ===
- Carpeta / Especie: OPERACIONES/Herramientas/${nota.grupo}
- Naturaleza: ${explicacionGrupo}

=== EVIDENCIA REAL DETECTADA EN NUESTRO SERVIDOR ===
${evidencia.infoBinarioLinux ? `- ${evidencia.infoBinarioLinux}\n` : ''}${evidencia.archivosDondeSeUsa.length > 0 ? evidencia.archivosDondeSeUsa.map(e => `- ${e}`).join('\n') : '- Herramienta disponible en el host Ubuntu Server (La Torre) para operación directa.'}

=== CONTENIDO ACTUAL DE LA NOTA (BASE A MEJORAR Y AMPLIAR SIN PERDER DATOS REALES) ===
${body}

=== ESTRUCTURA OBLIGATORIA DE LA NOTA ===
1. # ${nota.nombre}
2. ## Definicion
   (Qué es técnicamente, cómo funciona bajo el capó en 1 párrafo denso y qué problema real resuelve en La Torre).
3. ## Rol en el Ecosistema y Cuándo Usarla
   (Dónde se usa en nuestros proyectos/servidor o en qué escenarios exactos elegirla frente a otras herramientas de La Torre).
4. ## Operacion, Comandos Reales y Banderas Clave
   (Tabla detallada + bloques de código prácticos adaptados a rutas reales de La Torre como \`~/ARTURO/API\`, \`~/ARTURO/Cerebro\`, \`/var/lib/docker\`, \`/etc/wolf\`, explicando qué hace cada bandera, atajo o configuración).
5. ## Relaciones
   (Lista de [[Wikilinks]] reales hacia nodos del cerebro como [[Hardware y Servidores]], [[Arturo]], [[Docker]], [[Mapa_Directorios_y_Espacio_Servidor]], etc.).

Devuelve ÚNICAMENTE el cuerpo Markdown empezando por "# ${nota.nombre}".`;

    const t0 = Date.now();
    process.stdout.write(`🧠 [${nota.grupo}/${nota.archivo}] Generando con ${model}... `);
    let generado = await llamarOllamaStreaming(model, prompt, systemPrompt);

    generado = generado
        .replace(/^```(?:markdown|md)?\r?\n/i, '')
        .replace(/\r?\n```$/i, '')
        .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
        .trim();

    if (!generado.startsWith('#')) {
        const idxHash = generado.indexOf('\n# ');
        if (idxHash !== -1) generado = generado.slice(idxHash + 1).trim();
    }

    const preRaw = [frontmatter, generado, autoBlock].filter(Boolean).join('\n\n') + '\n';
    const check = evaluarCalidadEstructural(preRaw);
    if (!check.pasaAnatomia) {
        console.log(`⚠️ El modelo no cumplió la anatomía (${check.motivosFaltantes.join(', ')}). Se conserva original.`);
        return false;
    }

    const sealedContent = estamparSelloEnAutoBlock(preRaw);
    fs.writeFileSync(nota.fullPath, sealedContent, 'utf8');

    console.log(`✅ OK (Sello curaduria:v2:${check.bodyHash} en ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    return true;
}

async function main() {
    const args = process.argv.slice(2);
    const notas = listarNotasHerramientas();

    const modelIdx = args.indexOf('--model');
    const model = modelIdx !== -1 && args[modelIdx + 1] ? args[modelIdx + 1] : DEFAULT_MODEL;

    // Si se pide sellar las que ya pasan anatomía estructural hoy (--seal-valid)
    if (args.includes('--seal-valid')) {
        let selladas = 0;
        for (const n of notas) {
            if (n.calidad.pasaAnatomia && !n.calidad.tieneSelloVigente) {
                const updated = estamparSelloEnAutoBlock(n.raw);
                fs.writeFileSync(n.fullPath, updated, 'utf8');
                selladas++;
            }
        }
        console.log(`🔒 Selladas ${selladas} notas que ya cumplían el contrato anatómico v2.`);
        return;
    }

    if (args.includes('--audit') || args.length === 0) {
        console.log(`\n📊 Auditoría Anatómica y de Sello v2 en OPERACIONES/Herramientas (${notas.length} notas):\n`);
        for (const n of notas) {
            const { valida, tieneSelloVigente, bodyHash, motivosFaltantes, metricas } = n.calidad;
            const estadoStr = tieneSelloVigente
                ? `🔒 SELLADA (v2:${bodyHash})`
                : valida
                    ? `✅ ANATOMÍA OK (sin sello)`
                    : `⚠️ PENDIENTE: ${motivosFaltantes.join(' | ')}`;
            const metStr = `[H2:${metricas.seccionesH2} Tab:${metricas.tablas} Code:${metricas.lineasCodigo}L Links:${metricas.wikilinks}]`;
            console.log(`  ${estadoStr.padEnd(36)} ${metStr.padEnd(32)} | ${n.grupo} -> ${n.archivo}`);
        }
        return;
    }

    const toolIdx = args.indexOf('--tool');
    if (toolIdx !== -1 && args[toolIdx + 1]) {
        const targetName = args[toolIdx + 1].toLowerCase().replace(/\.md$/i, '');
        const targetNota = notas.find(n => n.nombre.toLowerCase() === targetName);
        if (!targetNota) {
            console.error(`❌ No se encontró la herramienta "${args[toolIdx + 1]}" en OPERACIONES/Herramientas/`);
            process.exit(1);
        }
        await documentarHerramienta(targetNota, model);
        await liberarVramModelo(model);
        return;
    }

    if (args.includes('--all-pending') || args.includes('--all-weak')) {
        const pendientes = notas.filter(n => !n.calidad.valida);
        if (pendientes.length === 0) {
            console.log(`\n✅ Todas las herramientas cumplen la anatomía técnica v2. Nada pendiente por reescribir.`);
            return;
        }
        console.log(`\n🚀 Enriqueciendo ${pendientes.length} herramientas que no cumplen el contrato anatómico usando ${model}...`);
        for (const n of pendientes) {
            await documentarHerramienta(n, model);
        }
        await liberarVramModelo(model);
        console.log(`🧹 VRAM liberada (keep_alive: 0). Proceso finalizado.`);
    }
}

main().catch(err => {
    console.error('❌ Error en documentarHerramientasLocal:', err.message);
    process.exit(1);
});

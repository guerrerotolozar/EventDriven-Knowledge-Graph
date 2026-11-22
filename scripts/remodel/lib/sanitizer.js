/**
 * scripts/remodel/lib/sanitizer.js
 *
 * Sanitizador determinista en memoria para el Pipeline de Remodelación Cognitiva:
 * - Excluye 100% cualquier ruta en `VIDA/`, `_Reportes/`, y notas con `private: true` o `sensitive: true` en YAML.
 * - Elimina bloques `<!-- auto:begin -->...<!-- auto:end -->` para el bundle.
 * - Redacta en memoria (sin tocar jamás archivos `.md` en disco):
 *   * Llaves privadas PEM -> `[PRIVATE_KEY_REDACTED]`
 *   * Tokens y secretos (`sk-...`, `ghp_...`, `AIza...`, `Bearer ...`, `PASSWORD=`, `TOKEN=`, `SECRET=`, `API_KEY=`) -> `[SECRET_REDACTED]`
 *   * IPs privadas y Tailscale (`100.x`, `192.168.x`, `10.x`, `172.16-31.x`) -> `[IP_REDACTED]`
 *   * Emails y credenciales embebidas `user:pass@host` -> `[CREDENTIAL_REDACTED]`
 * - Registra auditoría `{ file, line, category }` sin incluir jamás el secreto en claro.
 */

const EXCLUDED_DIR_PREFIXES = ['vida', '_reportes'];

/**
 * Extrae y parsea de forma ligera el YAML frontmatter, el cuerpo y el bloque auto:begin/end.
 */
function parseFrontmatter(rawContent) {
    const raw = String(rawContent || '');
    let frontmatterRaw = '';
    let remainder = raw;

    const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    if (fmMatch) {
        frontmatterRaw = fmMatch[1];
        remainder = raw.slice(fmMatch[0].length);
    }

    let autoBlock = '';
    const autoMatch = remainder.match(/<!--\s*auto:begin\s*-->[\s\S]*?<!--\s*auto:end\s*-->/i);
    if (autoMatch) {
        autoBlock = autoMatch[0];
    }

    const bodyWithoutAuto = stripAutoBlocks(remainder).trim();
    const data = parseSimpleYaml(frontmatterRaw);

    return {
        frontmatterRaw,
        data,
        body: bodyWithoutAuto,
        autoBlock
    };
}

/**
 * Parser YAML ligero y sin dependencias para los campos clave del frontmatter de la Bóveda.
 */
function parseSimpleYaml(yamlText) {
    const result = {
        id: null,
        tipo: null,
        estado: null,
        resumen: null,
        private: false,
        sensitive: false,
        vectorizar: true,
        aliases: [],
        relacionados: [],
        tags: []
    };

    if (!yamlText || typeof yamlText !== 'string') {
        return result;
    }

    const lines = yamlText.split(/\r?\n/);
    let currentListKey = null;

    for (const rawLine of lines) {
        const line = rawLine.replace(/\s+#.*$/, '');
        if (!line.trim()) continue;

        const listItemMatch = line.match(/^\s*-\s+(.+)$/);
        if (listItemMatch && currentListKey && Array.isArray(result[currentListKey])) {
            const val = listItemMatch[1].trim().replace(/^["']|["']$/g, '');
            if (val && !val.includes(':')) {
                result[currentListKey].push(val);
            }
            continue;
        }

        const kvMatch = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
        if (!kvMatch) {
            if (!/^\s/.test(line)) currentListKey = null;
            continue;
        }

        const key = kvMatch[1].trim().toLowerCase();
        const rawVal = kvMatch[2].trim();
        currentListKey = null;

        if (key === 'aliases' || key === 'relacionados' || key === 'tags') {
            if (!rawVal) {
                currentListKey = key;
            } else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
                const inner = rawVal.slice(1, -1).trim();
                if (inner) {
                    result[key] = inner
                        .split(',')
                        .map(s => s.trim().replace(/^["']|["']$/g, ''))
                        .filter(Boolean);
                }
            } else {
                const single = rawVal.replace(/^["']|["']$/g, '').trim();
                if (single) result[key].push(single);
            }
            continue;
        }

        const cleanVal = rawVal.replace(/^["']|["']$/g, '').trim();
        if (key === 'id') result.id = cleanVal || null;
        else if (key === 'tipo') result.tipo = cleanVal || null;
        else if (key === 'estado') result.estado = cleanVal || null;
        else if (key === 'resumen') result.resumen = cleanVal || null;
        else if (key === 'private') result.private = cleanVal.toLowerCase() === 'true';
        else if (key === 'sensitive') result.sensitive = cleanVal.toLowerCase() === 'true';
        else if (key === 'vectorizar') result.vectorizar = cleanVal.toLowerCase() !== 'false';
    }

    return result;
}

/**
 * Elimina cualquier bloque `<!-- auto:begin -->...<!-- auto:end -->` en memoria.
 */
function stripAutoBlocks(text) {
    if (!text || typeof text !== 'string') return '';
    return text.replace(/<!--\s*auto:begin\s*-->[\s\S]*?<!--\s*auto:end\s*-->\r?\n?/gi, '');
}

/**
 * Determina si una nota debe excluirse 100% del bundle hacia Gemini.
 */
function shouldExcludeNote(relativePath, rawContent = '') {
    const normPath = String(relativePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const segments = normPath.split('/');
    const topDir = (segments[0] || '').toLowerCase();

    if (EXCLUDED_DIR_PREFIXES.includes(topDir)) {
        return {
            exclude: true,
            reason: topDir === 'vida' ? 'excluded_dir:VIDA' : 'excluded_dir:_Reportes'
        };
    }

    for (const seg of segments) {
        const lower = seg.toLowerCase();
        if (lower === 'vida') return { exclude: true, reason: 'excluded_dir:VIDA' };
        if (lower === '_reportes') return { exclude: true, reason: 'excluded_dir:_Reportes' };
    }

    if (rawContent) {
        const { data } = parseFrontmatter(rawContent);
        if (data.private === true) {
            return { exclude: true, reason: 'frontmatter:private' };
        }
        if (data.sensitive === true) {
            return { exclude: true, reason: 'frontmatter:sensitive' };
        }
    }

    return { exclude: false, reason: null };
}

const SAFE_ASSIGNMENT_VALUES = new Set([
    'true',
    'false',
    'null',
    'undefined',
    'none',
    '[secret_redacted]',
    '[private_key_redacted]',
    '[credential_redacted]',
    '[ip_redacted]'
]);

/**
 * Redacta secretos, llaves PEM, IPs privadas/Tailscale, credenciales y emails en memoria.
 * Devuelve `{ sanitizedText, redactions }` donde cada item de `redactions` contiene
 * únicamente `{ file, line, category }`.
 */
function sanitizeNoteContent(rawText, fileRelPath = 'unknown.md', { stripAuto = true } = {}) {
    const file = String(fileRelPath || 'unknown.md').replace(/\\/g, '/');
    const sourceText = stripAuto ? stripAutoBlocks(String(rawText || '')) : String(rawText || '');
    const redactions = [];

    const lines = sourceText.split(/\r?\n/);
    const skippedLines = new Set();

    // 1. Detectar bloques PEM multi-línea preservando numeración de línea original
    let inPemBlock = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!inPemBlock && /-----BEGIN [A-Z0-9 _-]*PRIVATE KEY-----/i.test(line)) {
            redactions.push({ file, line: i + 1, category: 'PRIVATE_KEY' });
            if (/-----END [A-Z0-9 _-]*PRIVATE KEY-----/i.test(line)) {
                lines[i] = line.replace(
                    /-----BEGIN [A-Z0-9 _-]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 _-]*PRIVATE KEY-----/gi,
                    '[PRIVATE_KEY_REDACTED]'
                );
            } else {
                inPemBlock = true;
                lines[i] = '[PRIVATE_KEY_REDACTED]';
            }
            continue;
        }

        if (inPemBlock) {
            skippedLines.add(i);
            if (/-----END [A-Z0-9 _-]*PRIVATE KEY-----/i.test(line)) {
                inPemBlock = false;
            }
        }
    }

    // Patrones por línea
    const tokenPatterns = [
        /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}\b/g,
        /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/g,
        /\bgithub_pat_[A-Za-z0-9_]{12,}\b/g,
        /\bAIza[0-9A-Za-z_-]{12,}\b/g
    ];

    const bearerRegex = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}\b/gi;

    const secretAssignRegex = /\b([A-Za-z0-9_]*(?:PASSWORD|PASSWD|TOKEN|SECRET|API_KEY|PRIVATE_KEY)[A-Za-z0-9_]*\s*[:=]\s*)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s#,\r\n;"'`]+))/gi;

    const urlCredRegex = /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+:[^/\s@]+)@/g;
    const hostCredRegex = /\b([A-Za-z0-9._%+-]+:[^\s@/'":]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,}|\d{1,3}(?:\.\d{1,3}){3}|localhost)\b/g;
    const emailRegex = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

    const privateIpRegex = /(?<!\d|\d\.)(?:100\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?!\d|\.\d)/g;

    const outputLines = [];

    for (let i = 0; i < lines.length; i++) {
        if (skippedLines.has(i)) continue;
        let line = lines[i];
        const lineNum = i + 1;

        // 2. Tokens explícitos (sk-, ghp_, AIza...)
        for (const rx of tokenPatterns) {
            line = line.replace(rx, () => {
                redactions.push({ file, line: lineNum, category: 'SECRET' });
                return '[SECRET_REDACTED]';
            });
        }

        // 3. Bearer tokens
        line = line.replace(bearerRegex, (full, prefix) => {
            if (full.includes('[SECRET_REDACTED]')) return full;
            redactions.push({ file, line: lineNum, category: 'SECRET' });
            return `${prefix}[SECRET_REDACTED]`;
        });

        // 4. Asignaciones PASSWORD=, TOKEN=, SECRET=, API_KEY=
        line = line.replace(secretAssignRegex, (full, prefix, dqVal, sqVal, bareVal) => {
            const val = (dqVal ?? sqVal ?? bareVal ?? '').trim();
            if (!val || SAFE_ASSIGNMENT_VALUES.has(val.toLowerCase())) {
                return full;
            }
            if (/^<.*>$/.test(val) || /^\$\{.*\}$/.test(val)) {
                return full;
            }
            redactions.push({ file, line: lineNum, category: 'SECRET' });
            return `${prefix}[SECRET_REDACTED]`;
        });

        // 5. Credenciales embebidas user:pass@host (en URLs y directas)
        line = line.replace(urlCredRegex, (full, scheme) => {
            redactions.push({ file, line: lineNum, category: 'CREDENTIAL' });
            return `${scheme}[CREDENTIAL_REDACTED]@`;
        });

        line = line.replace(hostCredRegex, (full, _userPass, host) => {
            redactions.push({ file, line: lineNum, category: 'CREDENTIAL' });
            return `[CREDENTIAL_REDACTED]@${host}`;
        });

        // 6. Emails
        line = line.replace(emailRegex, () => {
            redactions.push({ file, line: lineNum, category: 'CREDENTIAL' });
            return '[CREDENTIAL_REDACTED]';
        });

        // 7. IPs privadas y Tailscale (100.x, 192.168.x, 10.x, 172.16-31.x)
        line = line.replace(privateIpRegex, () => {
            redactions.push({ file, line: lineNum, category: 'IP' });
            return '[IP_REDACTED]';
        });

        outputLines.push(line);
    }

    return {
        sanitizedText: outputLines.join('\n'),
        redactions
    };
}

module.exports = {
    EXCLUDED_DIR_PREFIXES,
    parseFrontmatter,
    parseSimpleYaml,
    stripAutoBlocks,
    shouldExcludeNote,
    sanitizeNoteContent
};

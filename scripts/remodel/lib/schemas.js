/**
 * scripts/remodel/lib/schemas.js
 *
 * Prompts estrictos, extractor JSON resiliente y validadores deterministas para las 5 etapas del análisis con Gemini:
 * - Turno 0: Aguja en el pajar (3 muestras automáticas en posiciones ~#5, ~#90 y ~#175)
 * - Pasada 1: Aliases (5-10 por nota, <40 chars) + note_role en 4 lotes (~45 notas) + prompt de reintento
 * - Pasada 2: Aristas técnicas faltantes (max 4/nota, confidence >= 0.80, bloqueando general_philosophy / índices)
 * - Pasada 3: Merges, Contradicciones (con citas literales) y Stale/Empty
 * - Pasada 4: Auditoría de taxonomía, monolitos y huérfanas
 */

const { parseFrontmatter } = require('./sanitizer');

const VALID_NOTE_ROLES = [
    'specific_technical',
    'project_hub',
    'general_philosophy',
    'log_or_draft'
];

const VALID_EDGE_RELATIONS = [
    'depends_on',
    'configures',
    'implements',
    'integrates_with',
    'troubleshoots'
];

const ALIAS_STOPLIST = new Set([
    'arturo',
    'sistema',
    'nota',
    'configuracion',
    'configuración',
    'servidor',
    'proyecto',
    'archivo',
    'datos',
    'general'
]);

const MASTER_INDEX_NAMES = new Set([
    '000 - Índice Maestro.md',
    '000 - Indice Maestro.md'
]);

function normalizeTextForMatch(str) {
    return String(str || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Intenta reparar problemas menores comunes en JSON generado por LLMs
 * (comas finales antes de } o ], saltos de línea literales dentro de strings).
 */
function tryParseJsonWithMinorRepairs(candidate) {
    if (!candidate || typeof candidate !== 'string') return null;
    const trimmed = candidate.trim();
    if (!trimmed) return null;

    try {
        return JSON.parse(trimmed);
    } catch {
        // Continuar con reparaciones ligeras
    }

    // 1. Eliminar trailing commas antes de } o ]
    const noTrailingCommas = trimmed.replace(/,\s*([}\]])/g, '$1');
    try {
        return JSON.parse(noTrailingCommas);
    } catch {
        // Continuar
    }

    // 2. Escapar saltos de línea o tabuladores literales dentro de strings JSON
    let repaired = '';
    let inStr = false;
    let escaped = false;
    for (let i = 0; i < noTrailingCommas.length; i++) {
        const ch = noTrailingCommas[i];
        if (inStr) {
            if (escaped) {
                escaped = false;
                repaired += ch;
            } else if (ch === '\\') {
                escaped = true;
                repaired += ch;
            } else if (ch === '"') {
                inStr = false;
                repaired += ch;
            } else if (ch === '\n') {
                repaired += '\\n';
            } else if (ch === '\r') {
                // omitir \r literal dentro de string
            } else if (ch === '\t') {
                repaired += '\\t';
            } else {
                repaired += ch;
            }
        } else {
            if (ch === '"') {
                inStr = true;
            }
            repaired += ch;
        }
    }

    try {
        return JSON.parse(repaired);
    } catch {
        return null;
    }
}

/**
 * Escanea subcadenas balanceadas `{...}` o `[...]` respetando comillas.
 */
function extractBalancedJsonCandidates(text) {
    const candidates = [];
    const str = String(text || '');
    const n = str.length;
    let i = 0;

    while (i < n) {
        const ch = str[i];
        if (ch !== '{' && ch !== '[') {
            i++;
            continue;
        }

        const stack = [ch];
        let inStr = false;
        let escaped = false;
        let j = i + 1;
        let foundEnd = -1;

        while (j < n) {
            const c = str[j];
            if (inStr) {
                if (escaped) {
                    escaped = false;
                } else if (c === '\\') {
                    escaped = true;
                } else if (c === '"') {
                    inStr = false;
                }
            } else if (c === '"') {
                inStr = true;
            } else if (c === '{' || c === '[') {
                stack.push(c);
            } else if (c === '}') {
                if (stack.length > 0 && stack[stack.length - 1] === '{') {
                    stack.pop();
                    if (stack.length === 0) {
                        foundEnd = j;
                        break;
                    }
                } else {
                    break;
                }
            } else if (c === ']') {
                if (stack.length > 0 && stack[stack.length - 1] === '[') {
                    stack.pop();
                    if (stack.length === 0) {
                        foundEnd = j;
                        break;
                    }
                } else {
                    break;
                }
            }
            j++;
        }

        if (foundEnd !== -1) {
            candidates.push(str.slice(i, foundEnd + 1));
            i = foundEnd + 1;
        } else {
            i++;
        }
    }

    return candidates;
}

/**
 * Extrae un objeto/arreglo JSON desde texto crudo que pueda contener bloques ```json,
 * texto introductorio de Gemini o comas finales.
 */
function extractJsonFromRawText(rawText) {
    if (!rawText || typeof rawText !== 'string') return null;
    const stripped = rawText.trim();
    if (!stripped) return null;

    // 1. Parseo directo o con reparación menor
    const direct = tryParseJsonWithMinorRepairs(stripped);
    if (direct !== null && typeof direct === 'object') {
        return direct;
    }

    // 2. Bloques cercados ```json ... ``` o ``` ... ``` (probando los más largos primero)
    const fencedMatches = [...stripped.matchAll(/```(?:json)?\s*\r?\n?([\s\S]*?)```/gi)]
        .map(m => m[1].trim())
        .filter(Boolean)
        .sort((a, b) => b.length - a.length);

    for (const block of fencedMatches) {
        const parsed = tryParseJsonWithMinorRepairs(block);
        if (parsed !== null && typeof parsed === 'object') {
            return parsed;
        }
    }

    // 3. Subcadenas balanceadas {...} o [...] (probando las más largas primero)
    const balanced = extractBalancedJsonCandidates(stripped)
        .sort((a, b) => b.length - a.length);

    for (const cand of balanced) {
        const parsed = tryParseJsonWithMinorRepairs(cand);
        if (parsed !== null && typeof parsed === 'object') {
            return parsed;
        }
    }

    return null;
}

/**
 * Extrae una frase representativa y única del cuerpo sanitizado de una nota,
 * limpiando comillas dobles para evitar roturas de escape JSON en el Turno 0.
 */
function extractDistinctivePhrase(sanitizedContent, fallbackTitle = '') {
    const { data, body } = parseFrontmatter(sanitizedContent);
    const lines = String(body || '')
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(l => {
            if (!l || l.length < 15) return false;
            if (/^#{1,6}\s/.test(l)) return false;
            if (/^(```|~~~|---|===|\|[\s:-]+\|)/.test(l)) return false;
            return true;
        });

    const cleanLine = (raw) => raw
        .replace(/^>\s*/, '')
        .replace(/^[-*+]\s+/, '')
        .replace(/^\d+\.\s+/, '')
        .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, target, alias) => alias || target)
        .replace(/[*_`~"“”'«»]/g, '')
        .replace(/\s+/g, ' ')
        .trim();

    for (const ln of lines) {
        const cleaned = cleanLine(ln);
        if (cleaned.length >= 18) {
            return cleaned.slice(0, 110).trim();
        }
    }

    if (data && data.resumen && data.resumen.length >= 10) {
        return cleanLine(data.resumen).slice(0, 110).trim();
    }

    if (lines.length > 0) {
        return cleanLine(lines[0]).slice(0, 110).trim();
    }

    return cleanLine(fallbackTitle || 'Nota de la Boveda');
}

/**
 * Selecciona automáticamente 3 muestras reales (principio ~#5, mitad ~#90 y final ~#175)
 * del listado de notas incluidas en el bundle.
 */
function selectHaystackNeedles(bundleNotes = []) {
    if (!Array.isArray(bundleNotes) || bundleNotes.length === 0) {
        return [];
    }

    const n = bundleNotes.length;
    let targetIndices;

    if (n >= 175) {
        targetIndices = [4, 89, 174]; // 1-based: #5, #90, #175
    } else if (n >= 100) {
        targetIndices = [4, Math.min(89, Math.floor(n / 2)), n - 1];
    } else if (n >= 3) {
        const first = Math.min(4, 0);
        const mid = Math.floor(n / 2);
        const last = n - 1;
        targetIndices = [first, mid, last];
    } else {
        targetIndices = bundleNotes.map((_, i) => i);
    }

    const uniqueIndices = Array.from(new Set(targetIndices)).filter(idx => idx >= 0 && idx < n);
    const labels = ['inicio (~#5)', 'mitad (~#90)', 'final (~#175)'];

    return uniqueIndices.map((idx, posIdx) => {
        const note = bundleNotes[idx];
        const noteId = note.note_id || note.ruta;
        const title = note.title || note.nombre || noteId;
        const phrase = extractDistinctivePhrase(note.sanitizedContent || note.contenido || '', title);
        return {
            position: labels[posIdx] || `muestra_${posIdx + 1}`,
            index: idx,
            one_based_index: idx + 1,
            note_id: noteId,
            title,
            expected_phrase: phrase
        };
    });
}

/* =========================================================================
 * TURNO 0: Aguja en el Pajar (Verificación de lectura completa del XML)
 * ========================================================================= */

function buildTurn0NeedlePrompt(needles = [], totalNotes = 0, bundleParts = []) {
    const partsList = Array.isArray(bundleParts) && bundleParts.length > 0
        ? bundleParts
        : ['vault_bundle.xml'];

    const attachmentIntro = partsList.length > 1
        ? `He adjuntado ${partsList.length} archivos de la Bóveda (${partsList.map(p => `\`${p}\``).join(', ')}, renombrados a \`.txt\` por compatibilidad) que en conjunto contienen las ${totalNotes} notas sanitizadas.`
        : `He adjuntado el archivo \`${partsList[0]}\` (renombrado a \`.txt\` por compatibilidad) con las notas sanitizadas de la Bóveda.`;

    const needleQuestions = needles.map((nd, i) => {
        const prefixHint = nd.expected_phrase.split(/\s+/).slice(0, 4).join(' ');
        return `${i + 1}. Nota #${nd.one_based_index} (id="${nd.note_id}", title="${nd.title}"): extrae la frase literal que comienza o contiene '${prefixHint}...'.`;
    }).join('\n');

    return [
        attachmentIntro,
        `Verifica que has leído TODOS los archivos adjuntos de principio a fin (${totalNotes} notas en total en el conjunto completo).`,
        'NO inventes datos. Localiza estas 3 notas específicas en el inicio, mitad y final del bundle completo y extrae su frase literal:',
        needleQuestions,
        '',
        'IMPORTANTE: No incluyas comillas dobles sin escapar dentro de `quote` (usa comillas simples si la cita contiene comillas).',
        'Responde ÚNICAMENTE con un objeto JSON válido (sin texto adicional fuera del JSON) con este esquema exacto:',
        JSON.stringify({
            total_notes_seen: totalNotes,
            needles: needles.map(nd => ({
                note_id: nd.note_id,
                title: nd.title,
                quote: '<cita literal extraída de la nota>'
            }))
        }, null, 2)
    ].join('\n');
}

function doesTextMatchPhrase(candidateText, expectedPhrase) {
    const expectedNorm = normalizeTextForMatch(expectedPhrase);
    const quoteNorm = normalizeTextForMatch(candidateText);
    if (!expectedNorm || !quoteNorm) return false;

    if (quoteNorm.includes(expectedNorm) || (quoteNorm.length >= 12 && expectedNorm.includes(quoteNorm))) {
        return true;
    }

    const expectedTokens = expectedNorm.split(' ').filter(t => t.length >= 3);
    if (expectedTokens.length === 0) return false;
    const matchedTokens = expectedTokens.filter(t => quoteNorm.includes(t));
    const tokenOverlap = matchedTokens.length / expectedTokens.length;
    return tokenOverlap >= 0.65;
}

/**
 * Valida la respuesta del Turno 0 (Aguja en el pajar).
 * Si `payload` viene `null` (por ej. porque Gemini envolvió el JSON en Markdown o tuvo comillas internas),
 * intenta extraer JSON desde `rawTextFallback` y, como último recurso determinista, verifica si `rawTextFallback`
 * cita explícitamente cada `note_id`/`title` junto con su `expected_phrase` literal.
 * Si se pasa `expectedTotalNotes > 0`, verifica también que `total_notes_seen` sea cercano al total real
 * (>= 90% por defecto) para detectar recortes silenciosos de Gemini Web.
 */
function validateTurn0NeedleResponse(payload, needles = [], rawTextFallback = '', {
    expectedTotalNotes = 0,
    minNotesCoverageRatio = 0.90
} = {}) {
    const errors = [];
    if (!Array.isArray(needles) || needles.length === 0) {
        return { valid: false, matchedCount: 0, expectedCount: 0, totalNotesSeen: null, errors: ['No hay agujas configuradas para validar Turno 0'] };
    }

    const rawText = typeof payload === 'string'
        ? payload
        : String(rawTextFallback || '');

    let effectivePayload = (payload && typeof payload === 'object') ? payload : null;
    if (!effectivePayload && rawText.trim()) {
        effectivePayload = extractJsonFromRawText(rawText);
    }

    const candidates = Array.isArray(effectivePayload)
        ? effectivePayload
        : (effectivePayload && Array.isArray(effectivePayload.needles) ? effectivePayload.needles : []);

    let matchedCount = 0;

    for (const needle of needles) {
        let matchedThisNeedle = false;

        // 1. Intentar match sobre objetos JSON estructurados
        if (candidates.length > 0) {
            const matchEntry = candidates.find(c => {
                if (!c || typeof c !== 'object') return false;
                const cId = String(c.note_id || '').trim();
                const cTitle = String(c.title || '').trim().toLowerCase();
                return cId === needle.note_id || cTitle === String(needle.title || '').toLowerCase();
            });

            if (matchEntry) {
                const quoteRaw = String(matchEntry.quote || matchEntry.phrase || matchEntry.text || '');
                if (doesTextMatchPhrase(quoteRaw, needle.expected_phrase)) {
                    matchedThisNeedle = true;
                } else {
                    errors.push(`La cita JSON para "${needle.note_id}" no coincide con la frase esperada ("${needle.expected_phrase}")`);
                }
            }
        }

        // 2. Fallback sobre rawText si el JSON vino malformado por comillas internas o envuelto en Markdown
        if (!matchedThisNeedle && rawText.trim()) {
            const rawLower = rawText.toLowerCase();
            const mentionsNote = rawLower.includes(String(needle.note_id).toLowerCase())
                || rawLower.includes(String(needle.title).toLowerCase());
            const expectedNorm = normalizeTextForMatch(needle.expected_phrase);
            const rawNorm = normalizeTextForMatch(rawText);

            if (mentionsNote && expectedNorm && rawNorm.includes(expectedNorm)) {
                matchedThisNeedle = true;
            }
        }

        if (matchedThisNeedle) {
            matchedCount++;
        } else if (candidates.length === 0) {
            errors.push(`No se encontró cita válida para note_id="${needle.note_id}" en la respuesta`);
        } else if (!errors.some(e => e.includes(needle.note_id))) {
            errors.push(`Falta la aguja para note_id="${needle.note_id}" (title="${needle.title}")`);
        }
    }

    if (!effectivePayload && matchedCount < needles.length) {
        const rawLen = rawText.trim().length;
        errors.unshift(
            rawLen === 0
                ? 'Respuesta Turno 0 vacía (raw_len=0): GeminiBrowser no extrajo texto del turno'
                : `Respuesta Turno 0 no es un objeto JSON válido (raw_len=${rawLen})`
        );
    }

    // Verificar cobertura de total_notes_seen para detectar truncamientos silenciosos (ej. 105 de 167)
    let totalNotesSeen = null;
    let coverageOk = true;
    if (effectivePayload && !Array.isArray(effectivePayload) && effectivePayload.total_notes_seen !== undefined && effectivePayload.total_notes_seen !== null) {
        const parsedSeen = Number(effectivePayload.total_notes_seen);
        if (Number.isFinite(parsedSeen)) {
            totalNotesSeen = parsedSeen;
            if (expectedTotalNotes > 0) {
                const minExpected = Math.max(1, Math.floor(expectedTotalNotes * minNotesCoverageRatio));
                if (parsedSeen < minExpected) {
                    coverageOk = false;
                    errors.push(
                        `Cobertura incompleta en Turno 0: total_notes_seen=${parsedSeen} de ${expectedTotalNotes} ` +
                        `(mínimo esperado ${minExpected}, posible truncamiento del adjunto)`
                    );
                }
            }
        }
    }

    const isValid = matchedCount === needles.length && coverageOk;

    return {
        valid: isValid,
        matchedCount,
        expectedCount: needles.length,
        totalNotesSeen,
        parsedJson: effectivePayload,
        errors: isValid ? [] : errors
    };
}

/* =========================================================================
 * PASADA 1: Aliases (5-10 por nota, <40 chars) + note_role en 4 lotes
 * ========================================================================= */

function splitIntoBatches(items = [], numBatches = 4) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const total = items.length;
    const actualBatches = Math.max(1, Math.min(numBatches, total));
    const batchSize = Math.ceil(total / actualBatches);
    const batches = [];

    for (let i = 0; i < total; i += batchSize) {
        batches.push(items.slice(i, i + batchSize));
    }
    return batches;
}

function buildPass1BatchPrompt(batchNoteIds = [], batchIndex = 1, totalBatches = 4) {
    return [
        `PASADA 1 — LOTE ${batchIndex} DE ${totalBatches} (${batchNoteIds.length} notas).`,
        'Usando el `vault_bundle.xml` ya cargado en esta conversación, analiza ÚNICAMENTE las notas cuyo atributo `id` está en la siguiente lista:',
        JSON.stringify(batchNoteIds),
        '',
        'REGLAS ESTRICTAS:',
        '1. `note_id`: debe coincidir EXACTAMENTE con el `id` de la lista anterior.',
        `2. \`note_role\`: uno de ${JSON.stringify(VALID_NOTE_ROLES)}.`,
        '3. `aliases`: entre 5 y 10 sinónimos técnicos, acrónimos, comandos o disparadores semánticos específicos de esa nota.',
        '   - Cada alias debe tener `< 40` caracteres.',
        `   - PROHIBIDO usar palabras genéricas de stoplist: ${JSON.stringify(Array.from(ALIAS_STOPLIST))}.`,
        '',
        'Responde ÚNICAMENTE con JSON válido siguiendo este esquema:',
        JSON.stringify({
            notes: [
                {
                    note_id: batchNoteIds[0] || 'NUCLEO/Ejemplo.md',
                    note_role: 'specific_technical',
                    aliases: ['alias_especifico_1', 'alias_especifico_2', 'alias_especifico_3', 'alias_especifico_4', 'alias_especifico_5']
                }
            ]
        }, null, 2)
    ].join('\n');
}

function buildPass1RetryPrompt(missingNoteIds = []) {
    return [
        `REINTENTO FOCALIZADO DE PASADA 1 (${missingNoteIds.length} notas faltantes o truncadas).`,
        'La respuesta anterior omitió o truncó los siguientes `note_id`. Genera el JSON ÚNICAMENTE para estos IDs exactos:',
        JSON.stringify(missingNoteIds),
        '',
        `Recuerda: \`note_role\` en ${JSON.stringify(VALID_NOTE_ROLES)} y \`aliases\` (5 a 10 por nota, <40 caracteres, sin términos genéricos).`,
        'Responde SOLO con JSON válido: `{ "notes": [ { "note_id": "...", "note_role": "...", "aliases": ["..."] } ] }`.'
    ].join('\n');
}

function validatePass1Batch(payload, expectedNoteIds = [], rawTextFallback = '') {
    const errors = [];
    const expectedSet = new Set(expectedNoteIds.map(String));
    let effective = (payload && typeof payload === 'object') ? payload : null;
    if (!effective && rawTextFallback) {
        effective = extractJsonFromRawText(rawTextFallback);
    }

    const list = Array.isArray(effective)
        ? effective
        : (effective && Array.isArray(effective.notes) ? effective.notes : null);

    if (!list) {
        return {
            valid: false,
            items: [],
            byNoteId: new Map(),
            missingNoteIds: Array.from(expectedSet),
            errors: ['Pasada 1: el payload no contiene un arreglo "notes"']
        };
    }

    const byNoteId = new Map();

    for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        const noteId = String(entry.note_id || '').trim();
        if (!expectedSet.has(noteId)) {
            errors.push(`note_id inesperado o fuera del lote: "${noteId}"`);
            continue;
        }

        const role = String(entry.note_role || '').trim();
        if (!VALID_NOTE_ROLES.includes(role)) {
            errors.push(`note_role inválido para "${noteId}": "${role}"`);
            continue;
        }

        if (!Array.isArray(entry.aliases)) {
            errors.push(`aliases no es un arreglo para "${noteId}"`);
            continue;
        }

        const cleanAliases = entry.aliases
            .map(a => String(a || '').trim())
            .filter(a => a.length >= 2 && a.length < 40);

        if (cleanAliases.length === 0) {
            errors.push(`"${noteId}" no tiene aliases válidos (<40 chars)`);
            continue;
        }

        byNoteId.set(noteId, {
            note_id: noteId,
            note_role: role,
            aliases: cleanAliases.slice(0, 10)
        });
    }

    const missingNoteIds = expectedNoteIds.filter(id => !byNoteId.has(String(id)));

    return {
        valid: missingNoteIds.length === 0,
        items: Array.from(byNoteId.values()),
        byNoteId,
        missingNoteIds,
        errors
    };
}

/* =========================================================================
 * PASADA 2: Aristas Técnicas Faltantes
 * ========================================================================= */

function buildPass2Prompt(validNoteIds = [], blockedNoteIds = []) {
    return [
        'PASADA 2 — DESCUBRIMIENTO DE ARISTAS TÉCNICAS FALTANTES.',
        'Sobre el `vault_bundle.xml` cargado, identifica relaciones técnicas reales y específicas entre notas que aún no estén explícitamente conectadas.',
        '',
        'REGLAS ESTRICTAS:',
        `1. \`src_id\` y \`dst_id\` deben existir en la lista oficial de IDs y cumplir \`src_id !== dst_id\` (preferiblemente ordenados lexicográficamente \`src_id < dst_id\`).`,
        `2. \`relation\` debe ser uno de: ${JSON.stringify(VALID_EDGE_RELATIONS)}.`,
        '3. Máximo 4 aristas nuevas por nota.',
        '4. `confidence`: número entre `0.80` y `1.00` (solo reporta aristas con `confidence >= 0.80`).',
        '5. PROHIBIDO conectar notas con rol `general_philosophy` o índices maestros (`000 - Índice Maestro.md`).',
        blockedNoteIds.length > 0 ? `   Notas bloqueadas: ${JSON.stringify(blockedNoteIds)}` : '',
        '',
        'Responde ÚNICAMENTE con JSON válido con este esquema:',
        JSON.stringify({
            edges: [
                {
                    src_id: validNoteIds[0] || 'NUCLEO/NotaA.md',
                    dst_id: validNoteIds[1] || 'OPERACIONES/NotaB.md',
                    relation: 'integrates_with',
                    confidence: 0.92,
                    reason: 'Justificación técnica concreta basada en el contenido de ambas notas'
                }
            ]
        }, null, 2)
    ].filter(Boolean).join('\n');
}

function validatePass2Response(payload, {
    validNoteIds = null,
    blockedNoteIds = null,
    minConfidence = 0.80,
    maxPerNote = 4,
    rawTextFallback = ''
} = {}) {
    const errors = [];
    const rejected = [];
    let effective = (payload && typeof payload === 'object') ? payload : null;
    if (!effective && rawTextFallback) {
        effective = extractJsonFromRawText(rawTextFallback);
    }

    const list = Array.isArray(effective)
        ? effective
        : (effective && Array.isArray(effective.edges) ? effective.edges : null);

    if (!list) {
        return {
            valid: false,
            edges: [],
            rejected: [],
            errors: ['Pasada 2: el payload no contiene un arreglo "edges"']
        };
    }

    const validSet = validNoteIds ? new Set(Array.from(validNoteIds).map(String)) : null;
    const blockedSet = blockedNoteIds ? new Set(Array.from(blockedNoteIds).map(String)) : new Set();
    for (const idxName of MASTER_INDEX_NAMES) blockedSet.add(idxName);

    const candidates = [];
    for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        const srcRaw = String(raw.src_id || '').trim();
        const dstRaw = String(raw.dst_id || '').trim();
        const relation = String(raw.relation || '').trim();
        const confidence = Number(raw.confidence);
        const reason = String(raw.reason || '').trim();

        if (!srcRaw || !dstRaw) {
            rejected.push({ edge: raw, reason: 'missing_src_or_dst' });
            continue;
        }
        if (srcRaw === dstRaw) {
            rejected.push({ edge: raw, reason: 'self_loop' });
            continue;
        }
        if (validSet && (!validSet.has(srcRaw) || !validSet.has(dstRaw))) {
            rejected.push({ edge: raw, reason: 'referential_integrity' });
            continue;
        }
        if (blockedSet.has(srcRaw) || blockedSet.has(dstRaw)) {
            rejected.push({ edge: raw, reason: 'blocked_philosophy_or_index' });
            continue;
        }
        if (!VALID_EDGE_RELATIONS.includes(relation)) {
            rejected.push({ edge: raw, reason: `invalid_relation:${relation}` });
            continue;
        }
        if (!Number.isFinite(confidence) || confidence < minConfidence || confidence > 1.0) {
            rejected.push({ edge: raw, reason: `low_or_invalid_confidence:${raw.confidence}` });
            continue;
        }

        const [src_id, dst_id] = srcRaw < dstRaw ? [srcRaw, dstRaw] : [dstRaw, srcRaw];
        candidates.push({ src_id, dst_id, relation, confidence, reason });
    }

    candidates.sort((a, b) => b.confidence - a.confidence);

    const seenPairs = new Set();
    const countPerNote = new Map();
    const accepted = [];

    for (const edge of candidates) {
        const pairKey = `${edge.src_id}:::${edge.dst_id}`;
        if (seenPairs.has(pairKey)) continue;

        const srcCount = countPerNote.get(edge.src_id) || 0;
        const dstCount = countPerNote.get(edge.dst_id) || 0;
        if (srcCount >= maxPerNote || dstCount >= maxPerNote) {
            rejected.push({ edge, reason: 'max_edges_per_note_exceeded' });
            continue;
        }

        seenPairs.add(pairKey);
        countPerNote.set(edge.src_id, srcCount + 1);
        countPerNote.set(edge.dst_id, dstCount + 1);
        accepted.push(edge);
    }

    return {
        valid: true,
        edges: accepted,
        rejected,
        errors
    };
}

/* =========================================================================
 * PASADA 3: Merges, Contradicciones (con citas literales), Stale or Empty
 * ========================================================================= */

function buildPass3Prompt() {
    return [
        'PASADA 3 — AUDITORÍA DE CONTRADICCIONES, FUSIONES Y OBSOLESCENCIA.',
        'Analiza el `vault_bundle.xml` para detectar:',
        '1. `merges`: notas duplicadas o fragmentadas que deberían fusionarse en una nota primaria.',
        '2. `contradictions`: contradicciones técnicas reales entre dos notas (puertos, modelos, rutas, configuraciones).',
        '   - OBLIGATORIO incluir `quote_a` y `quote_b` con las citas literales exactas de ambas notas.',
        '3. `stale_or_empty`: notas vacías, placeholders obsoletos o información claramente deprecada.',
        '',
        'Responde ÚNICAMENTE con JSON válido con este esquema exacto:',
        JSON.stringify({
            merges: [
                {
                    primary_id: 'OPERACIONES/NotaPrincipal.md',
                    duplicate_ids: ['OPERACIONES/NotaDuplicada.md'],
                    reason: 'Explicación de por qué cubren exactamente el mismo componente'
                }
            ],
            contradictions: [
                {
                    note_a: 'NUCLEO/Nota1.md',
                    quote_a: 'Cita literal exacta en Nota1',
                    note_b: 'OPERACIONES/Nota2.md',
                    quote_b: 'Cita literal exacta en Nota2',
                    description: 'Descripción concisa del conflicto técnico'
                }
            ],
            stale_or_empty: [
                {
                    note_id: 'OPERACIONES/NotaVieja.md',
                    issue: 'Descripción de obsolescencia o vacío',
                    recommendation: 'archivar | actualizar | fusionar'
                }
            ]
        }, null, 2)
    ].join('\n');
}

function validatePass3Response(payload, { validNoteIds = null, rawTextFallback = '' } = {}) {
    const errors = [];
    let effective = (payload && typeof payload === 'object' && !Array.isArray(payload)) ? payload : null;
    if (!effective && rawTextFallback) {
        const extracted = extractJsonFromRawText(rawTextFallback);
        if (extracted && typeof extracted === 'object' && !Array.isArray(extracted)) {
            effective = extracted;
        }
    }

    if (!effective) {
        return {
            valid: false,
            data: { merges: [], contradictions: [], stale_or_empty: [] },
            errors: ['Pasada 3: el payload no es un objeto JSON válido']
        };
    }

    if (!Array.isArray(effective.merges) || !Array.isArray(effective.contradictions) || !Array.isArray(effective.stale_or_empty)) {
        return {
            valid: false,
            data: { merges: [], contradictions: [], stale_or_empty: [] },
            errors: ['Pasada 3: faltan arreglos obligatorios (merges, contradictions, stale_or_empty)']
        };
    }

    const validSet = validNoteIds ? new Set(Array.from(validNoteIds).map(String)) : null;

    const merges = [];
    for (const m of effective.merges) {
        if (!m || typeof m !== 'object') continue;
        const primaryId = String(m.primary_id || '').trim();
        const dupIds = Array.isArray(m.duplicate_ids)
            ? m.duplicate_ids.map(d => String(d || '').trim()).filter(Boolean)
            : [];
        if (!primaryId || dupIds.length === 0) continue;
        if (validSet && (!validSet.has(primaryId) || dupIds.some(d => !validSet.has(d)))) {
            errors.push(`Merge descartado por ID inexistente: ${primaryId}`);
            continue;
        }
        merges.push({
            primary_id: primaryId,
            duplicate_ids: dupIds,
            reason: String(m.reason || '').trim()
        });
    }

    const contradictions = [];
    for (const c of effective.contradictions) {
        if (!c || typeof c !== 'object') continue;
        const noteA = String(c.note_a || '').trim();
        const noteB = String(c.note_b || '').trim();
        const quoteA = String(c.quote_a || '').trim();
        const quoteB = String(c.quote_b || '').trim();
        const description = String(c.description || '').trim();

        if (!noteA || !noteB || !quoteA || !quoteB) {
            errors.push(`Contradicción descartada por falta de citas literales (${noteA} vs ${noteB})`);
            continue;
        }
        if (validSet && (!validSet.has(noteA) || !validSet.has(noteB))) {
            errors.push(`Contradicción descartada por ID inexistente (${noteA} vs ${noteB})`);
            continue;
        }
        contradictions.push({
            note_a: noteA,
            quote_a: quoteA,
            note_b: noteB,
            quote_b: quoteB,
            description
        });
    }

    const staleOrEmpty = [];
    for (const s of effective.stale_or_empty) {
        if (!s || typeof s !== 'object') continue;
        const noteId = String(s.note_id || '').trim();
        const issue = String(s.issue || '').trim();
        if (!noteId || !issue) continue;
        if (validSet && !validSet.has(noteId)) {
            errors.push(`Stale descartado por ID inexistente: ${noteId}`);
            continue;
        }
        staleOrEmpty.push({
            note_id: noteId,
            issue,
            recommendation: String(s.recommendation || 'revisar').trim()
        });
    }

    return {
        valid: true,
        data: {
            merges,
            contradictions,
            stale_or_empty: staleOrEmpty
        },
        errors
    };
}

/* =========================================================================
 * PASADA 4: Auditoría de Taxonomía, Monolitos y Huérfanas
 * ========================================================================= */

function buildPass4Prompt() {
    return [
        'PASADA 4 — AUDITORÍA DE TAXONOMÍA, MONOLITOS Y NOTAS HUÉRFANAS.',
        'Analiza la organización estructural del `vault_bundle.xml` y reporta:',
        '1. `taxonomy_issues`: notas ubicadas en una carpeta incorrecta según su contenido.',
        '2. `monoliths`: notas excesivamente extensas o que mezclan múltiples temas independientes y deberían dividirse.',
        '3. `orphans`: notas aisladas del grafo que carecen de enlaces salientes/entrantes y a qué notas existentes deberían vincularse.',
        '',
        'Responde ÚNICAMENTE con JSON válido con este esquema exacto:',
        JSON.stringify({
            taxonomy_issues: [
                {
                    note_id: 'OPERACIONES/Herramientas/Nota.md',
                    current_folder: 'OPERACIONES/Herramientas',
                    suggested_folder: 'OPERACIONES/Conceptos',
                    reason: 'Motivo taxonómico'
                }
            ],
            monoliths: [
                {
                    note_id: 'OPERACIONES/Proyectos/NotaGrande.md',
                    suggested_splits: ['Subtema A', 'Subtema B'],
                    reason: 'Motivo de división'
                }
            ],
            orphans: [
                {
                    note_id: 'OPERACIONES/Conceptos/NotaAislada.md',
                    suggested_links: ['NUCLEO/07_API_y_Herramientas.md'],
                    reason: 'Motivo de conexión'
                }
            ]
        }, null, 2)
    ].join('\n');
}

function validatePass4Response(payload, { validNoteIds = null, rawTextFallback = '' } = {}) {
    const errors = [];
    let effective = (payload && typeof payload === 'object' && !Array.isArray(payload)) ? payload : null;
    if (!effective && rawTextFallback) {
        const extracted = extractJsonFromRawText(rawTextFallback);
        if (extracted && typeof extracted === 'object' && !Array.isArray(extracted)) {
            effective = extracted;
        }
    }

    if (!effective) {
        return {
            valid: false,
            data: { taxonomy_issues: [], monoliths: [], orphans: [] },
            errors: ['Pasada 4: el payload no es un objeto JSON válido']
        };
    }

    if (!Array.isArray(effective.taxonomy_issues) || !Array.isArray(effective.monoliths) || !Array.isArray(effective.orphans)) {
        return {
            valid: false,
            data: { taxonomy_issues: [], monoliths: [], orphans: [] },
            errors: ['Pasada 4: faltan arreglos obligatorios (taxonomy_issues, monoliths, orphans)']
        };
    }

    const validSet = validNoteIds ? new Set(Array.from(validNoteIds).map(String)) : null;

    const taxonomyIssues = effective.taxonomy_issues
        .filter(t => t && typeof t === 'object' && t.note_id && (!validSet || validSet.has(String(t.note_id).trim())))
        .map(t => ({
            note_id: String(t.note_id).trim(),
            current_folder: String(t.current_folder || '').trim(),
            suggested_folder: String(t.suggested_folder || '').trim(),
            reason: String(t.reason || '').trim()
        }));

    const monoliths = effective.monoliths
        .filter(m => m && typeof m === 'object' && m.note_id && (!validSet || validSet.has(String(m.note_id).trim())))
        .map(m => ({
            note_id: String(m.note_id).trim(),
            suggested_splits: Array.isArray(m.suggested_splits) ? m.suggested_splits.map(String) : [],
            reason: String(m.reason || '').trim()
        }));

    const orphans = effective.orphans
        .filter(o => o && typeof o === 'object' && o.note_id && (!validSet || validSet.has(String(o.note_id).trim())))
        .map(o => ({
            note_id: String(o.note_id).trim(),
            suggested_links: Array.isArray(o.suggested_links) ? o.suggested_links.map(String) : [],
            reason: String(o.reason || '').trim()
        }));

    return {
        valid: true,
        data: {
            taxonomy_issues: taxonomyIssues,
            monoliths,
            orphans
        },
        errors
    };
}

module.exports = {
    VALID_NOTE_ROLES,
    VALID_EDGE_RELATIONS,
    ALIAS_STOPLIST,
    MASTER_INDEX_NAMES,
    normalizeTextForMatch,
    tryParseJsonWithMinorRepairs,
    extractBalancedJsonCandidates,
    extractJsonFromRawText,
    extractDistinctivePhrase,
    selectHaystackNeedles,
    buildTurn0NeedlePrompt,
    validateTurn0NeedleResponse,
    splitIntoBatches,
    buildPass1BatchPrompt,
    buildPass1RetryPrompt,
    validatePass1Batch,
    buildPass2Prompt,
    validatePass2Response,
    buildPass3Prompt,
    validatePass3Response,
    buildPass4Prompt,
    validatePass4Response
};

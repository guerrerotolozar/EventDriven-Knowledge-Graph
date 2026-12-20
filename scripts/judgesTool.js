#!/usr/bin/env node
/**
 * scripts/judgesTool.js
 *
 * Helper ligero de descubrimiento progresivo sobre `.judges/` (sin dependencias externas,
 * sin llamadas a LLM). Inspirado en el patrón `search` / `describe` de Cloudflare Code Mode
 * sin introducir runtimes ni sandboxes pesados para un catálogo local en crecimiento.
 *
 * Uso CLI:
 *   node scripts/judgesTool.js list [--json]
 *   node scripts/judgesTool.js check-scope --files <a,b> [--topic "<tema>"] [--json]
 *   node scripts/judgesTool.js search [--files <a,b>] [--topic "<tema>"] [--limit <n>] [--json]
 *   node scripts/judgesTool.js describe --judge <id> [--rules <1,3,9-13>] [--compact] [--json]
 */

'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_JUDGES_DIR = process.env.JUDGES_DIR
    ? path.resolve(process.env.JUDGES_DIR)
    : path.resolve(__dirname, '..', '.judges');

// Rutas críticas de @cerebro que activan pre-flight y mapeo inicial a jueces/reglas prioritarias
const FILE_DOMAIN_RULES = [
    {
        pattern: /(?:^|\/)linTS\.js$/i,
        domain: 'bandits_lints',
        judges: {
            judge_2_bandits: [1, 2, 3, 4, 5, 6, 12, 13, 14],
            judge_1_evals: [1, 2, 3, 7]
        }
    },
    {
        pattern: /(?:^|\/)cognitiveStore\.js$/i,
        domain: 'cognitive_memory_ledger_fts',
        judges: {
            judge_1_evals: [1, 2, 3, 5, 7, 8, 13],
            judge_2_bandits: [2, 12, 13, 14],
            judge_3_ir: [1, 4, 5, 6, 9, 10, 14],
            judge_4_harness: [4, 6, 7, 14]
        }
    },
    {
        pattern: /(?:^|\/)memoryService\.js$/i,
        domain: 'hybrid_rag_retrieval',
        judges: {
            judge_3_ir: [1, 3, 4, 5, 6, 7, 14],
            judge_1_evals: [1, 2, 3, 5, 8],
            judge_2_bandits: [2, 12, 14],
            judge_4_harness: [4, 6, 7]
        }
    },
    {
        pattern: /(?:^|\/)emergingTopicsService\.js$/i,
        domain: 'emerging_drafts_distiller',
        judges: {
            judge_3_ir: [5, 11, 14],
            judge_4_harness: [1, 4, 6, 7, 12],
            judge_2_bandits: [13],
            judge_1_evals: [13]
        }
    },
    {
        pattern: /(?:^|\/)vectorStore\.js$/i,
        domain: 'vector_embeddings_store',
        judges: {
            judge_3_ir: [5, 6, 7, 14],
            judge_4_harness: [6, 7]
        }
    },
    {
        pattern: /(?:^|\/)(?:toolLifecycleService|projectLifecycleService|reconcilerService)\.js$/i,
        domain: 'lifecycle_reconciler_weights',
        judges: {
            judge_4_harness: [1, 4, 6, 7, 11, 12, 14],
            judge_3_ir: [5, 6, 11, 14],
            judge_1_evals: [1, 5, 7, 8, 13]
        }
    },
    {
        pattern: /(?:^|\/)(?:agyLifecycleHook|memoryController)\.js$/i,
        domain: 'hooks_controllers_resilience',
        judges: {
            judge_4_harness: [1, 4, 7, 10, 11, 12, 13, 14],
            judge_1_evals: [9, 13]
        }
    },
    {
        pattern: /(?:^|\/)mcp\/.*\.js$/i,
        domain: 'mcp_tools_permissions',
        judges: {
            judge_4_harness: [7, 8, 9, 10, 11, 12, 13]
        }
    },
    {
        pattern: /(?:^|\/)vaultFs\.js$/i,
        domain: 'vault_filesystem_security',
        judges: {
            judge_4_harness: [7, 11, 12]
        }
    },
    {
        pattern: /(?:^|\/)index\.js$/i,
        domain: 'http_entry_auth',
        judges: {
            judge_4_harness: [1, 10, 11, 12]
        }
    },
    {
        pattern: /(?:^|\/)scripts\/remodel\/.*\.js$/i,
        domain: 'vault_remodel_pipeline',
        judges: {
            judge_3_ir: [1, 5, 6, 11, 13, 14],
            judge_4_harness: [1, 2, 7, 11, 14],
            judge_1_evals: [7, 11, 13]
        }
    }
];

// Extensiones / rutas claramente cosméticas o CRUD triviales (no requieren pre-flight salvo topic cognitivo)
const NON_COGNITIVE_FILE_PATTERNS = [
    /\.(?:css|scss|less|svg|png|jpg|jpeg|webp|ico|drawio)$/i,
    /(?:^|\/)(?:README|CHANGELOG|LICENSE)\.md$/i,
    /(?:^|\/)\.gitignore$/i,
    /(?:^|\/)\.dockerignore$/i
];

// Palabras clave semánticas (normalizadas sin acentos) para enriquecer búsqueda por tema
const TOPIC_HINTS = [
    {
        keywords: ['eval', 'metrica', 'calibracion', 'ece', 'temperature', 'implicito', 'feedback', 'pass', 'fail', 'likert', 'precision', 'recall', 'pr-auc', 'accuracy', 'juez', 'traza', 'outcome', 'ledger', 'lru', 'cosnext'],
        judge: 'judge_1_evals'
    },
    {
        keywords: ['bandit', 'lints', 'linucb', 'thompson', 'cholesky', 'reward', 'contrafactual', 'counterfactual', 'gamma', 'exploracion', 'greedy', 'cold-start', 'ridge', 'propensity', 'ips', 'brazo', 'arm', 'sherman', 'non-stationary', 'no estacionar'],
        judge: 'judge_2_bandits'
    },
    {
        keywords: ['rag', 'bm25', 'fts', 'fts5', 'rrf', 'embedding', 'vector', 'lancedb', 'cosine', 'coseno', 'rerank', 'cross-encoder', 'grafo', 'hebb', 'hebbian', 'bitemporal', 'bi-temporal', 'leiden', 'chunk', 'peso', 'weight', 'media_similarity', 'timedecay', 'time-decay', 'retrieval', 'busqueda'],
        judge: 'judge_3_ir'
    },
    {
        keywords: ['agente', 'agent', 'harness', 'arnes', 'hook', 'mcp', 'permiso', 'seguridad', 'security', 'api_key', 'path', 'ruta', 'cola', 'reintento', 'retry', 'tailscale', 'hitl', 'human', 'compuerta', 'checkpointer', 'determinista', 'react', 'guardrail', 'memoria de trabajo', 'episodica', 'semantica', 'acl', 'roots', 'lock'],
        judge: 'judge_4_harness'
    }
];

function normalizeText(str) {
    return String(str || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
}

function tokenize(str) {
    const norm = normalizeText(str);
    const tokens = norm.match(/[a-z0-9_.-]{2,}/g) || [];
    const stopwords = new Set([
        'de', 'la', 'el', 'en', 'los', 'las', 'un', 'una', 'unos', 'unas', 'por', 'para',
        'con', 'sin', 'del', 'al', 'se', 'su', 'sus', 'que', 'como', 'sobre', 'entre',
        'the', 'and', 'for', 'with', 'from', 'into', 'this', 'that', 'file', 'files', 'src', 'js'
    ]);
    return Array.from(new Set(tokens.filter(t => !stopwords.has(t))));
}

function normalizePath(p) {
    return String(p || '').replace(/\\/g, '/').replace(/^\.\/+/, '').trim();
}

/**
 * Parsea un documento `.md` de `.judges/` en estructura indexable.
 * Tolera encabezados `##` o `###` y variaciones menores de etiqueta (`Por qué` / `Por me`).
 */
function parseJudgeFile(filePath) {
    const raw = fs.readFileSync(filePath, 'utf8');
    const fileName = path.basename(filePath);
    const baseName = path.basename(filePath, '.md');
    const id = baseName.toLowerCase();

    const titleMatch = raw.match(/^#\s+(.+)$/m);
    const title = titleMatch ? titleMatch[1].trim() : baseName;

    const scopeMatch = raw.match(/^>\s*\*\*Ámbito de Aplicación:\*\*\s*(.+)$/mi)
        || raw.match(/^>\s*\*\*Ambito de Aplicacion:\*\*\s*(.+)$/mi);
    const scope = scopeMatch ? scopeMatch[1].trim() : '';

    // Extraer alias cortos convenientes (ej. JUDGE_2_BANDITS -> ['judge_2_bandits', 'judge_2', '2', 'bandits'])
    const aliases = new Set([id, baseName.toLowerCase().replace(/_/g, '-')]);
    const partsMatch = id.match(/^judge_(\d+)_(.+)$/);
    if (partsMatch) {
        aliases.add(partsMatch[1]);
        aliases.add(`judge_${partsMatch[1]}`);
        aliases.add(`j${partsMatch[1]}`);
        aliases.add(partsMatch[2]);
    }

    const lines = raw.split(/\r?\n/);
    const ruleStarts = [];
    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/^#{2,3}\s+Regla\s+#(\d+)\s*[—–-]\s*(.+)$/);
        if (m) {
            ruleStarts.push({
                lineIndex: i,
                number: Number(m[1]),
                title: m[2].trim()
            });
        }
    }

    const rules = [];
    for (let idx = 0; idx < ruleStarts.length; idx++) {
        const start = ruleStarts[idx];
        const endLine = idx + 1 < ruleStarts.length ? ruleStarts[idx + 1].lineIndex : lines.length;
        let blockLines = lines.slice(start.lineIndex, endLine);
        while (blockLines.length > 0 && /^(\s*|---)\s*$/.test(blockLines[blockLines.length - 1])) {
            blockLines.pop();
        }
        const block = blockLines.join('\n').trim();

        const extractField = (regex) => {
            const m = block.match(regex);
            return m ? m[1].trim() : '';
        };

        const exemption = extractField(/\*\*Exenci[oó]n:\*\*\s*([\s\S]*?)(?=\n\s*\*\*(?:Rechazar|Exigir|Por)\b|$)/i);
        const reject = extractField(/\*\*Rechazar si:\*\*\s*([\s\S]*?)(?=\n\s*\*\*(?:Exigir|Por)\b|$)/i);
        const requireInstead = extractField(/\*\*Exigir en su lugar:\*\*\s*([\s\S]*?)(?=\n\s*\*\*Por\b|$)/i);
        const why = extractField(/\*\*Por (?:qu[eé]|me)[^:]*:\*\*\s*([\s\S]*?)$/i);

        rules.push({
            number: start.number,
            title: start.title,
            hasExemption: Boolean(exemption),
            exemption,
            reject,
            require: requireInstead,
            why,
            rawMarkdown: block,
            searchBlob: normalizeText(`${start.title} ${exemption} ${reject} ${requireInstead} ${why}`)
        });
    }

    return {
        id,
        fileName,
        filePath,
        title,
        scope,
        aliases: Array.from(aliases),
        rules
    };
}

/**
 * Carga dinámicamente todos los `.md` en `.judges/`.
 */
function loadCatalog(judgesDir = DEFAULT_JUDGES_DIR) {
    if (!fs.existsSync(judgesDir)) {
        return [];
    }
    const entries = fs.readdirSync(judgesDir)
        .filter(f => f.toLowerCase().endsWith('.md'))
        .sort((a, b) => a.localeCompare(b));

    return entries.map(f => parseJudgeFile(path.join(judgesDir, f)));
}

function resolveJudge(catalog, judgeQuery) {
    if (!judgeQuery) return null;
    const q = normalizeText(judgeQuery).replace(/\.md$/, '');
    return catalog.find(j => j.id === q || j.aliases.includes(q) || j.fileName.toLowerCase() === q)
        || catalog.find(j => j.id.includes(q))
        || null;
}

/**
 * Parsea listas de reglas tipo "1,3,9-13".
 */
function parseRuleNumbers(rulesArg) {
    if (!rulesArg) return null;
    const result = new Set();
    const parts = String(rulesArg).split(',').map(s => s.trim()).filter(Boolean);
    for (const part of parts) {
        const range = part.match(/^(\d+)\s*-\s*(\d+)$/);
        if (range) {
            const a = Number(range[1]);
            const b = Number(range[2]);
            const [lo, hi] = a <= b ? [a, b] : [b, a];
            for (let n = lo; n <= hi; n++) result.add(n);
        } else if (/^\d+$/.test(part)) {
            result.add(Number(part));
        }
    }
    return Array.from(result).sort((a, b) => a - b);
}

/**
 * Evalúa si un cambio (archivos + tema) requiere invocar el pre-flight cognitivo.
 */
function checkScope({ files = [], topic = '' }, catalog) {
    const normFiles = files.map(normalizePath).filter(Boolean);
    const normTopic = normalizeText(topic);

    const matchedDomains = [];
    const suggestedJudges = new Set();

    for (const f of normFiles) {
        for (const entry of FILE_DOMAIN_RULES) {
            if (entry.pattern.test(f)) {
                matchedDomains.push({ file: f, domain: entry.domain });
                for (const jId of Object.keys(entry.judges)) {
                    suggestedJudges.add(jId);
                }
            }
        }
        // Cualquier módulo bajo src/modules/memory, src/modules/reconciler, src/core/vectorStore, src/hooks, src/mcp
        if (/src\/(?:modules\/(?:memory|reconciler)|hooks|mcp)\//i.test(f) && !matchedDomains.some(m => m.file === f)) {
            matchedDomains.push({ file: f, domain: 'cerebro_core_module' });
            suggestedJudges.add('judge_4_harness');
        }
    }

    const matchedTopicJudges = [];
    if (normTopic) {
        for (const hint of TOPIC_HINTS) {
            const hits = hint.keywords.filter(kw => normTopic.includes(kw));
            if (hits.length > 0) {
                matchedTopicJudges.push({ judge: hint.judge, hits });
                suggestedJudges.add(hint.judge);
            }
        }
    }

    const allNonCognitive = normFiles.length > 0
        && normFiles.every(f => NON_COGNITIVE_FILE_PATTERNS.some(re => re.test(f)));

    const requiresPreflight = matchedDomains.length > 0 || matchedTopicJudges.length > 0;
    const validSuggested = Array.from(suggestedJudges).filter(id => catalog.some(j => j.id === id));

    let reason;
    if (requiresPreflight) {
        const parts = [];
        if (matchedDomains.length > 0) {
            parts.push(`archivos críticos (${matchedDomains.map(m => `${m.file} -> ${m.domain}`).join(', ')})`);
        }
        if (matchedTopicJudges.length > 0) {
            parts.push(`tema cognitivo/agéntico (${matchedTopicJudges.map(t => `${t.judge}: [${t.hits.slice(0, 4).join(', ')}]`).join('; ')})`);
        }
        reason = `Requiere pre-flight por ${parts.join(' y ')}.`;
    } else if (allNonCognitive) {
        reason = 'Cambio cosmético/documental fuera del núcleo cognitivo; omitir pre-flight.';
    } else {
        reason = 'Sin señales de lógica de memoria, RAG, bandits, evals o arneses/seguridad; omitir pre-flight salvo duda arquitectónica.';
    }

    const nextCmdParts = ['node scripts/judgesTool.js search'];
    if (normFiles.length > 0) nextCmdParts.push(`--files "${normFiles.join(',')}"`);
    if (topic) nextCmdParts.push(`--topic "${String(topic).replace(/"/g, '\\"')}"`);

    return {
        requires_preflight: requiresPreflight,
        reason,
        matched_domains: matchedDomains,
        suggested_judges: validSuggested,
        next_command: requiresPreflight ? nextCmdParts.join(' ') : null
    };
}

/**
 * Descubrimiento progresivo: devuelve solo qué jueces y qué reglas concretas aplican.
 */
function searchCatalog({ files = [], topic = '', limit = 6 }, catalog) {
    const normFiles = files.map(normalizePath).filter(Boolean);
    const normTopic = normalizeText(topic);
    const topicTokens = tokenize(topic);
    const fileTokens = tokenize(normFiles.map(f => path.basename(f, path.extname(f))).join(' '));
    const queryTokens = Array.from(new Set([...topicTokens, ...fileTokens]));

    // Puntuación base por archivo y por topic hints
    const fileBoosts = new Map(); // judgeId -> Set(ruleNumbers)
    for (const f of normFiles) {
        for (const entry of FILE_DOMAIN_RULES) {
            if (entry.pattern.test(f)) {
                for (const [jId, rNums] of Object.entries(entry.judges)) {
                    if (!fileBoosts.has(jId)) fileBoosts.set(jId, new Set());
                    for (const n of rNums) fileBoosts.get(jId).add(n);
                }
            }
        }
    }

    const topicJudgeBoost = new Map();
    for (const hint of TOPIC_HINTS) {
        const hits = hint.keywords.filter(kw => normTopic.includes(kw));
        if (hits.length > 0) {
            topicJudgeBoost.set(hint.judge, (topicJudgeBoost.get(hint.judge) || 0) + hits.length * 2);
        }
    }

    const matches = [];
    for (const judge of catalog) {
        const boostedRuleNums = fileBoosts.get(judge.id) || new Set();
        const jBoost = topicJudgeBoost.get(judge.id) || 0;

        const scoredRules = [];
        for (const rule of judge.rules) {
            let score = 0;
            const reasons = [];

            if (boostedRuleNums.has(rule.number)) {
                score += 6;
                reasons.push('file-map');
            }

            let titleHits = 0;
            let bodyHits = 0;
            const normTitle = normalizeText(rule.title);
            for (const tok of queryTokens) {
                if (normTitle.includes(tok)) {
                    titleHits++;
                } else if (rule.searchBlob.includes(tok)) {
                    bodyHits++;
                }
            }

            if (titleHits > 0) {
                score += titleHits * 4;
                reasons.push(`title:${titleHits}`);
            }
            if (bodyHits > 0) {
                score += Math.min(bodyHits * 2, 8);
                reasons.push(`body:${bodyHits}`);
            }

            if (score > 0 && jBoost > 0) {
                score += Math.min(jBoost, 4);
            }

            if (score > 0) {
                scoredRules.push({
                    number: rule.number,
                    title: rule.title,
                    has_exemption: rule.hasExemption,
                    score,
                    reasons
                });
            }
        }

        // Si un juez tuvo boost fuerte de tema pero 0 reglas con tokens literales, incluir top 3 reglas por defecto
        if (scoredRules.length === 0 && jBoost >= 2) {
            for (const rule of judge.rules.slice(0, 3)) {
                scoredRules.push({
                    number: rule.number,
                    title: rule.title,
                    has_exemption: rule.hasExemption,
                    score: jBoost,
                    reasons: ['topic-domain']
                });
            }
        }

        if (scoredRules.length > 0) {
            scoredRules.sort((a, b) => b.score - a.score || a.number - b.number);
            const selected = scoredRules.slice(0, limit);
            const totalScore = selected.reduce((acc, r) => acc + r.score, 0);
            const ruleList = selected.map(r => r.number).sort((a, b) => a - b);

            matches.push({
                judge_id: judge.id,
                file: judge.fileName,
                title: judge.title,
                scope: judge.scope,
                relevance_score: totalScore,
                rules: selected,
                describe_command: `node scripts/judgesTool.js describe --judge ${judge.id} --rules ${ruleList.join(',')}`
            });
        }
    }

    matches.sort((a, b) => b.relevance_score - a.relevance_score || a.judge_id.localeCompare(b.judge_id));

    return {
        query: { files: normFiles, topic },
        catalog_size: catalog.length,
        matches
    };
}

/**
 * Devuelve únicamente las reglas solicitadas de un juez específico.
 */
function describeJudge({ judgeQuery, rulesArg = null, compact = false }, catalog) {
    const judge = resolveJudge(catalog, judgeQuery);
    if (!judge) {
        return {
            error: `Juez no encontrado: "${judgeQuery}". Disponibles: ${catalog.map(j => j.id).join(', ')}`
        };
    }

    const requestedNumbers = parseRuleNumbers(rulesArg);
    let selectedRules = judge.rules;
    const missingRules = [];

    if (requestedNumbers && requestedNumbers.length > 0) {
        const byNum = new Map(judge.rules.map(r => [r.number, r]));
        selectedRules = [];
        for (const n of requestedNumbers) {
            if (byNum.has(n)) {
                selectedRules.push(byNum.get(n));
            } else {
                missingRules.push(n);
            }
        }
    }

    return {
        judge_id: judge.id,
        file: judge.fileName,
        title: judge.title,
        scope: judge.scope,
        missing_rules: missingRules,
        rules: selectedRules.map(r => compact ? {
            number: r.number,
            title: r.title,
            exemption: r.exemption || null,
            reject: r.reject,
            require: r.require
        } : {
            number: r.number,
            title: r.title,
            exemption: r.exemption || null,
            reject: r.reject,
            require: r.require,
            why: r.why
        })
    };
}

/* ===========================
 * Parsing de argumentos y formateo compacto
 * =========================== */

function parseCliArgs(argv) {
    const args = argv.slice(2);
    const command = args[0] && !args[0].startsWith('-') ? args[0] : 'help';
    const opts = {
        files: [],
        topic: '',
        judge: '',
        rules: '',
        limit: 6,
        dir: DEFAULT_JUDGES_DIR,
        json: false,
        compact: false
    };

    for (let i = command === 'help' ? 0 : 1; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--json') {
            opts.json = true;
        } else if (arg === '--compact') {
            opts.compact = true;
        } else if (arg === '--files' && args[i + 1]) {
            const val = args[++i];
            opts.files.push(...val.split(',').map(s => s.trim()).filter(Boolean));
        } else if (arg === '--topic' && args[i + 1]) {
            opts.topic = args[++i];
        } else if (arg === '--judge' && args[i + 1]) {
            opts.judge = args[++i];
        } else if (arg === '--rules' && args[i + 1]) {
            opts.rules = args[++i];
        } else if (arg === '--limit' && args[i + 1]) {
            const parsed = Number(args[++i]);
            if (Number.isInteger(parsed) && parsed > 0) opts.limit = parsed;
        } else if (arg === '--dir' && args[i + 1]) {
            opts.dir = path.resolve(args[++i]);
        } else if (arg === '--help' || arg === '-h') {
            return { command: 'help', opts };
        }
    }

    return { command, opts };
}

function formatListText(catalog) {
    if (catalog.length === 0) return 'No se encontraron jueces en .judges/.';
    const out = [`Catálogo de Jueces (${catalog.length} documentos):`];
    for (const j of catalog) {
        out.push(`- ${j.id} (${j.rules.length} reglas) | ${j.title}`);
        if (j.scope) out.push(`  Ámbito: ${j.scope}`);
    }
    return out.join('\n');
}

function formatCheckScopeText(res) {
    const lines = [
        `Pre-flight requerido: ${res.requires_preflight ? 'SI' : 'NO'}`,
        `Motivo: ${res.reason}`
    ];
    if (res.suggested_judges.length > 0) {
        lines.push(`Jueces sugeridos: ${res.suggested_judges.join(', ')}`);
    }
    if (res.next_command) {
        lines.push(`Siguiente paso: ${res.next_command}`);
    }
    return lines.join('\n');
}

function formatSearchText(res) {
    if (res.matches.length === 0) {
        return 'Sin coincidencias en .judges/ para los criterios dados. Usa `list` para ver el catálogo completo.';
    }
    const lines = [];
    for (const m of res.matches) {
        lines.push(`[${m.judge_id}] ${m.title}`);
        if (m.scope) lines.push(`  Ámbito: ${m.scope}`);
        for (const r of m.rules) {
            const tag = r.has_exemption ? ' [EXENCIÓN]' : '';
            lines.push(`  - #${r.number}: ${r.title}${tag}`);
        }
        lines.push(`  -> ${m.describe_command}`);
    }
    return lines.join('\n');
}

function formatDescribeText(res) {
    if (res.error) return `ERROR: ${res.error}`;
    const lines = [`=== ${res.judge_id} (${res.file}) ===`];
    if (res.scope) lines.push(`Ámbito: ${res.scope}`);
    if (res.missing_rules.length > 0) {
        lines.push(`Aviso: reglas no encontradas: ${res.missing_rules.join(', ')}`);
    }
    for (const r of res.rules) {
        lines.push(`\n[Regla #${r.number}] ${r.title}`);
        if (r.exemption) lines.push(`  Exención: ${r.exemption}`);
        if (r.reject) lines.push(`  Rechazar si: ${r.reject}`);
        if (r.require) lines.push(`  Exigir: ${r.require}`);
        if (r.why) lines.push(`  Por qué: ${r.why}`);
    }
    return lines.join('\n');
}

function printHelp() {
    console.log([
        'Uso: node scripts/judgesTool.js <comando> [opciones]',
        '',
        'Comandos:',
        '  list                                          Lista todos los jueces/ADRs en .judges/',
        '  check-scope --files <a,b> [--topic "<txt>"]   Indica si el cambio requiere pre-flight',
        '  search [--files <a,b>] [--topic "<txt>"]      Descubre jueces y números de regla aplicables',
        '  describe --judge <id> [--rules <1,3,9-13>]    Muestra únicamente las reglas solicitadas',
        '',
        'Opciones globales: --json | --compact | --limit <n> | --dir <ruta>'
    ].join('\n'));
}

function main() {
    const { command, opts } = parseCliArgs(process.argv);
    if (command === 'help') {
        printHelp();
        return;
    }

    const catalog = loadCatalog(opts.dir);

    if (command === 'list') {
        const payload = catalog.map(j => ({
            id: j.id,
            file: j.fileName,
            title: j.title,
            scope: j.scope,
            rule_count: j.rules.length,
            aliases: j.aliases
        }));
        console.log(opts.json ? JSON.stringify(payload, null, 2) : formatListText(catalog));
        return;
    }

    if (command === 'check-scope') {
        const res = checkScope({ files: opts.files, topic: opts.topic }, catalog);
        console.log(opts.json ? JSON.stringify(res, null, 2) : formatCheckScopeText(res));
        return;
    }

    if (command === 'search') {
        const res = searchCatalog({ files: opts.files, topic: opts.topic, limit: opts.limit }, catalog);
        console.log(opts.json ? JSON.stringify(res, null, 2) : formatSearchText(res));
        return;
    }

    if (command === 'describe') {
        if (!opts.judge) {
            console.error('ERROR: --judge es obligatorio en describe.');
            process.exitCode = 1;
            return;
        }
        const res = describeJudge({ judgeQuery: opts.judge, rulesArg: opts.rules, compact: opts.compact }, catalog);
        if (res.error) {
            console.error(opts.json ? JSON.stringify(res, null, 2) : `ERROR: ${res.error}`);
            process.exitCode = 1;
            return;
        }
        console.log(opts.json ? JSON.stringify(res, null, 2) : formatDescribeText(res));
        return;
    }

    console.error(`ERROR: Comando desconocido "${command}".`);
    printHelp();
    process.exitCode = 1;
}

if (require.main === module) {
    main();
}

module.exports = {
    DEFAULT_JUDGES_DIR,
    parseJudgeFile,
    loadCatalog,
    resolveJudge,
    parseRuleNumbers,
    checkScope,
    searchCatalog,
    describeJudge
};

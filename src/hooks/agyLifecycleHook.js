#!/usr/bin/env node
/**
 * src/hooks/agyLifecycleHook.js
 *
 * Cliente HTTP puro para el ciclo de vida de Antigravity (hooks.json) en Windows:
 * - Cero procesos hijos (`spawn` / `execSync`) ni escrituras locales sobre LanceDB en `C:`.
 * - Delega el 100% del estado episódico vía HTTP a `Arturo-Cerebro` (`CEREBRO_API_URL`).
 * - Lee únicamente las últimas líneas de `transcript.jsonl` local (<2ms) para enviar el delta.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { CEREBRO_API_URL, API_KEY } = require('../core/env');

const DEFAULT_RETRY_QUEUE_PATH = process.env.CEREBRO_RETRY_QUEUE_PATH
    ? path.resolve(process.env.CEREBRO_RETRY_QUEUE_PATH)
    : path.join(os.homedir(), '.gemini', 'antigravity', 'cerebro-retry-queue.jsonl');
const RETRY_QUEUE_MAX_ITEMS = 50;
const RETRY_QUEUE_TTL_MS = 24 * 60 * 60 * 1000; // 24h

console.log = (...args) => process.stderr.write(args.join(' ') + '\n');
console.warn = (...args) => process.stderr.write(args.join(' ') + '\n');

function parseRecentTranscript(transcriptPath) {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) {
        return { maxStep: 0, filesTouched: [], lastAssistantText: '' };
    }

    let content = '';
    try {
        content = fs.readFileSync(transcriptPath, 'utf8');
    } catch {
        return { maxStep: 0, filesTouched: [], lastAssistantText: '' };
    }

    const lines = content.trim().split(/\r?\n/);
    let maxStep = 0;
    const filesSet = new Set();
    let lastAssistantText = '';

    // Acotar el parseo desde el último USER_INPUT hacia adelante para no arrastrar archivos de turnos previos
    let startIdx = Math.max(0, lines.length - 80);
    for (let i = lines.length - 1; i >= 0; i--) {
        try {
            const parsed = JSON.parse(lines[i]);
            if (parsed && parsed.type === 'USER_INPUT') {
                startIdx = i;
                break;
            }
        } catch {
            // Ignorar líneas truncadas
        }
    }

    const tail = lines.slice(startIdx);
    for (const line of tail) {
        try {
            const step = JSON.parse(line);
            const stepIdx = typeof step.step_index === 'number' ? step.step_index : 0;
            if (stepIdx > maxStep) {
                maxStep = stepIdx;
            }

            if (Array.isArray(step.tool_calls)) {
                for (const tc of step.tool_calls) {
                    const name = tc.name || '';
                    let args = tc.args || tc.arguments || {};
                    if (typeof args === 'string') {
                        try { args = JSON.parse(args); } catch { args = {}; }
                    }
                    if (/write_file|edit_file|replace_file|create_file/i.test(name)) {
                        let target = args.Path || args.TargetFile || args.path || '';
                        if (typeof target === 'string' && target.startsWith('"') && target.endsWith('"')) {
                            try { target = JSON.parse(target); } catch { target = target.slice(1, -1); }
                        }
                        if (target && !target.includes('.gemini\\antigravity\\brain') && !target.includes('.gemini/antigravity/brain')) {
                            filesSet.add(path.basename(target));
                        }
                    }
                }
            }

            if (step.type === 'PLANNER_RESPONSE' && step.content && typeof step.content === 'string') {
                lastAssistantText = step.content;
            }
        } catch {
            // Ignorar líneas truncadas
        }
    }

    return {
        maxStep,
        filesTouched: Array.from(filesSet),
        lastAssistantText
    };
}

function inferProjectName(workspacePaths) {
    if (Array.isArray(workspacePaths) && workspacePaths.length > 0 && workspacePaths[0]) {
        return path.basename(workspacePaths[0]);
    }
    return 'Arturo';
}

async function callCerebroApi(endpoint, payload, timeoutMs = 4500) {
    const headers = { 'Content-Type': 'application/json' };
    if (API_KEY) headers['x-arturo-key'] = API_KEY;

    const res = await fetch(`${CEREBRO_API_URL}${endpoint}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs)
    });

    if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
}

async function handlePreInvocation(input) {
    const chatUuid = input.conversationId;
    const projectName = inferProjectName(input.workspacePaths);
    const { maxStep } = parseRecentTranscript(input.transcriptPath);

    const rawPrompt = String(input.lastUserInput || '')
        .replace(/<\/?USER_REQUEST>/gi, '')
        .trim();

    const trivialRe = /^(continue|continuar|ok|okay|si|sí|dale|listo|gracias|hola(\s+como\s+(vas|estas|estás))?|buenas(\s+(tardes|noches|dias|días))?|todo\s+bien|perfecto)[?!.]*$/i;
    if ((input.invocationNum && input.invocationNum > 1) || rawPrompt.length < 10 || trivialRe.test(rawPrompt)) {
        return { injectSteps: [] };
    }

    try {
        // Cliente HTTP puro hacia el contenedor Arturo-Cerebro en la Torre
        const data = await callCerebroApi('/api/v1/memory/pre-invocation', {
            chat_uuid: chatUuid,
            project_name: projectName,
            max_step: maxStep,
            invocation_num: input.invocationNum || 1,
            prompt: rawPrompt
        }, 4500);

        if (data && Array.isArray(data.injectSteps)) {
            return { injectSteps: data.injectSteps };
        }
    } catch {
        // No bloquear Antigravity si el contenedor está reiniciando o sin red
    }

    return { injectSteps: [] };
}

function readRetryQueue(queuePath = DEFAULT_RETRY_QUEUE_PATH, nowMs = Date.now()) {
    if (!queuePath || !fs.existsSync(queuePath)) return [];
    try {
        const raw = fs.readFileSync(queuePath, 'utf8');
        const items = [];
        for (const line of raw.split(/\r?\n/)) {
            if (!line.trim()) continue;
            try {
                const parsed = JSON.parse(line);
                if (!parsed || !parsed.payload) continue;
                const ageMs = nowMs - Number(parsed.queued_at || 0);
                if (ageMs >= 0 && ageMs <= RETRY_QUEUE_TTL_MS) {
                    items.push(parsed);
                }
            } catch {
                // Descartar línea corrupta
            }
        }
        return items.slice(-RETRY_QUEUE_MAX_ITEMS);
    } catch {
        return [];
    }
}

function writeRetryQueue(queuePath = DEFAULT_RETRY_QUEUE_PATH, items = []) {
    if (!queuePath) return;
    const bounded = Array.isArray(items) ? items.slice(-RETRY_QUEUE_MAX_ITEMS) : [];
    try {
        if (bounded.length === 0) {
            if (fs.existsSync(queuePath)) fs.unlinkSync(queuePath);
            return;
        }
        const dir = path.dirname(queuePath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const tmpPath = `${queuePath}.${process.pid}.tmp`;
        const content = bounded.map(it => JSON.stringify(it)).join('\n') + '\n';
        fs.writeFileSync(tmpPath, content, 'utf8');
        fs.renameSync(tmpPath, queuePath);
    } catch {
        // Nunca bloquear Antigravity por error de disco en la cola de reintentos
    }
}

function enqueueFailedCommit(payload, { queuePath = DEFAULT_RETRY_QUEUE_PATH, nowMs = Date.now() } = {}) {
    if (!payload) return 0;
    const current = readRetryQueue(queuePath, nowMs);
    current.push({ queued_at: nowMs, payload });
    const bounded = current.slice(-RETRY_QUEUE_MAX_ITEMS);
    writeRetryQueue(queuePath, bounded);
    return bounded.length;
}

/**
 * Drena hasta `maxBatch` commits pendientes dentro de `totalBudgetMs` (holgado bajo timeout de 10s).
 * Si falla el primer intento por red/timeout, corta inmediatamente (`networkDown: true`).
 */
async function drainRetryQueue({
    queuePath = DEFAULT_RETRY_QUEUE_PATH,
    nowMs = Date.now(),
    maxBatch = 3,
    perItemTimeoutMs = 1500,
    totalBudgetMs = 3200,
    sender = callCerebroApi
} = {}) {
    const queued = readRetryQueue(queuePath, nowMs);
    if (queued.length === 0) {
        return { drained: 0, remaining: 0, networkDown: false };
    }

    const startedAt = Date.now();
    let drained = 0;
    let networkDown = false;
    const remaining = [];

    for (let i = 0; i < queued.length; i++) {
        const entry = queued[i];
        const elapsed = Date.now() - startedAt;
        if (networkDown || drained >= maxBatch || elapsed >= totalBudgetMs) {
            remaining.push(entry);
            continue;
        }

        const timeLeft = Math.max(400, Math.min(perItemTimeoutMs, totalBudgetMs - elapsed));
        try {
            await sender('/api/v1/memory/sync-turn', entry.payload, timeLeft);
            drained++;
        } catch {
            networkDown = true;
            remaining.push(entry);
        }
    }

    writeRetryQueue(queuePath, remaining);
    return { drained, remaining: remaining.length, networkDown };
}

async function handleStop(input, {
    queuePath = DEFAULT_RETRY_QUEUE_PATH,
    sender = callCerebroApi,
    nowMs = Date.now()
} = {}) {
    if (input.terminationReason && input.terminationReason !== 'NO_TOOL_CALL') {
        return { decision: 'allow' };
    }

    const chatUuid = input.conversationId;
    const userPrompt = String(input.lastUserInput || '').trim();
    if (!chatUuid || !userPrompt) {
        return { decision: 'allow' };
    }

    const projectName = inferProjectName(input.workspacePaths);
    const { maxStep, filesTouched, lastAssistantText } = parseRecentTranscript(input.transcriptPath);

    // Presupuesto total acotado (< 6.5s worst-case, holgado bajo el timeout de 10s en hooks.json):
    // 1. Drenar cola local previa (máx 3.2s; corte rápido en 1.5s si Tailscale está caído)
    const drainRes = await drainRetryQueue({
        queuePath,
        nowMs,
        maxBatch: 3,
        perItemTimeoutMs: 1500,
        totalBudgetMs: 3200,
        sender
    });

    if (maxStep > 0 && (filesTouched.length > 0 || lastAssistantText.length > 40)) {
        const commitPayload = {
            action: 'COMMIT',
            chat_uuid: chatUuid,
            step_id: maxStep,
            files_touched: filesTouched,
            user_prompt: userPrompt.substring(0, 300),
            assistant_summary: lastAssistantText.substring(0, 350),
            project_name: projectName,
            category: 'OPERACIONES',
            importance: filesTouched.length > 0 ? 0.85 : 0.65,
            trigger_brain_cycle: false
        };

        if (drainRes.networkDown) {
            // La red ya falló en el drenado: encolar de inmediato sin quemar otros 3s
            enqueueFailedCommit(commitPayload, { queuePath, nowMs });
        } else {
            try {
                // Delegar 100% del commit episódico vía HTTP a Arturo-Cerebro (timeout acotado 3000ms)
                await sender('/api/v1/memory/sync-turn', commitPayload, 3000);
            } catch {
                // Persistir localmente para reintento en el próximo turno cuando vuelva Tailscale
                enqueueFailedCommit(commitPayload, { queuePath, nowMs });
            }
        }
    }

    return { decision: 'allow' };
}

async function main() {
    const mode = (process.argv[2] || 'pre').toLowerCase();
    let raw = '';
    for await (const chunk of process.stdin) {
        raw += chunk;
    }

    let input = {};
    try {
        input = raw.trim() ? JSON.parse(raw) : {};
    } catch {
        input = {};
    }

    try {
        const output = mode === 'stop'
            ? await handleStop(input)
            : await handlePreInvocation(input);
        process.stdout.write(JSON.stringify(output));
    } catch {
        process.stdout.write(JSON.stringify(mode === 'stop' ? { decision: 'allow' } : { injectSteps: [] }));
    }
}

if (require.main === module) {
    main();
}

module.exports = {
    DEFAULT_RETRY_QUEUE_PATH,
    RETRY_QUEUE_MAX_ITEMS,
    RETRY_QUEUE_TTL_MS,
    parseRecentTranscript,
    inferProjectName,
    readRetryQueue,
    writeRetryQueue,
    enqueueFailedCommit,
    drainRetryQueue,
    handleStop
};

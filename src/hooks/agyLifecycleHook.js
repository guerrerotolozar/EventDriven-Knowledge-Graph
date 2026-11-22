#!/usr/bin/env node
/**
 * src/hooks/agyLifecycleHook.js
 *
 * Cliente HTTP puro para el ciclo de vida de Antigravity (hooks.json) en Windows:
 * - Cero procesos hijos (`spawn` / `execSync`) ni escrituras locales sobre LanceDB en `C:`.
 * - Delega el 100% del estado episódico vía HTTP a `Arturo-Cerebro` (100.103.230.95:3100).
 * - Lee únicamente las últimas líneas de `transcript.jsonl` local (<2ms) para enviar el delta.
 */

const fs = require('fs');
const path = require('path');
const { CEREBRO_API_URL, API_KEY } = require('../core/env');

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

async function handleStop(input) {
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

        try {
            // Delegar 100% del commit episódico vía HTTP a Arturo-Cerebro
            await callCerebroApi('/api/v1/memory/sync-turn', commitPayload, 4500);
        } catch {
            // No bloquear el cierre del turno en Antigravity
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
    parseRecentTranscript,
    inferProjectName
};

#!/usr/bin/env node
/**
 * src/hooks/agyLifecycleHook.js
 *
 * Thin Client HTTP para el ciclo de vida de Antigravity (hooks.json) en Windows:
 * - Cero procesos hijos (`spawn` / `execSync`) en la PC -> Cero ventanas CMD emergentes.
 * - Cero carga pesada en la PC: delega vía HTTP a `Arturo-Cerebro` (100.103.230.95:3100).
 * - Lee únicamente las últimas líneas de `transcript.jsonl` local (<2ms) y envía el delta
 *   junto con candidatos de entidades (URLs de GitHub) para que el servidor Linux ejecute
 *   la destilación, reconciliación de git e indexación de LanceDB en su NVMe.
 */

const fs = require('fs');
const path = require('path');
const { CEREBRO_API_URL, API_KEY } = require('../config/env');

console.log = (...args) => process.stderr.write(args.join(' ') + '\n');
console.warn = (...args) => process.stderr.write(args.join(' ') + '\n');

const IGNORED_REPOS = new Set([
    'npm/cli',
    'actions/checkout',
    'actions/setup-node',
    'actions/cache',
    'github/docs',
    'facebook/react',
    'nodejs/node'
]);

function parseRecentTranscript(transcriptPath) {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) {
        return { maxStep: 0, filesTouched: [], lastAssistantText: '', candidates: [] };
    }

    let content = '';
    try {
        content = fs.readFileSync(transcriptPath, 'utf8');
    } catch {
        return { maxStep: 0, filesTouched: [], lastAssistantText: '', candidates: [] };
    }

    const lines = content.trim().split(/\r?\n/);
    let maxStep = 0;
    const filesSet = new Set();
    let lastAssistantText = '';
    const candidates = [];
    const seenUrls = new Set();

    const tail = lines.slice(-40);
    for (const line of tail) {
        try {
            const step = JSON.parse(line);
            const stepIdx = typeof step.step_index === 'number' ? step.step_index : 0;
            if (stepIdx > maxStep) {
                maxStep = stepIdx;
            }

            let textoAnalisis = '';
            if (step.content && typeof step.content === 'string') {
                textoAnalisis += ' ' + step.content;
            }

            if (Array.isArray(step.tool_calls)) {
                for (const tc of step.tool_calls) {
                    const name = tc.name || '';
                    let args = tc.args || tc.arguments || {};
                    if (typeof args === 'string') {
                        try { args = JSON.parse(args); } catch { args = {}; }
                    }
                    if (/write_file|edit_file|replace_file|create_file/i.test(name)) {
                        const target = args.Path || args.TargetFile || args.path || '';
                        if (target && !target.includes('.gemini\\antigravity\\brain')) {
                            filesSet.add(path.basename(target));
                        }
                    }
                    textoAnalisis += ' ' + name + ' ' + JSON.stringify(args);
                }
            }

            if (step.type === 'PLANNER_RESPONSE' && step.content && typeof step.content === 'string') {
                lastAssistantText = step.content;
            }

            // Extraer candidatos de GitHub del turno para que el servidor los destile sin leer C:
            const githubMatches = [...textoAnalisis.matchAll(/https?:\/\/github\.com\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)/gi)];
            for (const m of githubMatches) {
                const rawUrl = m[0].replace(/\.git$/i, '').trim();
                const cleanUrl = rawUrl.toLowerCase();
                const ownerRepo = `${m[1]}/${m[2].replace(/\.git$/i, '')}`.toLowerCase();

                if (IGNORED_REPOS.has(ownerRepo) || seenUrls.has(cleanUrl)) continue;
                seenUrls.add(cleanUrl);

                candidates.push({
                    tipo: 'github_repo',
                    identificador: cleanUrl,
                    urlOriginal: rawUrl,
                    owner: m[1],
                    repoName: m[2].replace(/\.git$/i, ''),
                    stepIndex: stepIdx,
                    contexto: textoAnalisis.substring(0, 2500)
                });
            }
        } catch {
            // Ignorar líneas truncadas
        }
    }

    return {
        maxStep,
        filesTouched: Array.from(filesSet),
        lastAssistantText,
        candidates
    };
}

function inferProjectName(workspacePaths) {
    if (Array.isArray(workspacePaths) && workspacePaths.length > 0 && workspacePaths[0]) {
        return path.basename(workspacePaths[0]);
    }
    return 'Arturo';
}

async function callCerebroApi(endpoint, payload, timeoutMs = 2500) {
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
        // 1. Intentar vía Thin Client HTTP hacia el contenedor Arturo-Cerebro en la Torre
        const data = await callCerebroApi('/api/v1/memory/pre-invocation', {
            chat_uuid: chatUuid,
            project_name: projectName,
            max_step: maxStep,
            invocation_num: input.invocationNum || 1,
            prompt: rawPrompt
        }, 2500);

        if (data && Array.isArray(data.injectSteps)) {
            return { injectSteps: data.injectSteps };
        }
    } catch {
        // Fallback silencioso sin lanzar subprocesos (nunca hace spawn en Windows)
        try {
            const { recuperarContextoHibrido } = require('../services/retrievalService');
            const ctx = await recuperarContextoHibrido(rawPrompt, {
                topK: 5,
                excludeChatUuid: chatUuid
            });
            if (ctx && ctx.formatted_prompt_block) {
                return {
                    injectSteps: [{ ephemeralMessage: ctx.formatted_prompt_block }]
                };
            }
        } catch {}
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
    const { maxStep, filesTouched, lastAssistantText, candidates } = parseRecentTranscript(input.transcriptPath);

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
            trigger_brain_cycle: true,
            candidates
        };

        try {
            // Delegar 100% del commit y del ciclo cerebral al servidor Linux (Arturo-Cerebro)
            await callCerebroApi('/api/v1/memory/sync-turn', commitPayload, 2500);
        } catch {
            // Fallback ligero si el contenedor aún no está levantado (CERO spawn de runBrainCycle en Windows)
            try {
                const { procesarCommit } = require('../services/episodicMemoryService');
                await procesarCommit(commitPayload);
            } catch {}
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

main();

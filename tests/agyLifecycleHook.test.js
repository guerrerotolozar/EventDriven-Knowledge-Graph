'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const hook = require('../src/hooks/agyLifecycleHook');

describe('P3: agyLifecycleHook cola de reintentos y env.js API_KEY centralizado', () => {
    let tmpDir;
    let queuePath;
    let transcriptPath;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arturo-hook-test-'));
        queuePath = path.join(tmpDir, 'retry-queue.jsonl');
        transcriptPath = path.join(tmpDir, 'transcript_full.jsonl');

        const lines = [
            JSON.stringify({ step_index: 5, type: 'USER_INPUT', content: 'Arreglar el motor RAG en memoryService.js' }),
            JSON.stringify({
                step_index: 6,
                type: 'PLANNER_RESPONSE',
                content: 'Se ajustó RRF k=60 en cognitiveStore.js y memoryService.js correctamente.',
                tool_calls: [{ name: 'edit_file', args: { Path: 'Z:\\Cerebro\\src\\modules\\memory\\memoryService.js' } }]
            })
        ];
        fs.writeFileSync(transcriptPath, lines.join('\n') + '\n', 'utf8');
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('encola commits ante caída de red/Tailscale y los drena en FIFO al recuperarse', async () => {
        const nowMs = 1_700_000_000_000;
        const input = {
            conversationId: 'chat-tailscale-down',
            lastUserInput: 'Arreglar el motor RAG en memoryService.js',
            workspacePaths: ['Z:\\Cerebro'],
            transcriptPath
        };

        // 1. Red caída: sender rechaza -> debe encolar en disco sin lanzar error
        const failingSender = async () => {
            throw new Error('ECONNREFUSED Tailscale down');
        };
        const out1 = await hook.handleStop(input, { queuePath, sender: failingSender, nowMs });
        assert.deepEqual(out1, { decision: 'allow' });

        const queuedAfterFail = hook.readRetryQueue(queuePath, nowMs);
        assert.equal(queuedAfterFail.length, 1);
        assert.equal(queuedAfterFail[0].payload.chat_uuid, 'chat-tailscale-down');
        assert.equal(queuedAfterFail[0].payload.step_id, 6);

        // 2. Segunda caída: corta rápido el drenado (1 intento) y encola el segundo commit sin desperdiciar tiempo
        let failCalls = 0;
        const countingFailSender = async () => {
            failCalls++;
            throw new Error('fetch failed');
        };
        await hook.handleStop(
            { ...input, conversationId: 'chat-tailscale-down-2' },
            { queuePath, sender: countingFailSender, nowMs: nowMs + 1000 }
        );
        assert.equal(failCalls, 1, 'Al fallar el drenado, debe cortar rápido sin volver a golpear la red');
        assert.equal(hook.readRetryQueue(queuePath, nowMs + 1000).length, 2);

        // 3. Red recuperada: drena los 2 encolados en orden FIFO + envía el turno actual y deja la cola vacía
        const sent = [];
        const okSender = async (endpoint, payload) => {
            sent.push({ endpoint, chat_uuid: payload.chat_uuid });
            return { status: 'ok' };
        };
        await hook.handleStop(
            { ...input, conversationId: 'chat-recovered' },
            { queuePath, sender: okSender, nowMs: nowMs + 5000 }
        );
        assert.deepEqual(
            sent.map(s => s.chat_uuid),
            ['chat-tailscale-down', 'chat-tailscale-down-2', 'chat-recovered']
        );
        assert.equal(hook.readRetryQueue(queuePath, nowMs + 5000).length, 0);
        assert.equal(fs.existsSync(queuePath), false);
    });

    it('respeta límite máximo de 50 items y descarta entradas expiradas (> 24h)', () => {
        const nowMs = 1_700_000_000_000;
        const oldEntry = { queued_at: nowMs - hook.RETRY_QUEUE_TTL_MS - 5000, payload: { chat_uuid: 'old' } };
        const freshEntries = [];
        for (let i = 0; i < 60; i++) {
            freshEntries.push({ queued_at: nowMs - 1000, payload: { chat_uuid: `c_${i}` } });
        }
        hook.writeRetryQueue(queuePath, [oldEntry, ...freshEntries]);
        const loaded = hook.readRetryQueue(queuePath, nowMs);
        assert.equal(loaded.length, hook.RETRY_QUEUE_MAX_ITEMS);
        assert.equal(loaded[0].payload.chat_uuid, 'c_10');
        assert.equal(loaded[loaded.length - 1].payload.chat_uuid, 'c_59');
    });

    it('src/core/env.js prioriza ARTURO_CEREBRO_API_KEY > ARTURO_API_KEY_DESKTOP > API_KEY (compartido por hook y MCP)', () => {
        const envPath = path.resolve(__dirname, '..', 'src', 'core', 'env.js');
        const out1 = execFileSync(
            process.execPath,
            ['-e', `const e = require(${JSON.stringify(envPath)}); process.stdout.write(e.API_KEY);`],
            {
                encoding: 'utf8',
                env: {
                    ...process.env,
                    ARTURO_CEREBRO_API_KEY: 'override-secret-key-xyz',
                    ARTURO_API_KEY_DESKTOP: 'desktop-key-abc',
                    API_KEY: 'fallback-key-123'
                }
            }
        );
        assert.equal(out1, 'override-secret-key-xyz');

        const envWithoutCerebro = { ...process.env, ARTURO_API_KEY_DESKTOP: 'desktop-key-abc', API_KEY: 'fallback-key-123' };
        delete envWithoutCerebro.ARTURO_CEREBRO_API_KEY;
        const out2 = execFileSync(
            process.execPath,
            ['-e', `const e = require(${JSON.stringify(envPath)}); process.stdout.write(e.API_KEY);`],
            { encoding: 'utf8', env: envWithoutCerebro }
        );
        assert.equal(out2, 'desktop-key-abc');
    });

    it('MCP App Cerebro Lab expone ui://cerebro/sandbox.html (text/html;profile=mcp-app) y stripRawVectors limpia vectores 4096d', () => {
        const mcpServer = require('../src/mcp/server');
        const labTool = mcpServer.TOOLS.find(t => t.name === 'memory_sandbox_lab');
        assert.ok(labTool, 'Debe existir la herramienta memory_sandbox_lab');
        assert.equal(labTool._meta?.ui?.resourceUri, 'ui://cerebro/sandbox.html');

        const cleaned = mcpServer.stripRawVectors({
            memories: [{ id: 'm1', vector: { 0: 0.1, 1: 0.2 }, r_hat: 0.88 }],
            media_suggestions: [{ id: 'v1', vector: [0.1, 0.2], similarity_pct: '81.0%' }]
        });
        assert.equal('vector' in cleaned.memories[0], false);
        assert.equal('vector' in cleaned.media_suggestions[0], false);
        assert.equal(cleaned.memories[0].r_hat, 0.88);

        const htmlPath = path.resolve(__dirname, '..', 'src', 'mcp', 'sandboxApp.html');
        assert.equal(fs.existsSync(htmlPath), true, 'sandboxApp.html debe existir');
        const htmlContent = fs.readFileSync(htmlPath, 'utf8');
        assert.ok(htmlContent.includes('Cerebro Lab'), 'El HTML debe contener la UI de Cerebro Lab');
    });
});

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

test('Living Global Profile — evolveUserProfile upserts, deduplicates, lists, and removes workflow traits without corrupting core sections', async () => {
    const { evolveUserProfile } = require('../src/modules/memory/memoryService');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cerebro-profile-'));
    const vaultPath = path.join(tmpDir, 'Boveda');
    const profileDir = path.join(vaultPath, 'NUCLEO');
    fs.mkdirSync(profileDir, { recursive: true });
    const profileFile = path.join(profileDir, '04_Perfil_Ronald.md');

    fs.writeFileSync(profileFile, [
        '---',
        'id: nucleo.perfil_ronald',
        'tipo: perfil_agente',
        '---',
        '',
        '# Perfil Global de Trabajo',
        '',
        '## 1. Nucleo Intacto',
        '- Cero efecto placebo.',
        '',
        '<!-- profile_learned:begin -->',
        '## 4. Evolución Aprendida del Flujo de Trabajo (Actualizable por el Cerebro)',
        '- **[2026-11-20 · workflow]** Regla vieja de chatbot en ArturoApp.',
        '<!-- profile_learned:end -->',
        ''
    ].join('\n'), 'utf8');

    try {
        const resAdd = await evolveUserProfile({
            action: 'upsert',
            category: 'workflow',
            trait: 'Usar OpenCode con Qwen3.6-35B-A3B para codigo local y Antigravity para arquitectura.',
            removePattern: 'chatbot en ArturoApp',
            vaultPath
        });
        assert.equal(resAdd.updated, true);
        assert.equal(resAdd.count, 1);

        const contentAfterAdd = fs.readFileSync(profileFile, 'utf8');
        assert.match(contentAfterAdd, /Cero efecto placebo\./, 'Human core above markers must remain intact');
        assert.doesNotMatch(contentAfterAdd, /chatbot en ArturoApp/, 'Superseded trait must be replaced');
        assert.match(contentAfterAdd, /OpenCode con Qwen3\.6-35B-A3B/);

        const resList = await evolveUserProfile({ action: 'list', vaultPath });
        assert.equal(resList.count, 1);

        const resRem = await evolveUserProfile({
            action: 'remove',
            removePattern: 'OpenCode con Qwen3.6',
            vaultPath
        });
        assert.equal(resRem.removed_count, 1);
        assert.equal(resRem.count, 0);

        await assert.rejects(
            () => evolveUserProfile({
                action: 'upsert',
                category: 'workflow',
                trait: 'Revisar sesion ea1b9a30-86b2-498b-b0e5-a3f72da18e52 con urgente prioridad.',
                vaultPath
            }),
            /UUID efímero/i,
            'Must reject ephemeral session UUIDs'
        );

        await assert.rejects(
            () => evolveUserProfile({
                action: 'upsert',
                category: 'workflow',
                trait: 'La GPU tenia 4096 MiB libres en el ultimo chequeo.',
                vaultPath
            }),
            /telemetría transitoria/i,
            'Must reject transient resource telemetry'
        );

        for (let i = 1; i <= 18; i++) {
            await evolveUserProfile({
                action: 'upsert',
                category: 'workflow',
                trait: `Regla estable numero ${String(i).padStart(2, '0')} del flujo de ingenieria de Ronald.`,
                vaultPath
            });
        }
        const resCapped = await evolveUserProfile({ action: 'list', vaultPath });
        assert.equal(resCapped.count, 15, 'Learned profile traits must be strictly capped at 15');

        // Char Cap (MAX_LEARNED_BLOCK_CHARS = 2400): traits largos deben podar los más antiguos incluso con < 15 rasgos
        const longPad = 'x'.repeat(200);
        for (let i = 1; i <= 12; i++) {
            await evolveUserProfile({
                action: 'upsert',
                category: 'workflow',
                trait: `Regla_CharCap_${String(i).padStart(2, '0')} ${longPad}`,
                vaultPath
            });
        }
        const finalContent = fs.readFileSync(profileFile, 'utf8');
        const blockMatch = finalContent.match(/<!-- profile_learned:begin -->[\s\S]*?<!-- profile_learned:end -->/);
        assert.ok(blockMatch, 'profile_learned markers must remain intact');
        assert.ok(
            blockMatch[0].length <= 2400,
            `Learned block length (${blockMatch[0].length}) must not exceed 2400 chars`
        );
        const resCharCapped = await evolveUserProfile({ action: 'list', vaultPath });
        assert.ok(resCharCapped.count < 12, 'Oldest traits must be pruned when block exceeds 2400 chars');
        assert.doesNotMatch(blockMatch[0], /Regla_CharCap_01/, 'Oldest long trait must be pruned');
        assert.match(blockMatch[0], /Regla_CharCap_12/, 'Newest long trait must be preserved');
    } finally {
        try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {}
    }
});

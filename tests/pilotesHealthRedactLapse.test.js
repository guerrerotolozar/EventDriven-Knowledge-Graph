const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { redactSecrets } = require('../src/modules/memory/secretRedactor');
const { RETRIEVAL_CONFIG, selectContext } = require('../src/modules/memory/retrievalEngine');
const {
    runVaultHealthCheck,
    autoHealVault,
    getLastHealthReport,
    setLastHealthReport
} = require('../src/modules/reconciler/vaultHealthService');
const { scheduleVaultHealthCheck } = require('../src/modules/infra/infraWatcherService');

test('Pilote 2A - redactSecrets redacta <private>, PEM, JWT, API keys, URLs con credenciales y clave=valor sin falsos positivos', () => {
    const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IlJvbmFsZCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const fakeSk = 'sk-proj-abc1234567890XYZ_qwertyuiop';
    const fakeUrl = 'postgresql://arturo_user:superPass1234@db.internal:5432/cerebro';
    const fakeKv = 'API_KEY=mi_clave_secreta_987654';
    const fakeHeader = 'x-arturo-key: "headerSecretValue99"';
    const fakePrivate = 'Nota normal <private>dato muy confidencial 12345</private> fin.';
    const fakePem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestkeydata\n-----END RSA PRIVATE KEY-----';

    const input = [
        fakePrivate,
        `JWT=${fakeJwt}`,
        `OpenAI: ${fakeSk}`,
        `DB=${fakeUrl}`,
        fakeKv,
        fakeHeader,
        fakePem
    ].join('\n');

    const res = redactSecrets(input);

    assert.ok(res.redactedCount >= 7);
    assert.ok(res.types.includes('PRIVATE'));
    assert.ok(res.types.includes('PEM_KEY'));
    assert.ok(res.types.includes('JWT'));
    assert.ok(res.types.includes('API_KEY'));
    assert.ok(res.types.includes('URL_CRED'));
    assert.ok(res.types.includes('SECRET'));

    assert.ok(res.text.includes('[REDACTED:PRIVATE]'));
    assert.ok(res.text.includes('[REDACTED:PEM_KEY]'));
    assert.ok(res.text.includes('[REDACTED:JWT]'));
    assert.ok(res.text.includes('[REDACTED:API_KEY]'));
    assert.ok(res.text.includes('postgresql://[REDACTED:URL_CRED]@db.internal:5432/cerebro'));
    assert.ok(res.text.includes('API_KEY=[REDACTED:SECRET]'));
    assert.ok(res.text.includes('x-arturo-key: [REDACTED:SECRET]'));

    assert.ok(!res.text.includes('dato muy confidencial'));
    assert.ok(!res.text.includes('MIIEowIBAAKCAQEAtestkeydata'));
    assert.ok(!res.text.includes(fakeJwt));
    assert.ok(!res.text.includes(fakeSk));
    assert.ok(!res.text.includes('superPass1234'));
    assert.ok(!res.text.includes('mi_clave_secreta_987654'));
    assert.ok(!res.text.includes('headerSecretValue99'));

    // Idempotencia: re-aplicar no altera ni vuelve a contar
    const secondPass = redactSecrets(res.text);
    assert.equal(secondPass.redactedCount, 0);
    assert.equal(secondPass.text, res.text);

    // Texto técnico normal sin falsos positivos (ni disk-... ni campos cortos)
    const techText = 'Configurar Express 5 en puerto 3100, revisar disk-123456789012345678901234 y max_tokens=2048 en Ollama qwen3-embedding:8b.';
    const techRes = redactSecrets(techText);
    assert.equal(techRes.redactedCount, 0);
    assert.deepEqual(techRes.types, []);
    assert.equal(techRes.text, techText);

    // Anti-ReDoS: miles de etiquetas <private> sin cerrar terminan instantáneamente
    const t0 = Date.now();
    const unclosed = '<private>'.repeat(5000);
    const redosRes = redactSecrets(unclosed);
    assert.equal(redosRes.redactedCount, 0);
    assert.ok(Date.now() - t0 < 200);
});

test('Pilote 2B - selectContext (lapse) descarta episodios viejos de baja importancia y conserva recientes e inmortales', () => {
    assert.equal(RETRIEVAL_CONFIG.MAX_EPISODIC_AGE_DAYS, 21);
    assert.equal(RETRIEVAL_CONFIG.EPISODIC_IMMORTAL_IMPORTANCE, 0.9);

    const NOW = Date.parse('2026-12-10T12:00:00Z');
    const daysAgoIso = (days) => new Date(NOW - days * 86400 * 1000).toISOString();

    const oldNormal = {
        id: 'ep-old-low',
        source_table: 'episodic',
        fact_text: 'chat de prueba viejo',
        category: 'OPERACIONES',
        project_name: 'Arturo',
        chat_uuid: 'chat-35d-low',
        step_id: 1,
        created_at: daysAgoIso(35),
        importance: 0.6,
        files_touched: '',
        similarity: 0.85
    };

    const recentNormal = {
        id: 'ep-recent',
        source_table: 'episodic',
        fact_text: 'turno reciente relevante',
        category: 'OPERACIONES',
        project_name: 'Arturo',
        chat_uuid: 'chat-3d-low',
        step_id: 2,
        created_at: daysAgoIso(3),
        importance: 0.6,
        files_touched: '',
        similarity: 0.78
    };

    const oldImmortal = {
        id: 'ep-old-immortal',
        source_table: 'episodic',
        fact_text: 'decisión arquitectónica crítica',
        category: 'NUCLEO',
        project_name: 'Arturo',
        chat_uuid: 'chat-35d-high',
        step_id: 3,
        created_at: daysAgoIso(35),
        importance: 0.95,
        files_touched: '',
        similarity: 0.80
    };

    const out = selectContext({
        episodicVector: [oldNormal, recentNormal, oldImmortal],
        maxTotal: 5,
        nowMs: NOW
    });

    assert.equal(out.debug.episodic_lapsed, 1);
    assert.equal(out.debug.episodic_gated, 2);
    const ids = out.memories.map(m => m.id);
    assert.ok(!ids.includes('ep-old-low'), 'episodio de 35 días con importance 0.6 debe descartarse');
    assert.ok(ids.includes('ep-recent'), 'episodio de 3 días con importance 0.6 debe conservarse');
    assert.ok(ids.includes('ep-old-immortal'), 'episodio de 35 días con importance 0.95 debe conservarse');
});

test('Pilote 3 - runVaultHealthCheck detecta anomalías en bóveda temporal y devuelve ok:true cuando está limpia', (t) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cerebro-vault-health-'));
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const dirtyVault = path.join(tmpRoot, 'dirty-vault');
    const existingAnchorFile = path.join(tmpRoot, 'existing-anchor.js');
    fs.writeFileSync(existingAnchorFile, 'module.exports = {};', 'utf8');

    const writeNote = (relPath, content) => {
        const full = path.join(dirtyVault, relPath);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
    };

    // Nota válida (sirve de destino para [[NotaValida]])
    writeNote('OPERACIONES/NotaValida.md', [
        '---',
        'id: op.nota_valida',
        'audiencia: agente',
        'anclas:',
        '  - ruta: @tmp/existing-anchor.js',
        '  - contenedor: arturo-cerebro',
        '---',
        '# Nota Válida',
        'Sin problemas.'
    ].join('\n'));

    // 1) Sin frontmatter
    writeNote('OPERACIONES/SinFrontmatter.md', '# Nota sin YAML\nContenido plano.');

    // 2) Sin audiencia + broken wikilink + broken anchor + deprecated mention
    writeNote('OPERACIONES/ConProblemas.md', [
        '---',
        'id: op.con_problemas',
        'anclas:',
        '  - ruta: @tmp/no-existe.js',
        '  - carpeta: @tmp/carpeta-perdida',
        '---',
        '# Con Problemas',
        'Enlace bueno [[NotaValida]] y roto [[DestinoInexistente]].',
        'Mención retirada a LinTS y download_media.'
    ].join('\n'));

    // Carpetas ignoradas no deben generar issues aunque estén sucias
    writeNote('_chats/2026-12-10.md', 'Log de chat sin frontmatter ni audiencia con [[LinkRoto]] y LinTS.');
    writeNote('VIDA/Personal.md', 'Nota personal sin frontmatter y con [[OtroRoto]].');
    writeNote('Borradores/Draft.md', 'Borrador sin frontmatter.');

    const resolveTestAnchor = (val) => {
        if (val.startsWith('@tmp/')) {
            return path.join(tmpRoot, val.slice('@tmp/'.length));
        }
        return null;
    };

    const dirtyReport = runVaultHealthCheck({
        vaultPath: dirtyVault,
        resolveAnchor: resolveTestAnchor
    });

    assert.equal(dirtyReport.ok, false);
    assert.equal(dirtyReport.total_notes, 3);
    assert.equal(dirtyReport.summary.missing_frontmatter, 1);
    assert.equal(dirtyReport.summary.missing_audience, 1);
    assert.equal(dirtyReport.summary.broken_wikilinks, 1);
    assert.equal(dirtyReport.summary.broken_anchors, 2);
    assert.equal(dirtyReport.summary.deprecated_mentions, 1);
    assert.equal(dirtyReport.issues_total, 6);

    assert.equal(dirtyReport.details.missing_frontmatter[0].note, 'OPERACIONES/SinFrontmatter.md');
    assert.equal(dirtyReport.details.broken_wikilinks[0].target, 'DestinoInexistente');
    assert.deepEqual(
        dirtyReport.details.deprecated_mentions[0].terms.sort(),
        ['LinTS', 'download_media'].sort()
    );

    // Bóveda limpia -> ok: true
    const cleanVault = path.join(tmpRoot, 'clean-vault');
    fs.mkdirSync(path.join(cleanVault, 'NUCLEO'), { recursive: true });
    fs.writeFileSync(path.join(cleanVault, 'NUCLEO', 'Guia.md'), [
        '---',
        'id: nucleo.guia',
        'audiencia: ambos',
        'anclas:',
        '  - ruta: @tmp/existing-anchor.js',
        '---',
        '# Guía',
        'Consulta [[Guia]].'
    ].join('\n'), 'utf8');

    const cleanReport = runVaultHealthCheck({
        vaultPath: cleanVault,
        resolveAnchor: resolveTestAnchor
    });
    assert.equal(cleanReport.ok, true);
    assert.equal(cleanReport.total_notes, 1);
    assert.equal(cleanReport.issues_total, 0);

    setLastHealthReport(cleanReport);
    assert.deepEqual(getLastHealthReport(), cleanReport);
});

test('Pilote 4 - autoHealVault estampa audiencia/vectorizar y desenvuelve wikilinks rotos de forma determinista y segura', (t) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cerebro-auto-heal-'));
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const vaultDir = path.join(tmpRoot, 'vault');
    const writeNote = (relPath, content) => {
        const full = path.join(vaultDir, relPath);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
        return full;
    };

    // Destino válido para comprobar que enlaces válidos se conservan
    writeNote('OPERACIONES/NotaDestino.md', [
        '---',
        'id: op.destino',
        'audiencia: ambos',
        'vectorizar: true',
        '---',
        '# Nota Destino',
        'Disponible.'
    ].join('\n'));

    // 1) Nota en OPERACIONES sin audiencia ni vectorizar, con wikilink roto con alias, sin alias, embed, código y ancla rota
    const notaOpPath = writeNote('OPERACIONES/GuiaOperativa.md', [
        '---',
        'id: op.guia',
        'anclas:',
        '  - ruta: @tmp/inexistente.js',
        '---',
        '# Guía Operativa',
        'Ver [[NotaDestino]] y [[WikilinkRoto|TextoVisible]] y [[Carpeta/OtroRoto]].',
        'Conservar ![[ImagenInexistente.png]] y [[#SeccionLocal]].',
        '```md',
        '[[NoTocarEnCodigo|AliasCodigo]]',
        '```'
    ].join('\n'));

    // 2) Herramienta manual (debe recibir audiencia: humano, vectorizar: false) vs Ncdu.md (ambos, true)
    const toolManualPath = writeNote('OPERACIONES/Herramientas/Consola y Control Manual/htop.md', [
        '---',
        'id: herramienta.htop',
        '---',
        '# htop'
    ].join('\n'));

    const ncduPath = writeNote('OPERACIONES/Herramientas/Consola y Control Manual/Ncdu.md', [
        '---',
        'id: herramienta.ncdu',
        '---',
        '# ncdu'
    ].join('\n'));

    // 3) Nota con estado: idea y nota en NUCLEO/01 + OPERACIONES/Proyectos
    const ideaPath = writeNote('OPERACIONES/Proyectos/IdeaNueva.md', [
        '---',
        'id: proyecto.idea',
        'estado: idea',
        '---',
        '# Idea Nueva'
    ].join('\n'));

    const nucleoPath = writeNote('NUCLEO/01_Identidad/Principios.md', [
        '---',
        'id: nucleo.principios',
        '---',
        '# Principios'
    ].join('\n'));

    // 4) Nota sin frontmatter: NO debe recibir frontmatter inventado
    const sinFmPath = writeNote('OPERACIONES/SinFrontmatter.md', '# Nota sin YAML\nEnlace [[NotaDestino]].');

    // Dry-run no debe modificar archivos
    const dryRes = autoHealVault({ vaultPath: vaultDir, dryRun: true });
    assert.equal(dryRes.dry_run, true);
    assert.equal(dryRes.healed_files, 5);
    assert.equal(dryRes.audience_stamped, 5);
    assert.equal(dryRes.wikilinks_unwrapped, 2);
    assert.ok(fs.readFileSync(notaOpPath, 'utf8').includes('[[WikilinkRoto|TextoVisible]]'));

    // Ejecución real
    const healRes = autoHealVault({ vaultPath: vaultDir });
    assert.deepEqual(healRes, {
        healed_files: 5,
        audience_stamped: 5,
        wikilinks_unwrapped: 2,
        dry_run: false
    });

    const notaOpAfter = fs.readFileSync(notaOpPath, 'utf8');
    assert.match(notaOpAfter, /^audiencia:\s*ambos$/m);
    assert.match(notaOpAfter, /^vectorizar:\s*true$/m);
    assert.ok(!notaOpAfter.includes('[[WikilinkRoto|TextoVisible]]'));
    assert.ok(notaOpAfter.includes('Ver [[NotaDestino]] y TextoVisible y OtroRoto.'));
    assert.ok(notaOpAfter.includes('![[ImagenInexistente.png]]'));
    assert.ok(notaOpAfter.includes('[[#SeccionLocal]]'));
    assert.ok(notaOpAfter.includes('[[NoTocarEnCodigo|AliasCodigo]]'));
    assert.ok(notaOpAfter.includes('ruta: @tmp/inexistente.js'), 'No debe modificar broken_anchors');

    const toolManualAfter = fs.readFileSync(toolManualPath, 'utf8');
    assert.match(toolManualAfter, /^audiencia:\s*humano$/m);
    assert.match(toolManualAfter, /^vectorizar:\s*false$/m);

    const ncduAfter = fs.readFileSync(ncduPath, 'utf8');
    assert.match(ncduAfter, /^audiencia:\s*ambos$/m);
    assert.match(ncduAfter, /^vectorizar:\s*true$/m);

    const ideaAfter = fs.readFileSync(ideaPath, 'utf8');
    assert.match(ideaAfter, /^audiencia:\s*humano$/m);
    assert.match(ideaAfter, /^vectorizar:\s*false$/m);

    const nucleoAfter = fs.readFileSync(nucleoPath, 'utf8');
    assert.match(nucleoAfter, /^audiencia:\s*agente$/m);
    assert.match(nucleoAfter, /^vectorizar:\s*true$/m);

    assert.equal(fs.readFileSync(sinFmPath, 'utf8'), '# Nota sin YAML\nEnlace [[NotaDestino]].');

    // Verificación posterior con runVaultHealthCheck
    const postReport = runVaultHealthCheck({
        vaultPath: vaultDir,
        resolveAnchor: () => null
    });
    assert.equal(postReport.summary.missing_audience, 0);
    assert.equal(postReport.summary.broken_wikilinks, 0);
    assert.equal(postReport.summary.broken_anchors, 1);
    assert.equal(postReport.summary.missing_frontmatter, 1);

    // Idempotencia: una segunda pasada no toca ningún archivo
    const secondHeal = autoHealVault({ vaultPath: vaultDir });
    assert.deepEqual(secondHeal, {
        healed_files: 0,
        audience_stamped: 0,
        wikilinks_unwrapped: 0,
        dry_run: false
    });
});

test('Pilote 4B - scheduleVaultHealthCheck ejecuta autoHealVault con cooldown anti-loop de 10s', async (t) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cerebro-watcher-heal-'));
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const vaultDir = path.join(tmpRoot, 'vault');
    const note1 = path.join(vaultDir, 'OPERACIONES', 'Nota1.md');
    fs.mkdirSync(path.dirname(note1), { recursive: true });
    fs.writeFileSync(note1, '---\nid: op.n1\n---\n# Nota 1\n[[LinkRoto|Visible]]', 'utf8');

    // Primer disparo: fuera de cooldown -> debe auto-reparar y guardar reporte limpio
    scheduleVaultHealthCheck('test:heal1', 20, { vaultPath: vaultDir });
    await new Promise(r => setTimeout(r, 80));

    const firstReport = getLastHealthReport();
    assert.equal(firstReport.summary.missing_audience, 0);
    assert.equal(firstReport.summary.broken_wikilinks, 0);
    const healedNote1 = fs.readFileSync(note1, 'utf8');
    assert.match(healedNote1, /^audiencia:\s*ambos$/m);
    assert.ok(healedNote1.includes('Visible'));

    // Segundo disparo inmediato (<10s): debe respetar cooldown anti-loop y NO reparar
    const note2 = path.join(vaultDir, 'OPERACIONES', 'Nota2.md');
    fs.writeFileSync(note2, '---\nid: op.n2\n---\n# Nota 2\n[[OtroRoto]]', 'utf8');

    scheduleVaultHealthCheck('test:heal2', 20, { vaultPath: vaultDir });
    await new Promise(r => setTimeout(r, 80));

    const secondReport = getLastHealthReport();
    assert.equal(secondReport.summary.missing_audience, 1);
    assert.equal(secondReport.summary.broken_wikilinks, 1);
});

test('Pilote 5 - extractAgentProjection proyecta solo <!-- agent:begin/end --> en chunks y FTS5 preservando aliases YAML', (t) => {
    const cognitiveStore = require('../src/modules/memory/cognitiveStore');
    const { dividirNotaEnChunks } = require('../src/modules/memory/memoryService');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cerebro-agent-proj-'));
    const dbPath = path.join(tmpRoot, 'test-proj.db');
    const db = cognitiveStore.getCognitiveDb(dbPath);
    t.after(() => {
        cognitiveStore.closeCognitiveDb(dbPath);
        try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
    });

    const dualNote = [
        '---',
        'id: herramienta.docker_dual',
        'tipo: herramienta',
        'audiencia: ambos',
        'vectorizar: true',
        'aliases:',
        '  - contenedores_torre',
        '---',
        '',
        '# Docker en La Torre',
        '',
        '<!-- agent:begin -->',
        '## Referencia Operativa Agente',
        '- Comando clave: `docker restart Arturo-Cerebro` recarga volúmenes montados en vivo sin `--build`.',
        '- Gotcha crítico: nunca correr `docker compose` desde Windows sobre SMB.',
        '<!-- agent:end -->',
        '',
        '## Reflexión Humana',
        'Esta prosa larga es exclusivamente para lectura humana de Ronald con la palabra clave unicornio_narrativo_999.'
    ].join('\n');

    const proj = cognitiveStore.extractAgentProjection(dualNote);
    assert.equal(proj.hasAgentBlock, true);
    assert.ok(proj.text.includes('docker restart Arturo-Cerebro'));
    assert.ok(!proj.text.includes('unicornio_narrativo_999'));

    const chunks = dividirNotaEnChunks({
        ruta: 'OPERACIONES/Herramientas/DockerDual.md',
        nombre: 'DockerDual',
        category: 'OPERACIONES',
        mtimeMs: Date.now(),
        contenido: dualNote
    });
    assert.equal(chunks.length, 1);
    assert.ok(chunks[0].fact_text.includes('docker restart Arturo-Cerebro'));
    assert.ok(!chunks[0].fact_text.includes('unicornio_narrativo_999'));

    cognitiveStore.upsertFtsNote(db, {
        noteId: 'OPERACIONES/Herramientas/DockerDual.md',
        title: 'DockerDual',
        projectName: 'Arturo',
        content: dualNote
    });
    const hitAgent = cognitiveStore.searchFtsNotes(db, 'contenedores_torre', 5);
    assert.equal(hitAgent.length, 1, 'Los aliases YAML deben seguir encontrando la nota en FTS5');
    const hitProse = cognitiveStore.searchFtsNotes(db, 'unicornio_narrativo_999', 5);
    assert.equal(hitProse.length, 0, 'La prosa humana fuera de agent:begin no debe entrar en FTS5');

    // Retrocompatibilidad: nota sin marcadores agent:begin -> devuelve contenido completo
    const plain = '---\nid: x\n---\n# Plain\nTexto completo sin marcadores.';
    const plainProj = cognitiveStore.extractAgentProjection(plain);
    assert.equal(plainProj.hasAgentBlock, false);
    assert.equal(plainProj.text, plain);
});

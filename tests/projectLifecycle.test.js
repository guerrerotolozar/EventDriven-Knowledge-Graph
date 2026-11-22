const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const cognitiveStore = require('../src/modules/memory/cognitiveStore');
const { getInfraSnapshot } = require('../src/modules/infra/infraWatcherService');
const lifecycle = require('../src/modules/reconciler/projectLifecycleService');

function writeNoteWithAge(vaultDir, relPath, content, ageDays, nowSec) {
    const fullPath = path.join(vaultDir, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
    const targetDate = new Date((nowSec - ageDays * 86400) * 1000);
    fs.utimesSync(fullPath, targetDate, targetDate);
    return fullPath;
}

describe('Motor de Olvido Asistido de Proyectos (projectLifecycleService + cognitiveStore)', () => {
    let tmpDir;
    let vaultDir;
    let dbPath;
    let db;
    const NOW_SEC = 1_760_000_000;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arturo-lifecycle-test-'));
        vaultDir = path.join(tmpDir, 'Boveda');
        dbPath = path.join(tmpDir, 'cognitive-lifecycle-test.db');
        fs.mkdirSync(vaultDir, { recursive: true });
        db = cognitiveStore.getCognitiveDb(dbPath);
    });

    afterEach(() => {
        cognitiveStore.closeCognitiveDb(dbPath);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('1. Auto-migración de note_metadata, getInfraSnapshot() e inmunidad absoluta de Conceptos/Herramientas/NUCLEO/VIDA/Media', async () => {
        // Verificar columnas migradas en note_metadata
        const cols = db.prepare('PRAGMA table_info(note_metadata)').all().map(c => c.name);
        assert.ok(cols.includes('snooze_multiplier'));
        assert.ok(cols.includes('next_review_ts'));
        assert.ok(cols.includes('lifecycle_state'));

        // Verificar getInfraSnapshot() de solo lectura
        const snap = getInfraSnapshot();
        assert.ok(Array.isArray(snap.dockerContainers));
        assert.ok(snap.buckets && typeof snap.buckets === 'object');

        // Notas inmunes con 120 días de inactividad (incluso forzando tipo: proyecto en una)
        writeNoteWithAge(vaultDir, 'OPERACIONES/Conceptos/Patron_Notario.md', '---\nid: c.notario\ntipo: proyecto\n---\n# Notario', 120, NOW_SEC);
        writeNoteWithAge(vaultDir, 'OPERACIONES/Herramientas/Docker.md', '---\nid: h.docker\ntipo: herramienta\n---\n# Docker', 120, NOW_SEC);
        writeNoteWithAge(vaultDir, 'NUCLEO/05_Filosofia_Arturo.md', '---\nid: n.filo\ntipo: nucleo\n---\n# Filosofia', 120, NOW_SEC);
        writeNoteWithAge(vaultDir, 'VIDA/Metas.md', '---\nid: v.metas\ntipo: vida\n---\n# Metas', 120, NOW_SEC);
        writeNoteWithAge(vaultDir, 'Media/Reel_01.md', '---\nid: m.reel\ntipo: media\n---\n# Reel', 120, NOW_SEC);

        // Órgano troncal con ancla Docker viva (debe excluirse)
        writeNoteWithAge(vaultDir, 'OPERACIONES/Proyectos/Arturo/Arturo.md', [
            '---',
            'id: proyecto.arturo',
            'tipo: proyecto',
            'anclas:',
            '  - contenedor: Arturo-Api',
            '---',
            '# Arturo'
        ].join('\n'), 120, NOW_SEC);

        const res = await lifecycle.evaluarCicloVidaProyectos({
            db,
            vaultPath: vaultDir,
            nowSec: NOW_SEC,
            infraSnapshot: {
                dockerContainers: [{ name: 'Arturo-Api', state: 'running', status: 'Up 2 days' }]
            },
            notifyApi: false
        });

        assert.equal(res.evaluated_count, 0, 'Ninguna nota inmune ni órgano troncal vivo debe evaluarse para purga');
        assert.equal(res.created_count, 0);
    });

    it('2. Noisy-OR: mantiene vivos proyectos con actividad humana O Docker running, dispara solo si ambos caen y jamás escanea BotTrading', async () => {
        // Proyecto A: 90 días sin actividad humana pero Docker running -> S=1.0 -> V=1.0
        writeNoteWithAge(vaultDir, 'OPERACIONES/Proyectos/AppViva/AppViva.md', [
            '---',
            'id: proyecto.app_viva',
            'tipo: proyecto',
            'anclas:',
            '  - contenedor: app-viva-api',
            '---',
            '# AppViva'
        ].join('\n'), 90, NOW_SEC);

        // Proyecto B: sin anclas Docker pero acceso humano hace 3 días -> H > 0.8 -> V > 0.8
        const proyB = 'OPERACIONES/Proyectos/Reciente/Reciente.md';
        writeNoteWithAge(vaultDir, proyB, '---\nid: proyecto.reciente\ntipo: proyecto\nanclas: []\n---\n# Reciente', 90, NOW_SEC);
        cognitiveStore.recordAccess(db, { noteId: proyB, ts: NOW_SEC - 3 * 86400, source: 'commit' });

        // Proyecto C: 60 días sin actividad humana y contenedor desaparecido -> H < 0.1, S = 0 -> V < 0.25 (DISPARA)
        writeNoteWithAge(vaultDir, 'OPERACIONES/Proyectos/Fantasma/Fantasma.md', [
            '---',
            'id: proyecto.fantasma',
            'tipo: proyecto',
            'anclas:',
            '  - contenedor: fantasma-bot',
            'relacionados:',
            '  - concepto.imap_nodejs',
            '---',
            '# Proyecto Fantasma\nUsa [[Integración IMAP Nodejs]].'
        ].join('\n'), 60, NOW_SEC);

        // Verificar que @bot / BotTrading jamás invoca git ni stat
        let botTouched = false;
        const serverBot = lifecycle.computeServerSignal({
            anchors: [
                { type: 'repo', value: '@bot' },
                { type: 'carpeta', value: 'Z:/BotTrading/strategy' }
            ],
            nowSec: NOW_SEC,
            getGitCommitTs: () => { botTouched = true; return NOW_SEC; },
            statPathMtimeSec: () => { botTouched = true; return NOW_SEC; }
        });
        assert.equal(botTouched, false, 'NUNCA debe ejecutar git ni stat sobre @bot / BotTrading');
        assert.equal(serverBot.serverSignal, 0);

        // Mock de notificación a Arturo-Api (best-effort)
        const apiCalls = [];
        const mockFetch = async (url, opts) => {
            apiCalls.push({ url, body: JSON.parse(opts.body) });
            return { ok: true, status: 200 };
        };

        const res = await lifecycle.evaluarCicloVidaProyectos({
            db,
            vaultPath: vaultDir,
            nowSec: NOW_SEC,
            infraSnapshot: {
                dockerContainers: [{ name: 'app-viva-api', state: 'running', status: 'Up 5 days' }]
            },
            notifyApi: true,
            apiUrl: 'http://api:3000',
            fetchImpl: mockFetch
        });

        assert.equal(res.evaluated_count, 3);
        const byId = Object.fromEntries(res.evaluations.map(e => [e.note_id, e]));
        assert.equal(byId['OPERACIONES/Proyectos/AppViva/AppViva.md'].vitality, 1);
        assert.ok(byId[proyB].vitality > 0.5);
        assert.ok(byId['OPERACIONES/Proyectos/Fantasma/Fantasma.md'].vitality < 0.25);
        assert.deepEqual(byId['OPERACIONES/Proyectos/Fantasma/Fantasma.md'].missing_anchors, ['contenedor:fantasma-bot']);

        assert.equal(res.created_count, 1);
        assert.equal(res.created_items[0].trigger_pattern, 'OPERACIONES/Proyectos/Fantasma/Fantasma.md');
        assert.equal(apiCalls.length, 1);
        assert.equal(apiCalls[0].url, 'http://api:3000/api/notifications');
        assert.equal(apiCalls[0].body.tipo, 'prospective_review');
    });

    it('3. Regla anti-spam: máx. 1 nueva por ciclo de 24h, tope 2 pendientes simultáneas y aviso efímero único cada 24h', async () => {
        writeNoteWithAge(vaultDir, 'OPERACIONES/Proyectos/Viejo1/Viejo1.md', '---\ntipo: proyecto\n---\n# V1', 90, NOW_SEC);
        writeNoteWithAge(vaultDir, 'OPERACIONES/Proyectos/Viejo2/Viejo2.md', '---\ntipo: proyecto\n---\n# V2', 75, NOW_SEC);
        writeNoteWithAge(vaultDir, 'OPERACIONES/Proyectos/Viejo3/Viejo3.md', '---\ntipo: proyecto\n---\n# V3', 60, NOW_SEC);

        // Ciclo 1: crea SOLO 1 (el de menor vitalidad: Viejo1, 90d)
        const r1 = await lifecycle.evaluarCicloVidaProyectos({
            db, vaultPath: vaultDir, nowSec: NOW_SEC, notifyApi: false
        });
        assert.equal(r1.created_count, 1);
        assert.equal(r1.created_items[0].trigger_pattern, 'OPERACIONES/Proyectos/Viejo1/Viejo1.md');

        // Re-ejecución inmediata (mismo día): 0 nuevas por cooldown 24h
        const r1b = await lifecycle.evaluarCicloVidaProyectos({
            db, vaultPath: vaultDir, nowSec: NOW_SEC + 3600, notifyApi: false
        });
        assert.equal(r1b.created_count, 0);

        // Ciclo 2 (+25h): crea la 2.ª (Viejo2) -> total activas = 2
        const r2 = await lifecycle.evaluarCicloVidaProyectos({
            db, vaultPath: vaultDir, nowSec: NOW_SEC + 25 * 3600, notifyApi: false
        });
        assert.equal(r2.created_count, 1);
        assert.equal(r2.created_items[0].trigger_pattern, 'OPERACIONES/Proyectos/Viejo2/Viejo2.md');

        // Ciclo 3 (+50h): ya hay 2 pendientes simultáneas -> 0 nuevas (tope 2)
        const r3 = await lifecycle.evaluarCicloVidaProyectos({
            db, vaultPath: vaultDir, nowSec: NOW_SEC + 50 * 3600, notifyApi: false
        });
        assert.equal(r3.created_count, 0);

        // Aviso efímero compacto para preInvocationController: devuelve 1 y respeta cooldown 24h
        const notice1 = lifecycle.consumeEphemeralLifecycleNotice(db, NOW_SEC + 50 * 3600);
        assert.ok(notice1 && notice1.includes('REVISIÓN DE PROYECTO INACTIVO'));
        const notice2 = lifecycle.consumeEphemeralLifecycleNotice(db, NOW_SEC + 51 * 3600);
        assert.equal(notice2, null, 'No debe volver a mostrar aviso efímero dentro de 24h');
    });

    it('4. resolveProjectDecision: keep_alive duplica snooze_multiplier, extract_concepts_only emite guía y approve_purge hace soft-purge sin tocar Conceptos', async () => {
        const conceptPath = writeNoteWithAge(
            vaultDir,
            'OPERACIONES/Conceptos/IMAP_Nodejs.md',
            '---\nid: concepto.imap\ntipo: concepto\n---\n# IMAP Node.js',
            80,
            NOW_SEC
        );
        const pKeep = 'OPERACIONES/Proyectos/PKeep/PKeep.md';
        const pExtract = 'OPERACIONES/Proyectos/PExtract/PExtract.md';
        const pPurge = 'OPERACIONES/Proyectos/PPurge/PPurge.md';

        writeNoteWithAge(vaultDir, pKeep, '---\ntipo: proyecto\n---\n# PKeep', 80, NOW_SEC);
        writeNoteWithAge(vaultDir, pExtract, '---\ntipo: proyecto\n---\n# PExtract con [[IMAP_Nodejs]]', 80, NOW_SEC);
        const purgeFullPath = writeNoteWithAge(vaultDir, pPurge, '---\ntipo: proyecto\n---\n# PPurge con [[IMAP_Nodejs]]', 80, NOW_SEC);

        // Sembrar arista hebbiana entre PPurge y el concepto para comprobar limpieza de aristas huérfanas
        cognitiveStore.recordHebbianCoactivation(db, [pPurge, 'OPERACIONES/Conceptos/IMAP_Nodejs.md'], NOW_SEC - 80 * 86400);

        const itemKeep = cognitiveStore.createProspectiveItem(db, {
            triggerType: lifecycle.TRIGGER_TYPE_PROJECT_DECAY,
            triggerPattern: pKeep,
            payload: { note_id: pKeep, project_name: 'PKeep', vitality: 0.1 },
            createdAt: NOW_SEC
        }).item;

        const itemExtract = cognitiveStore.createProspectiveItem(db, {
            triggerType: lifecycle.TRIGGER_TYPE_PROJECT_DECAY,
            triggerPattern: pExtract,
            payload: { note_id: pExtract, project_name: 'PExtract', vitality: 0.08, linked_concepts: ['IMAP_Nodejs'] },
            createdAt: NOW_SEC
        }).item;

        const itemPurge = cognitiveStore.createProspectiveItem(db, {
            triggerType: lifecycle.TRIGGER_TYPE_PROJECT_DECAY,
            triggerPattern: pPurge,
            payload: { note_id: pPurge, project_name: 'PPurge', vitality: 0.05, linked_concepts: ['IMAP_Nodejs'] },
            createdAt: NOW_SEC
        }).item;

        // A. keep_alive: snooze_multiplier 1.0 -> 2.0, next_review_ts = NOW_SEC + 60d, access_log source='lifecycle_keep'
        const resKeep = lifecycle.resolveProjectDecision(db, itemKeep.id, 'keep_alive', {
            vaultPath: vaultDir,
            nowSec: NOW_SEC
        });
        assert.equal(resKeep.snooze_multiplier, 2.0);
        assert.equal(resKeep.next_review_ts, NOW_SEC + 60 * 86400);
        assert.equal(resKeep.lifecycle_state, 'snoozed');
        const accessRows = db.prepare("SELECT source FROM access_log WHERE note_id = ? AND source = 'lifecycle_keep'").all(pKeep);
        assert.equal(accessRows.length, 1);

        // Segunda invocación de keep_alive debe duplicar 2.0 -> 4.0
        const itemKeep2 = cognitiveStore.createProspectiveItem(db, {
            triggerType: lifecycle.TRIGGER_TYPE_PROJECT_DECAY,
            triggerPattern: pKeep,
            payload: { note_id: pKeep, project_name: 'PKeep', vitality: 0.1 },
            createdAt: NOW_SEC + 61 * 86400
        }).item;
        const resKeep2 = lifecycle.resolveProjectDecision(db, itemKeep2.id, 'keep_alive', {
            vaultPath: vaultDir,
            nowSec: NOW_SEC + 61 * 86400
        });
        assert.equal(resKeep2.snooze_multiplier, 4.0);

        // B. extract_concepts_only: genera _Reportes/Extraccion_PExtract.md y marca concepts_extracted
        const resExtract = lifecycle.resolveProjectDecision(db, itemExtract.id, 'extract_concepts_only', {
            vaultPath: vaultDir,
            nowSec: NOW_SEC
        });
        assert.equal(resExtract.lifecycle_state, 'concepts_extracted');
        assert.equal(fs.existsSync(resExtract.guide_path), true);
        const guideMd = fs.readFileSync(resExtract.guide_path, 'utf8');
        assert.ok(guideMd.includes('IMAP_Nodejs'));
        assert.ok(guideMd.includes('- [ ]'));

        // C. approve_purge: mueve SOLO PPurge.md a _Reportes/Archivo_Purgado/, limpia hebbian_edges y deja intacto Conceptos/
        const resPurge = lifecycle.resolveProjectDecision(db, itemPurge.id, 'approve_purge', {
            vaultPath: vaultDir,
            nowSec: NOW_SEC
        });
        assert.equal(resPurge.moved_file, true);
        assert.equal(resPurge.lifecycle_state, 'purged');
        assert.equal(fs.existsSync(purgeFullPath), false, 'La nota de proyecto original debe haberse movido');
        assert.equal(fs.existsSync(resPurge.archived_path), true, 'Debe existir copia reversible en _Reportes/Archivo_Purgado/');
        assert.ok(resPurge.archived_path.includes(path.join('_Reportes', 'Archivo_Purgado')));
        assert.equal(fs.existsSync(conceptPath), true, 'El concepto reutilizable debe permanecer 100% intacto');
        assert.equal(resPurge.deleted_hebbian_edges, 1, 'Debe limpiar aristas hebbianas huérfanas del proyecto purgado');

        const remainingEdges = db.prepare('SELECT COUNT(*) AS c FROM hebbian_edges WHERE src_id = ? OR dst_id = ?').get(pPurge, pPurge).c;
        assert.equal(remainingEdges, 0);
    });
});

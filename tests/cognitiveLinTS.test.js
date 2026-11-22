const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { DatabaseSync } = require('node:sqlite');
const linTS = require('../src/modules/memory/linTS');
const cognitiveStore = require('../src/modules/memory/cognitiveStore');
const { formatearBloqueContexto } = require('../src/modules/memory/memoryService');
const { parseRecentTranscript } = require('../src/hooks/agyLifecycleHook');

describe('Cognitive Architecture v3.1+ (LinTS + SQLite + FTS5 + Ledger)', () => {
    let tmpDir;
    let dbPath;
    let db;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arturo-cog-test-'));
        dbPath = path.join(tmpDir, 'cognitive-test.db');
        db = cognitiveStore.getCognitiveDb(dbPath);
    });

    afterEach(() => {
        cognitiveStore.closeCognitiveDb(dbPath);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('LinTS applyTurnUpdate aplica gamma una sola vez por turno (no por fila)', () => {
        const modelBatch = linTS.createInitialModel();
        const modelSeq = linTS.createInitialModel();

        const x1 = [1, 0.8, 0.7, 0.5, 0.2, 0.6, 1];
        const x2 = [1, 0.3, 0.4, 0.1, 0.0, 0.5, 0];

        // Actualización correcta por turno (1 solo decaimiento gamma = 0.96)
        linTS.applyTurnUpdate(modelBatch, [
            { x: x1, reward: 0.35 },
            { x: x2, reward: -0.15 }
        ]);

        // Si aplicáramos updateModel dos veces, decaería 0.96^2 en la matriz A
        linTS.updateModel(modelSeq, x1, 0.35);
        linTS.updateModel(modelSeq, x2, -0.15);

        // Con lambda = 2.0: A[0] en batch = 0.96*2 + 0.04*2 + 1 + 1 = 4.00
        assert.ok(Math.abs(modelBatch.A[0] - 4.0) < 1e-9, `A[0] esperado 4.0, recibido ${modelBatch.A[0]}`);
        // Mientras que en secuencial sería 0.96*(2 + 1) + 0.04*2 + 1 = 3.96
        assert.ok(modelBatch.A[0] > modelSeq.A[0], 'Batch por turno no debe aplicar gamma doble');
    });

    it('FTS5 sanitiza operadores y puntuación peligrosa sin lanzar errores', () => {
        cognitiveStore.upsertFtsNote(db, {
            noteId: 'Proyectos/Coucou.md',
            title: 'Coucou',
            projectName: 'Coucou',
            content: 'Integración de Coucou con Arturo en Android y Now Bar.'
        });
        cognitiveStore.upsertFtsNote(db, {
            noteId: 'Proyectos/Oasis.md',
            title: 'Oasis',
            projectName: 'Oasis',
            content: 'Bot de WhatsApp y tienda.'
        });

        const dangerousQuery = 'coucou: OR (arturo-app)* "test"/foo [123] AND NOT';
        const sanitized = cognitiveStore.sanitizeFtsQuery(dangerousQuery);
        assert.ok(sanitized.includes('"coucou"'));
        assert.ok(!sanitized.includes(':'));
        assert.ok(!sanitized.includes('*'));

        const hits = cognitiveStore.searchFtsNotes(db, dangerousQuery, 5);
        assert.equal(hits.length, 1);
        assert.equal(hits[0].note_id, 'Proyectos/Coucou.md');
    });

    it('TTL de 45 min expira filas viejas con reward 0.0 sin tocar LinTS ni reputación', () => {
        const nowSec = 1_700_000_000;
        const oldTs = nowSec - (46 * 60); // 46 min atrás (> 45 min)

        const modelBefore = cognitiveStore.loadLinTsModel(db);
        const repBefore = cognitiveStore.getNoteReputationScore(db, 'Proyectos/Old.md');

        cognitiveStore.logInjectionTurn(db, {
            turnId: 'turn-old',
            chatUuid: 'chat-ttl',
            nowSec: oldTs,
            candidates: [{
                note_id: 'Proyectos/Old.md',
                was_injected: true,
                features: [1, 0.5, 0.6, 0.2, 0.1, 0.5, 0],
                r_hat: 0.2,
                base_cos: 0.6
            }]
        });

        const res = cognitiveStore.evaluatePendingLedger(db, {
            chatUuid: 'chat-ttl',
            nextQueryVec: new Float32Array([1, 0, 0, 0]),
            nowSec
        });

        assert.equal(res.expired, 1);
        assert.equal(res.evaluated, 0);
        assert.equal(res.updatesApplied, 0);

        const modelAfter = cognitiveStore.loadLinTsModel(db);
        const repAfter = cognitiveStore.getNoteReputationScore(db, 'Proyectos/Old.md');
        assert.deepEqual(modelAfter.A, modelBefore.A);
        assert.deepEqual(modelAfter.b, modelBefore.b);
        assert.equal(repAfter, repBefore);
    });

    it('Alineación pasiva estricta (> 0.08 y > 0.55) bloquea notas genéricas como Filosofía y castiga contrafactuales', () => {
        const nowSec = 1_700_000_000;
        // Vectores unitarios simples en 4D para controlar cosenos exactos
        const nextQueryVec = new Float32Array([1, 0, 0, 0]);
        // Filosofía: cosNext = 0.75, pero base_cos = 0.72 -> delta = 0.03 <= 0.08 -> NO debe premiarse!
        const vecFilosofia = new Float32Array([0.75, Math.sqrt(1 - 0.75 * 0.75), 0, 0]);
        // Nota útil real: cosNext = 0.70, base_cos = 0.50 -> delta = 0.20 > 0.08 y 0.70 > 0.55 -> +0.35
        const vecUtil = new Float32Array([0.70, Math.sqrt(1 - 0.70 * 0.70), 0, 0]);
        // Nota suprimida contrafactual: cosNext = 0.80, base_cos = 0.45 -> delta = 0.35 > 0.08 -> -0.25
        const vecSuprimida = new Float32Array([0.80, Math.sqrt(1 - 0.80 * 0.80), 0, 0]);

        cognitiveStore.setCachedNoteEmbedding('05_Filosofia_Arturo.md', vecFilosofia);
        cognitiveStore.setCachedNoteEmbedding('Proyectos/Util.md', vecUtil);
        cognitiveStore.setCachedNoteEmbedding('Proyectos/Suprimida.md', vecSuprimida);

        cognitiveStore.logInjectionTurn(db, {
            turnId: 'turn-1',
            chatUuid: 'chat-align',
            nowSec: nowSec - 60,
            candidates: [
                {
                    note_id: '05_Filosofia_Arturo.md',
                    was_injected: true,
                    features: [1, 0.5, 0.72, 0.2, 0.1, 0.5, 0],
                    r_hat: 0.25,
                    base_cos: 0.72
                },
                {
                    note_id: 'Proyectos/Util.md',
                    was_injected: true,
                    features: [1, 0.4, 0.50, 0.2, 0.1, 0.5, 0],
                    r_hat: 0.15,
                    base_cos: 0.50
                },
                {
                    note_id: 'Proyectos/Suprimida.md',
                    was_injected: false,
                    features: [1, 0.3, 0.45, 0.1, 0.0, 0.5, 0],
                    r_hat: -0.05,
                    base_cos: 0.45
                }
            ]
        });

        const res = cognitiveStore.evaluatePendingLedger(db, {
            chatUuid: 'chat-align',
            nextQueryVec,
            nowSec
        });

        assert.equal(res.evaluated, 3);
        assert.equal(res.updatesApplied, 3);

        const rows = db.prepare('SELECT note_id, reward FROM injection_ledger WHERE chat_uuid = ? ORDER BY id ASC').all('chat-align');
        const byNote = Object.fromEntries(rows.map(r => [r.note_id, r.reward]));

        assert.equal(byNote['05_Filosofia_Arturo.md'], -0.15);
        assert.equal(byNote['Proyectos/Util.md'], 0.35);
        assert.equal(byNote['Proyectos/Suprimida.md'], -0.25);

        // Confirmar que la alineación pasiva NO escribe en access_log (cero cámara de eco)
        const accessCount = db.prepare('SELECT COUNT(*) AS c FROM access_log WHERE chat_uuid = ?').get('chat-align').c;
        assert.equal(accessCount, 0);
    });

    it('Fan Effect >= 0 incluso con hubs muy conectados y caché LRU Float32Array respeta límite 60', () => {
        const nowSec = 1_700_000_000;
        // Crear un hub conectado a 30 nodos con peso alto (weighted_fan > 20 => log(1+20) > 3.0)
        const neighbors = [];
        for (let i = 0; i < 30; i++) {
            neighbors.push(`Nodo_${i}.md`);
        }
        for (const n of neighbors) {
            cognitiveStore.recordHebbianCoactivation(db, ['Hub_Central.md', n], nowSec, { eta: 0.9, wMax: 1.0 });
        }

        const score = cognitiveStore.computeHebbianContextScore(db, 'Nodo_0.md', ['Hub_Central.md']);
        assert.ok(score >= 0 && score <= 1, `Fan score debe estar en [0,1], recibido ${score}`);

        // Verificar límite de caché LRU Float32Array (máx 60)
        for (let i = 0; i < 75; i++) {
            cognitiveStore.setCachedNoteEmbedding(`lru_note_${i}`, [i, i + 1, 0, 1]);
        }
        assert.ok(cognitiveStore.getEmbeddingCacheSize() <= cognitiveStore.MAX_EMBEDDING_CACHE);
        const cached = cognitiveStore.getCachedNoteEmbedding('lru_note_74');
        assert.ok(cached instanceof Float32Array);
    });

    it('backfillFtsFromVault indexa notas faltantes y recordAccess bloquea notas automáticas de infraestructura', () => {
        const nowSec = 1_700_000_000;
        const notes = [
            { ruta: 'Proyectos/Arturo.md', project_name: 'Arturo', contenido: 'Arquitectura cognitiva LinTS.' },
            { ruta: 'OPERACIONES/Infraestructura/Hardware y Servidores.md', project_name: 'Infra', contenido: 'RTX 5060 Ti 16GB.' }
        ];

        const bf1 = cognitiveStore.backfillFtsFromVault(db, notes);
        assert.equal(bf1.inserted, 2);
        assert.equal(bf1.totalFts, 2);

        const bf2 = cognitiveStore.backfillFtsFromVault(db, notes);
        assert.equal(bf2.inserted, 0);

        const ftsHits = cognitiveStore.searchFtsNotes(db, 'LinTS', 5);
        assert.equal(ftsHits.length, 1);
        assert.equal(ftsHits[0].note_id, 'Proyectos/Arturo.md');

        // Protección contra contaminación de INFRA:WATCHER, archivos de código y rutas absolutas
        cognitiveStore.recordAccess(db, { noteId: 'OPERACIONES/Infraestructura/Hardware y Servidores.md', chatUuid: 'c1', ts: nowSec, source: 'commit' });
        cognitiveStore.recordAccess(db, { noteId: 'OPERACIONES/Infraestructura/Mapa_Directorios.md', chatUuid: 'c1', ts: nowSec, source: 'commit' });
        cognitiveStore.recordAccess(db, { noteId: 'OPERACIONES/Infraestructura/Mapa_Directorios_y_Espacio_Servidor.md', chatUuid: 'c1', ts: nowSec, source: 'commit' });
        cognitiveStore.recordAccess(db, { noteId: 'cognitiveStore.js', chatUuid: 'c1', ts: nowSec, source: 'commit' });
        cognitiveStore.recordAccess(db, { noteId: 'app.py', chatUuid: 'c1', ts: nowSec, source: 'commit' });
        cognitiveStore.recordAccess(db, { noteId: 'C:/Users/Usuario/nota.md', chatUuid: 'c1', ts: nowSec, source: 'commit' });
        cognitiveStore.recordAccess(db, { noteId: '_Reportes/Plan_Remodelacion_Boveda.md', chatUuid: 'c1', ts: nowSec, source: 'commit' });
        cognitiveStore.recordAccess(db, { noteId: 'Proyectos/Arturo.md', chatUuid: 'c1', ts: nowSec, source: 'infra' });
        cognitiveStore.recordAccess(db, { noteId: 'Proyectos/Arturo.md', chatUuid: 'c1', ts: nowSec, source: 'commit' });

        cognitiveStore.recordHebbianCoactivation(db, [
            'Proyectos/Arturo.md',
            'cognitiveStore.js',
            'OPERACIONES/Infraestructura/Mapa_Directorios_y_Espacio_Servidor.md'
        ], nowSec);

        const rows = db.prepare('SELECT note_id FROM access_log').all();
        assert.equal(rows.length, 1);
        assert.equal(rows[0].note_id, 'Proyectos/Arturo.md');
        const edgeRows = db.prepare('SELECT * FROM hebbian_edges').all();
        assert.equal(edgeRows.length, 0);
    });

    it('Auto-migra fts_notes de 4 a 5 columnas (aliases) y bm25 aplica pesos posicionales correctos', () => {
        // Simular una DB legacy con fts_notes de 4 columnas
        const legacyPath = path.join(tmpDir, 'legacy-fts.db');
        const rawDb = new DatabaseSync(legacyPath);
        rawDb.exec(`
            CREATE VIRTUAL TABLE fts_notes USING fts5(
                note_id UNINDEXED,
                title,
                project_name,
                content,
                tokenize='unicode61'
            );
            INSERT INTO fts_notes (note_id, title, project_name, content)
            VALUES ('Proyectos/Legacy.md', 'Legacy', 'Arturo', '---\naliases:\n  - AliasLegacy\n---\nContenido preservado.');
        `);
        rawDb.close();

        // Abrir vía getCognitiveDb debe auto-migrar a 5 columnas preservando filas y YAML aliases
        const migratedDb = cognitiveStore.getCognitiveDb(legacyPath);
        try {
            const cols = migratedDb.prepare('PRAGMA table_info(fts_notes)').all().map(c => c.name);
            assert.deepEqual(cols, ['note_id', 'title', 'project_name', 'aliases', 'content']);

            const aliasHit = cognitiveStore.searchFtsNotes(migratedDb, 'AliasLegacy', 5);
            assert.equal(aliasHit.length, 1);
            assert.equal(aliasHit[0].note_id, 'Proyectos/Legacy.md');

            // Verificar jerarquía de pesos bm25(0.0, 2.0, 1.5, 1.8, 1.0): title (2.0) > aliases (1.8) > project_name (1.5) > content (1.0)
            cognitiveStore.upsertFtsNote(migratedDb, { noteId: 'A_Title.md', title: 'Zeppelin', projectName: '', aliases: '', content: 'texto neutro uno dos' });
            cognitiveStore.upsertFtsNote(migratedDb, { noteId: 'B_Alias.md', title: 'Otro', projectName: '', aliases: 'Zeppelin', content: 'texto neutro uno dos' });
            cognitiveStore.upsertFtsNote(migratedDb, { noteId: 'C_Proj.md', title: 'Otro', projectName: 'Zeppelin', aliases: '', content: 'texto neutro uno dos' });
            cognitiveStore.upsertFtsNote(migratedDb, { noteId: 'D_Body.md', title: 'Otro', projectName: '', aliases: '', content: 'Zeppelin neutro uno dos' });

            const ranked = cognitiveStore.searchFtsNotes(migratedDb, 'Zeppelin', 10);
            assert.deepEqual(
                ranked.map(r => r.note_id),
                ['A_Title.md', 'B_Alias.md', 'C_Proj.md', 'D_Body.md']
            );
        } finally {
            cognitiveStore.closeCognitiveDb(legacyPath);
        }
    });

    it('note_metadata persiste aliases y note_role al re-indexar fts_notes y soporta transacciones anidadas', () => {
        const nowSec = 1_700_000_000;
        cognitiveStore.upsertFtsNote(db, {
            noteId: 'OPERACIONES/Proyectos/Arturo/Arturo.md',
            title: 'Arturo',
            projectName: 'Arturo',
            content: 'Orquestador principal del ecosistema.'
        });

        // Guardar metadata dentro de una transacción externa (prueba SAVEPOINT reentrante)
        cognitiveStore.runInTransaction(db, () => {
            cognitiveStore.upsertNoteMetadata(db, {
                noteId: 'OPERACIONES/Proyectos/Arturo/Arturo.md',
                aliases: ['Torre Core', 'Jefe IA'],
                noteRole: 'project_hub',
                updatedAt: nowSec
            });
        });

        const meta = cognitiveStore.getNoteMetadata(db, 'OPERACIONES/Proyectos/Arturo/Arturo.md');
        assert.equal(meta.note_role, 'project_hub');
        assert.ok(meta.aliases.includes('Torre Core'));

        // Re-indexar la nota desde vault (sin pasar aliases) NO debe borrar aliases persistidos
        cognitiveStore.upsertFtsNote(db, {
            noteId: 'OPERACIONES/Proyectos/Arturo/Arturo.md',
            title: 'Arturo',
            projectName: 'Arturo',
            content: '---\naliases:\n  - AliasYaml\n---\nCuerpo actualizado.'
        });

        const hit1 = cognitiveStore.searchFtsNotes(db, 'Torre Core', 5);
        assert.equal(hit1.length, 1);
        assert.equal(hit1[0].note_id, 'OPERACIONES/Proyectos/Arturo/Arturo.md');

        const hit2 = cognitiveStore.searchFtsNotes(db, 'AliasYaml', 5);
        assert.equal(hit2.length, 1);
        assert.equal(hit2[0].note_id, 'OPERACIONES/Proyectos/Arturo/Arturo.md');
    });

    it('recordExplicitCodeSignal aplica +1.0 en ledger/LinTS/reputación y access_log sin meter .js', () => {
        const nowSec = 1_700_000_000;
        const noteId = 'OPERACIONES/Proyectos/Arturo/Arturo.md';

        cognitiveStore.upsertFtsNote(db, {
            noteId,
            title: 'Arturo',
            projectName: 'Arturo',
            content: 'El almacenamiento cognitivo vive en cognitiveStore.js y memoryService.js.'
        });

        cognitiveStore.logInjectionTurn(db, {
            turnId: 'turn-code-1',
            chatUuid: 'chat-code',
            nowSec: nowSec - 120,
            candidates: [{
                note_id: noteId,
                was_injected: true,
                features: [1, 0.7, 0.8, 0.3, 0.2, 0.5, 1],
                r_hat: 0.4,
                base_cos: 0.8
            }]
        });

        const modelBefore = cognitiveStore.loadLinTsModel(db);
        const repBefore = cognitiveStore.getNoteReputationScore(db, noteId);

        const res = cognitiveStore.recordExplicitCodeSignal(db, {
            chatUuid: 'chat-code',
            filesTouched: ['cognitiveStore.js', 'unrelated.py'],
            nowSec
        });

        assert.deepEqual(res.matchedNotes, [noteId]);
        assert.equal(res.updatesApplied, 1);

        const ledgerRow = db.prepare('SELECT reward, resolved_ts FROM injection_ledger WHERE chat_uuid = ?').get('chat-code');
        assert.equal(ledgerRow.reward, 1.0);
        assert.equal(ledgerRow.resolved_ts, nowSec);

        const modelAfter = cognitiveStore.loadLinTsModel(db);
        assert.notDeepEqual(modelAfter.b, modelBefore.b);
        assert.ok(cognitiveStore.getNoteReputationScore(db, noteId) > repBefore);

        const accessRows = db.prepare('SELECT note_id, source FROM access_log WHERE chat_uuid = ?').all('chat-code');
        assert.equal(accessRows.length, 1);
        assert.equal(accessRows[0].note_id, noteId);
        assert.equal(accessRows[0].source, 'explicit');

        // Confirmar que ningún archivo .js entró a access_log o hebbian_edges
        const badAccess = db.prepare("SELECT COUNT(*) AS c FROM access_log WHERE note_id LIKE '%.js'").get().c;
        assert.equal(badAccess, 0);
    });

    it('runCognitiveSleepConsolidation respeta guard de 24h y poda < 0.05 preservando aristas nuevas eta=0.15', () => {
        const t0 = 1_700_000_000;
        // Arista orgánica nueva (eta=0.15 -> weight=0.15) y arista moribunda (0.04)
        cognitiveStore.recordHebbianCoactivation(db, ['Notas/A.md', 'Notas/B.md'], t0, { eta: 0.15, wMax: 1.0 });
        db.prepare('INSERT INTO hebbian_edges (src_id, dst_id, weight, last_ts) VALUES (?, ?, ?, ?)')
            .run('Notas/C.md', 'Notas/D.md', 0.04, t0);

        const r1 = cognitiveStore.runCognitiveSleepConsolidation(db, t0);
        assert.equal(r1.skipped, false);
        assert.equal(r1.prunedEdges, 1);

        // La arista nueva (0.15 * 0.985 = 0.14775 >= 0.05) sobrevive!
        const remaining = db.prepare('SELECT src_id, dst_id, weight FROM hebbian_edges').all();
        assert.equal(remaining.length, 1);
        assert.equal(remaining[0].src_id, 'Notas/A.md');
        assert.ok(remaining[0].weight > 0.14);

        // Llamada 1 hora después debe omitirse por guard 24h
        const r2 = cognitiveStore.runCognitiveSleepConsolidation(db, t0 + 3600);
        assert.equal(r2.skipped, true);
        assert.equal(r2.reason, 'cooldown_24h');

        // Llamada tras 24h sí ejecuta
        const r3 = cognitiveStore.runCognitiveSleepConsolidation(db, t0 + 86400);
        assert.equal(r3.skipped, false);

        // computeWeightedFan y getTopWeightedFan
        const fanA = cognitiveStore.computeWeightedFan(db, 'Notas/A.md');
        assert.ok(fanA > 0.14);
        const topFan = cognitiveStore.getTopWeightedFan(db, 5);
        assert.equal(topFan.length, 2);
        assert.ok(topFan[0].weighted_fan > 0.14);
    });

    it('formatearBloqueContexto usa age_hours sin imprimir undefinedh y parseRecentTranscript acota al último USER_INPUT', () => {
        const blockWithAge = formatearBloqueContexto([
            {
                source_table: 'episodic',
                chat_uuid: 'abcd1234-0000',
                project_name: 'Arturo',
                age_hours: 1.5,
                similarity: 0.82,
                fact_text: 'Ajuste de arquitectura cognitiva.'
            },
            {
                source_table: 'episodic',
                chat_uuid: 'efgh5678-0000',
                project_name: 'Arturo',
                similarity: 0.77,
                fact_text: 'Sin campo age_hours explícito.'
            }
        ], []);
        assert.ok(blockWithAge.includes('hace 1.5h'));
        assert.ok(blockWithAge.includes('hace 0h'));
        assert.ok(!blockWithAge.includes('undefinedh'));

        // Probar parseRecentTranscript acotado desde el último USER_INPUT
        const fakeTranscript = path.join(tmpDir, 'transcript_full.jsonl');
        const lines = [
            JSON.stringify({ step_index: 10, type: 'USER_INPUT', content: 'Edita env.js' }),
            JSON.stringify({
                step_index: 11,
                type: 'PLANNER_RESPONSE',
                tool_calls: [{ name: 'edit_file', args: { Path: 'Z:\\Cerebro\\src\\core\\env.js' } }]
            }),
            JSON.stringify({ step_index: 12, type: 'USER_INPUT', content: 'Solo revisa el estado' }),
            JSON.stringify({ step_index: 13, type: 'PLANNER_RESPONSE', content: 'Revisión completada sin editar archivos.' })
        ];
        fs.writeFileSync(fakeTranscript, lines.join('\n') + '\n', 'utf8');

        const parsed = parseRecentTranscript(fakeTranscript);
        assert.equal(parsed.maxStep, 13);
        assert.deepEqual(parsed.filesTouched, []);
        assert.ok(parsed.lastAssistantText.includes('Revisión completada'));
    });
});

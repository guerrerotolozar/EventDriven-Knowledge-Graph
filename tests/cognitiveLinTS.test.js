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

    it('P0: evaluatePendingLedger cumple JUDGE_2 #14 y JUDGE_1 #1/#2 (sin contrafactuales, sin efecto techo y sin castigo por cache miss)', () => {
        const nowSec = 1_700_000_000;
        const nextQueryVec = new Float32Array([1, 0, 0, 0]);
        // Nota genérica con base_cos = 0.72 y cosNext = 0.74 (delta 0.02 <= 0.05 y base_cos < 0.78) -> sin señal (p=0.0, c=1.0)
        const vecFilosofia = new Float32Array([0.74, Math.sqrt(1 - 0.74 * 0.74), 0, 0]);
        // Nota útil real que mejora: cosNext = 0.70, base_cos = 0.50 -> p=0.70, c=2.4
        const vecUtil = new Float32Array([0.70, Math.sqrt(1 - 0.70 * 0.70), 0, 0]);
        // Nota excelente ya cercana al techo: base_cos = 0.90, cosNext = 0.91 -> sostiene alta relevancia -> p=0.70, c=2.4
        const vecExcelente = new Float32Array([0.91, Math.sqrt(1 - 0.91 * 0.91), 0, 0]);
        // Nota suprimida (was_injected=0): JAMÁS debe actualizar LinTS ni reputación (JUDGE_2 #14)
        const vecSuprimida = new Float32Array([0.85, Math.sqrt(1 - 0.85 * 0.85), 0, 0]);

        cognitiveStore.setCachedNoteEmbedding('05_Filosofia_Arturo.md', vecFilosofia);
        cognitiveStore.setCachedNoteEmbedding('Proyectos/Util.md', vecUtil);
        cognitiveStore.setCachedNoteEmbedding('Proyectos/Excelente.md', vecExcelente);
        cognitiveStore.setCachedNoteEmbedding('Proyectos/Suprimida.md', vecSuprimida);
        // Proyectos/CacheMiss.md NO se agrega a la caché LRU -> debe omitirse sin penalizar

        const repMissBefore = cognitiveStore.getNoteReputationScore(db, 'Proyectos/CacheMiss.md');
        const repSupBefore = cognitiveStore.getNoteReputationScore(db, 'Proyectos/Suprimida.md');

        cognitiveStore.logInjectionTurn(db, {
            turnId: 'turn-1',
            chatUuid: 'chat-align',
            nowSec: nowSec - 60,
            candidates: [
                {
                    note_id: '05_Filosofia_Arturo.md',
                    was_injected: true,
                    features: [1, 0.5, 0.72, 0.2, 0.1, 0.5, 0],
                    r_hat: 0.35,
                    base_cos: 0.72
                },
                {
                    note_id: 'Proyectos/Util.md',
                    was_injected: true,
                    features: [1, 0.4, 0.50, 0.2, 0.1, 0.5, 0],
                    r_hat: 0.33,
                    base_cos: 0.50
                },
                {
                    note_id: 'Proyectos/Excelente.md',
                    was_injected: true,
                    features: [1, 0.9, 0.90, 0.5, 0.1, 0.7, 1],
                    r_hat: 0.75,
                    base_cos: 0.90
                },
                {
                    note_id: 'Proyectos/CacheMiss.md',
                    was_injected: true,
                    features: [1, 0.5, 0.0, 0.2, 0.0, 0.5, 1],
                    r_hat: 0.34,
                    base_cos: 0.0
                },
                {
                    note_id: 'Proyectos/Suprimida.md',
                    was_injected: false,
                    features: [1, 0.3, 0.45, 0.1, 0.0, 0.5, 0],
                    r_hat: 0.20,
                    base_cos: 0.45
                }
            ]
        });

        const res = cognitiveStore.evaluatePendingLedger(db, {
            chatUuid: 'chat-align',
            nextQueryVec,
            nowSec
        });

        assert.equal(res.evaluated, 5);
        assert.equal(res.updatesApplied, 3);
        assert.equal(res.skippedUnobservable, 1);
        assert.equal(res.skippedCounterfactual, 1);

        const rows = db.prepare('SELECT note_id, reward FROM injection_ledger WHERE chat_uuid = ? ORDER BY id ASC').all('chat-align');
        const byNote = Object.fromEntries(rows.map(r => [r.note_id, r.reward]));

        assert.equal(byNote['05_Filosofia_Arturo.md'], 0.0);
        assert.equal(byNote['Proyectos/Util.md'], 0.70);
        assert.equal(byNote['Proyectos/Excelente.md'], 0.70);
        assert.equal(byNote['Proyectos/CacheMiss.md'], null);
        assert.equal(byNote['Proyectos/Suprimida.md'], null);

        // Cache miss y suprimida jamás alteran reputación
        assert.equal(cognitiveStore.getNoteReputationScore(db, 'Proyectos/CacheMiss.md'), repMissBefore);
        assert.equal(cognitiveStore.getNoteReputationScore(db, 'Proyectos/Suprimida.md'), repSupBefore);

        // Verificar que solo un contrafactual aislado (was_injected=0) NO muta (A, b) en LinTS
        const modelBeforeCf = cognitiveStore.loadLinTsModel(db);
        cognitiveStore.logInjectionTurn(db, {
            turnId: 'turn-cf-only',
            chatUuid: 'chat-cf',
            nowSec: nowSec - 10,
            candidates: [{
                note_id: 'Proyectos/Suprimida.md',
                was_injected: false,
                features: [1, 0.8, 0.80, 0.5, 0.2, 0.5, 1],
                r_hat: 0.25,
                base_cos: 0.45
            }]
        });
        const cfRes = cognitiveStore.evaluatePendingLedger(db, { chatUuid: 'chat-cf', nextQueryVec, nowSec });
        assert.equal(cfRes.updatesApplied, 0);
        assert.equal(cfRes.skippedCounterfactual, 1);
        const modelAfterCf = cognitiveStore.loadLinTsModel(db);
        assert.deepEqual(modelAfterCf.A, modelBeforeCf.A);
        assert.deepEqual(modelAfterCf.b, modelBeforeCf.b);

        // Confirmar que la alineación pasiva NO escribe en access_log (cero cámara de eco)
        const accessCount = db.prepare('SELECT COUNT(*) AS c FROM access_log WHERE chat_uuid = ?').get('chat-align').c;
        assert.equal(accessCount, 0);
    });

    it('P0: LinTS ponderado por confianza (A += c*x*x^T, b += c*p*x) y migración idempotente de reset', () => {
        const model = linTS.createInitialModel();
        const x = [1, 0.8, 0.7, 0.4, 0.1, 0.5, 1];
        linTS.applyTurnUpdate(model, [{ x, reward: 1.0, confidence: 3.0 }]);
        // A[0] = 0.96*2 + 0.04*2 + 3.0*1*1 = 5.0
        assert.ok(Math.abs(model.A[0] - 5.0) < 1e-9, `A[0] esperado 5.0, recibido ${model.A[0]}`);

        // Verificar umbral operativo en cold-start: ruido < 0.32, match fuerte >= 0.32
        const initMean = linTS.getPosteriorMean(linTS.createInitialModel());
        const noiseScore = linTS.scoreCandidate(initMean, [1, 0.44, 0.45, 0, 0, 0.5, 0]);
        const strongScore = linTS.scoreCandidate(initMean, [1, 1.0, 0.75, 0.2, 0, 0.5, 1]);
        const ftsExactScore = linTS.scoreCandidate(initMean, [1, 0.50, 0.0, 0, 0, 0.5, 1]);
        assert.ok(noiseScore < linTS.DEFAULT_INJECT_THRESHOLD, `Ruido (${noiseScore}) debe quedar bajo umbral`);
        assert.ok(strongScore >= linTS.DEFAULT_INJECT_THRESHOLD, `Match fuerte (${strongScore}) debe superar umbral`);
        assert.ok(ftsExactScore >= linTS.DEFAULT_INJECT_THRESHOLD, `Match FTS5 exacto (${ftsExactScore}) debe superar umbral`);

        // Verificar resetCognitiveLearningState limpia estado contaminado manteniendo access_log
        cognitiveStore.updateNoteReputation(db, 'Proyectos/Arturo.md', -5.0, 1_700_000_000);
        assert.ok(cognitiveStore.getNoteReputationScore(db, 'Proyectos/Arturo.md') < 0.4);
        const resetRes = cognitiveStore.resetCognitiveLearningState(db, 1_700_000_100);
        assert.ok(resetRes.reputationsReset >= 1);
        assert.equal(cognitiveStore.getNoteReputationScore(db, 'Proyectos/Arturo.md'), 0.5);
    });

    it('Fan Effect >= 0 incluso con hubs muy conectados y caché LRU Float32Array respeta límite 256', () => {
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

        // Verificar límite de caché LRU Float32Array (máx 256)
        for (let i = 0; i < 270; i++) {
            cognitiveStore.setCachedNoteEmbedding(`lru_note_${i}`, [i, i + 1, 0, 1]);
        }
        assert.ok(cognitiveStore.getEmbeddingCacheSize() <= cognitiveStore.MAX_EMBEDDING_CACHE);
        const cached = cognitiveStore.getCachedNoteEmbedding('lru_note_269');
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

    it('P1: computeAbsoluteRrf usa k=60 (2 vistas Vector+FTS5), elimina código muerto TimeDecay y respeta MEDIA_SIMILARITY_THRESHOLD=0.62', () => {
        const memoryService = require('../src/modules/memory/memoryService');
        const env = require('../src/core/env');

        // RRF k=60 en 2 vistas: rank 1 en 1 vista = 0.50, rank 1 en 2 vistas = 1.00
        const rrfSingle1 = cognitiveStore.computeAbsoluteRrf({ vecRank: 1 });
        const rrfBoth1 = cognitiveStore.computeAbsoluteRrf({ vecRank: 1, ftsRank: 1 });
        const rrfSingle10 = cognitiveStore.computeAbsoluteRrf({ vecRank: 10 });
        assert.ok(Math.abs(rrfSingle1 - 0.5) < 1e-9, `RRF rank 1 en 1 vista esperado 0.5, recibido ${rrfSingle1}`);
        assert.ok(Math.abs(rrfBoth1 - 1.0) < 1e-9, `RRF rank 1 en 2 vistas esperado 1.0, recibido ${rrfBoth1}`);
        // Con k=60, ratio rank10/rank1 = 61/70 ≈ 0.8714 (con k=20 sería 21/30 = 0.70)
        const ratio = rrfSingle10 / rrfSingle1;
        assert.ok(Math.abs(ratio - (61 / 70)) < 1e-6, `Constante k=60 esperada (ratio ${61 / 70}), recibido ${ratio}`);

        // Código muerto eliminado
        assert.equal(memoryService.calcularPuntajeTimeDecay, undefined);
        assert.equal(memoryService.calcularScoreTimeDecay, undefined);

        // Umbral de media actualizado y no pisado a 0.78
        assert.equal(env.MEDIA_SIMILARITY_THRESHOLD, 0.62);
    });

    it('P2: fichas auto_cli con vectorizar: false quedan excluidas de LanceDB y FTS5', () => {
        const memoryService = require('../src/modules/memory/memoryService');
        const toolLifecycle = require('../src/modules/reconciler/toolLifecycleService');

        assert.equal(toolLifecycle.generarFichaFallback, undefined);
        assert.equal(toolLifecycle.ensureAutoCliFrontmatter, undefined);

        const stubMd = `---
id: herramienta.htop
tipo: herramienta
origen: auto_cli
vectorizar: false
resumen: "Monitor interactivo de procesos htop en la Torre."
estado: produccion
tags:
  - infraestructura
  - cli
anclas: []
relacionados: []
---

# htop

## Definicion y Rol en la Torre
\`htop\` es un monitor interactivo de procesos detectado en \`/usr/bin/htop\`.

## Operacion y Atajos en Terminal
\`\`\`bash
htop --tree
\`\`\`
`;

        // Excluida de LanceDB (dividirNotaEnChunks devuelve [])
        const chunks = memoryService.dividirNotaEnChunks({
            ruta: 'OPERACIONES/Herramientas/Consola y Control Manual/htop.md',
            contenido: stubMd,
            category: 'OPERACIONES',
            mtimeMs: Date.now()
        });
        assert.deepEqual(chunks, []);

        // Excluida de FTS5 tanto por upsertFtsNote como por backfillFtsFromVault
        cognitiveStore.upsertFtsNote(db, {
            noteId: 'OPERACIONES/Herramientas/Consola y Control Manual/htop.md',
            title: 'htop',
            projectName: '',
            content: stubMd
        });
        const ftsHit = cognitiveStore.searchFtsNotes(db, 'htop', 5);
        assert.equal(ftsHit.length, 0);

        const bf = cognitiveStore.backfillFtsFromVault(db, [
            { ruta: 'OPERACIONES/Herramientas/Consola y Control Manual/htop.md', contenido: stubMd },
            { ruta: 'VIDA/Metas.md', contenido: '---\nid: vida.metas\ntipo: vida\nestado: activo\n---\n\n# Metas personales\nEnfoque claro.' }
        ]);
        assert.equal(bf.inserted, 1);
        assert.equal(cognitiveStore.searchFtsNotes(db, 'htop', 5).length, 0);
        assert.equal(cognitiveStore.searchFtsNotes(db, 'Metas', 5).length, 1);
    });

    it('Cerebro-Lab Fix: sanitizeFtsQuery filtra stopwords y un FTS5 rank 1 sin mención directa ni vector (afinidad 0%) queda bloqueado por el gate (< 0.32)', () => {
        const q = cognitiveStore.sanitizeFtsQuery('bien ahora con eso en mente usa el plugin de cerebro para ver si realmente ocurren esas cosas');
        assert.ok(!q.includes('"con"'));
        assert.ok(!q.includes('"eso"'));
        assert.ok(!q.includes('"esas"'));
        assert.ok(!q.includes('"cosas"'));
        assert.ok(q.includes('"plugin"'));
        assert.ok(q.includes('"cerebro"'));

        // FTS5 rank 1 casual (cosSim=0, directMention=0) -> meanScore = 0.115 < 0.32 (NO_INYECTAR)
        const meanTheta = linTS.getPosteriorMean(linTS.createInitialModel());
        const ftsCasualFeatures = cognitiveStore.buildFeatureVector({
            rrfAbs: cognitiveStore.computeAbsoluteRrf({ ftsRank: 1, k: 60 }),
            cosSim: 0,
            actR: 0,
            hebbScore: 0,
            repScore: 0.5,
            directMention: 0
        });
        const casualScore = linTS.scoreCandidate(meanTheta, ftsCasualFeatures);
        assert.ok(casualScore < linTS.DEFAULT_INJECT_THRESHOLD, `FTS5 casual 0% (${casualScore}) debe ser bloqueado (< 0.32)`);

        // FTS5 rank 1 con mención real de título/alias (cosSim=0, directMention=1) -> meanScore = 0.335 >= 0.32 (INYECTA)
        const ftsDirectFeatures = cognitiveStore.buildFeatureVector({
            rrfAbs: cognitiveStore.computeAbsoluteRrf({ ftsRank: 1, k: 60 }),
            cosSim: 0,
            actR: 0,
            hebbScore: 0,
            repScore: 0.5,
            directMention: 1
        });
        const directScore = linTS.scoreCandidate(meanTheta, ftsDirectFeatures);
        assert.ok(directScore >= linTS.DEFAULT_INJECT_THRESHOLD, `FTS5 con mención directa (${directScore}) sí debe pasar (>= 0.32)`);
    });
});

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    RETRIEVAL_CONFIG,
    buildQueryForEmbedding,
    tokensFromFtsQuery,
    lexicalTitleCoverage,
    rrfContribution,
    selectContext
} = require('../src/modules/memory/retrievalEngine');

const NOW = Date.parse('2026-12-04T05:00:00Z');
const vecChunk = (file, similarity, extra = {}) => ({
    id: `v-${file}-${similarity}`, source_table: 'vault', fact_text: `texto de ${file}`,
    category: 'OPERACIONES', project_name: file.replace(/\.md$/, ''), chat_uuid: 'VAULT_STATIC', step_id: 0,
    created_at: '2026-11-20T00:00:00Z', importance: 0.7, files_touched: file, similarity, ...extra
});
const epChunk = (id, chat, similarity) => ({
    id, source_table: 'episodic', fact_text: `episodio ${id}`, category: 'OPERACIONES',
    project_name: 'Arturo', chat_uuid: chat, step_id: 1, created_at: '2026-12-04T03:00:00Z', importance: 0.6,
    files_touched: '', similarity
});
const ftsRow = (note_id, title, aliases = '', content = '---\nid: x\n---\ncuerpo de la nota') =>
    ({ note_id, title, aliases, content, project_name: '' });

test('constantes calibradas: k=60 (JUDGE_3 #6) y umbrales por carril', () => {
    assert.equal(RETRIEVAL_CONFIG.RRF_K, 60);
    assert.equal(RETRIEVAL_CONFIG.MIN_COS_VAULT, 0.46);
    assert.equal(RETRIEVAL_CONFIG.MIN_COS_EPISODIC, 0.60);
    assert.throws(() => { 'use strict'; RETRIEVAL_CONFIG.MIN_COS_VAULT = 0.1; }, TypeError, 'config inmutable');
});

test('Qwen3-Embedding: solo la consulta lleva Instruct y se acota la longitud', () => {
    const q = buildQueryForEmbedding('ncdu');
    assert.ok(q.startsWith('Instruct: '));
    assert.ok(q.endsWith('\nQuery:ncdu'));
    const long = buildQueryForEmbedding('x'.repeat(10000));
    assert.ok(long.length <= 2800 + 200, 'la consulta larga no desborda el límite del embedding');
});

test('RRF: 1/(60+rango), suma por retriever y rango nulo aporta 0', () => {
    assert.equal(rrfContribution(1), 1 / 61);
    assert.equal(rrfContribution(null), 0);
    assert.equal(rrfContribution(0), 0);
    assert.equal(rrfContribution(1) + rrfContribution(1), 2 / 61);
});

test('cobertura léxica: "ncdu" cubre su título; "torre eiffel" NO se cuela por el alias "torre"', () => {
    assert.equal(lexicalTitleCoverage(['ncdu'], 'Ncdu', ''), 1);
    const tokens = ['mide', 'torre', 'eiffel'];
    assert.ok(lexicalTitleCoverage(tokens, 'Hardware y Servidores', 'torre servidor') < RETRIEVAL_CONFIG.LEX_TITLE_COVERAGE);
    assert.deepEqual(tokensFromFtsQuery('"Ncdu" OR "Docker"'), ['ncdu', 'docker']);
});

test('compuerta Bóveda: 0.459 se descarta, 0.46 entra (límite calibrado)', () => {
    const out = selectContext({
        vaultVector: [vecChunk('Alta.md', 0.46), vecChunk('Baja.md', 0.459)], maxTotal: 5, nowMs: NOW
    });
    assert.deepEqual(out.memories.map(m => m.note_id), ['Alta.md']);
});

test('compuerta episódica: 0.599 se descarta, 0.60 entra (límite calibrado)', () => {
    const out = selectContext({
        episodicVector: [epChunk('a', 'chat-a', 0.60), epChunk('b', 'chat-b', 0.599)], maxTotal: 5, nowMs: NOW
    });
    assert.deepEqual(out.memories.map(m => m.note_id), ['episodic::a']);
});

test('abstención real: consultas fuera de dominio (cos<=0.378, sin coincidencia exacta) devuelven vacío', () => {
    const out = selectContext({
        vaultVector: [vecChunk('Postman.md', 0.371)],
        episodicVector: [epChunk('e1', 'chat-a', 0.378)],
        ftsRows: [ftsRow('Conceptos/Canvas API.md', 'Canvas API'), ftsRow('Infra/Hardware.md', 'Hardware y Servidores', 'torre')],
        queryTokens: ['receta', 'pasta', 'carbonara', 'huevo'],
        maxTotal: 5, nowMs: NOW
    });
    assert.deepEqual(out.memories, []);
    assert.equal(out.debug.lexical_admitted, 0);
});

test('"ncdu" siempre entra #1: vector 0.797 + FTS5 rango 1 => match both, rrf = 2/61', () => {
    const out = selectContext({
        vaultVector: [vecChunk('Ncdu.md', 0.797), vecChunk('Docker.md', 0.5)],
        ftsRows: [ftsRow('Ncdu.md', 'Ncdu')], queryTokens: ['ncdu'], maxTotal: 3, nowMs: NOW
    });
    assert.equal(out.memories[0].note_id, 'Ncdu.md');
    assert.equal(out.memories[0].match_type, 'both');
    assert.equal(out.memories[0].rrf_score, 2 / 61);
});

test('rama léxica: identificador raro sin coseno entra solo por cobertura del título y sin YAML', () => {
    const out = selectContext({
        vaultVector: [],
        ftsRows: [ftsRow('Herr/sm_120.md', 'sm_120', '', '---\nid: h\n---\nArquitectura Blackwell sm_120')],
        queryTokens: ['sm_120'], maxTotal: 3, nowMs: NOW
    });
    assert.equal(out.memories.length, 1);
    assert.equal(out.memories[0].match_type, 'lexical');
    assert.equal(out.memories[0].similarity, 0, 'JUDGE_3 #5: jamás fabricar coseno desde BM25');
    assert.ok(!out.memories[0].fact_text.includes('id: h'), 'el frontmatter no se inyecta');
});

test('FTS5 sin cobertura de título no decide: no admite notas por tokens sueltos', () => {
    const out = selectContext({
        ftsRows: [ftsRow('Infra/Hardware.md', 'Hardware y Servidores', 'torre')],
        queryTokens: ['mide', 'torre', 'eiffel'], maxTotal: 3, nowMs: NOW
    });
    assert.deepEqual(out.memories, []);
});

test('RRF ordena por consenso: rango vec 2 + FTS 1 supera a rango vec 1 solitario', () => {
    const out = selectContext({
        vaultVector: [vecChunk('A.md', 0.9), vecChunk('B.md', 0.8)],
        ftsRows: [ftsRow('B.md', 'B'), ftsRow('Z.md', 'Z')], queryTokens: ['b'], maxTotal: 5, nowMs: NOW
    });
    assert.deepEqual(out.memories.map(m => m.note_id), ['B.md', 'A.md']);
});

test('segregación JUDGE_4 #6: cupo episódico = floor(maxTotal/2) y Bóveda va primero', () => {
    const vaultVector = ['A', 'B', 'C', 'D'].map((n, i) => vecChunk(`${n}.md`, 0.9 - i * 0.01));
    const episodicVector = [1, 2, 3].map(i => epChunk(`e${i}`, `chat-${i}`, 0.9 - i * 0.01));
    const m3 = selectContext({ vaultVector, episodicVector, maxTotal: 3, nowMs: NOW }).memories;
    assert.deepEqual(m3.map(m => m.lane), ['vault', 'vault', 'episodic']);
    const m5 = selectContext({ vaultVector, episodicVector, maxTotal: 5, nowMs: NOW }).memories;
    assert.deepEqual(m5.map(m => m.lane), ['vault', 'vault', 'vault', 'episodic', 'episodic']);
});

test('deduplicación: un chunk-mejor por nota y un episodio por chat', () => {
    const out = selectContext({
        vaultVector: [vecChunk('A.md', 0.8, { id: 'a1' }), vecChunk('A.md', 0.7, { id: 'a2' }), vecChunk('B.md', 0.6)],
        episodicVector: [epChunk('e1', 'chat-x', 0.8), epChunk('e2', 'chat-x', 0.7), epChunk('e3', 'chat-y', 0.65)],
        maxTotal: 5, nowMs: NOW
    });
    const vault = out.memories.filter(m => m.lane === 'vault');
    assert.deepEqual(vault.map(m => [m.note_id, m.vecRank]), [['A.md', 1], ['B.md', 2]]);
    assert.equal(vault[0].id, 'a1');
    assert.deepEqual(out.memories.filter(m => m.lane === 'episodic').map(m => m.id), ['e1', 'e3']);
});

test('modo coding: VIDA/ se excluye de ambos canales (vector y léxico)', () => {
    const out = selectContext({
        vaultVector: [vecChunk('VIDA/Moto.md', 0.9), vecChunk('Docker.md', 0.7)],
        ftsRows: [ftsRow('VIDA/Rutina.md', 'Rutina')], queryTokens: ['rutina'], maxTotal: 5, excludeVida: true, nowMs: NOW
    });
    assert.deepEqual(out.memories.map(m => m.note_id), ['Docker.md']);
});

test('determinismo: mismas entradas => mismas salidas, sin estado oculto que pueda degradarse', () => {
    const args = {
        vaultVector: [vecChunk('A.md', 0.7), vecChunk('B.md', 0.6)],
        episodicVector: [epChunk('e1', 'c1', 0.7)],
        ftsRows: [ftsRow('B.md', 'B')], queryTokens: ['b'], maxTotal: 3, nowMs: NOW
    };
    const first = JSON.stringify(selectContext(args));
    for (let i = 0; i < 50; i++) assert.equal(JSON.stringify(selectContext(args)), first);
});

test('entradas inválidas: maxTotal < 1 devuelve vacío sin lanzar', () => {
    assert.deepEqual(selectContext({ vaultVector: [vecChunk('A.md', 0.9)], maxTotal: 0, nowMs: NOW }).memories, []);
    assert.deepEqual(selectContext({}).memories, []);
});

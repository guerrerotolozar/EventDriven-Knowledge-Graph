'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { execFileSync } = require('child_process');

const judgesTool = require('../scripts/judgesTool');

const JUDGES_DIR = path.resolve(__dirname, '..', '.judges');
const TOOL_PATH = path.resolve(__dirname, '..', 'scripts', 'judgesTool.js');

describe('scripts/judgesTool.js (Descubrimiento Progresivo .judges/)', () => {
    it('carga los 4 jueces existentes y parsea las 56 reglas (14 cada uno) con exenciones', () => {
        const catalog = judgesTool.loadCatalog(JUDGES_DIR);
        assert.equal(catalog.length, 4);

        const byId = Object.fromEntries(catalog.map(j => [j.id, j]));
        assert.equal(byId.judge_1_evals.rules.length, 14);
        assert.equal(byId.judge_2_bandits.rules.length, 14);
        assert.equal(byId.judge_3_ir.rules.length, 14);
        assert.equal(byId.judge_4_harness.rules.length, 14);

        // Validar exenciones explícitas críticas
        const j1r3 = byId.judge_1_evals.rules.find(r => r.number === 3);
        const j3r1 = byId.judge_3_ir.rules.find(r => r.number === 1);
        const j4r7 = byId.judge_4_harness.rules.find(r => r.number === 7);
        const j2r14 = byId.judge_2_bandits.rules.find(r => r.number === 14);

        assert.equal(j1r3.hasExemption, true);
        assert.equal(j3r1.hasExemption, true);
        assert.equal(j4r7.hasExemption, true);
        assert.ok(j2r14.reject.includes('no fue seleccionada'));
        // Validar que el parser tolera "Por me" en JUDGE_1 #7 y JUDGE_4 #2
        assert.ok(byId.judge_1_evals.rules.find(r => r.number === 7).why.length > 10);
        assert.ok(byId.judge_4_harness.rules.find(r => r.number === 2).why.length > 10);
    });

    it('checkScope aprueba pre-flight en módulos cognitivos y lo omite en cambios cosméticos', () => {
        const catalog = judgesTool.loadCatalog(JUDGES_DIR);

        const cog = judgesTool.checkScope({
            files: ['src/modules/memory/cognitiveStore.js'],
            topic: 'bug contrafactual reward -0.25'
        }, catalog);
        assert.equal(cog.requires_preflight, true);
        assert.ok(cog.suggested_judges.includes('judge_2_bandits'));
        assert.ok(cog.suggested_judges.includes('judge_1_evals'));

        const trivial = judgesTool.checkScope({
            files: ['README.md', 'styles/main.css'],
            topic: 'corregir typo en titulo'
        }, catalog);
        assert.equal(trivial.requires_preflight, false);
        assert.equal(trivial.next_command, null);
    });

    it('search descubre solo jueces y reglas relevantes sin volcar documentos completos', () => {
        const catalog = judgesTool.loadCatalog(JUDGES_DIR);

        const res = judgesTool.searchCatalog({
            files: ['src/modules/memory/memoryService.js'],
            topic: 'RRF k=20 fts_score * 0.65 grafo hebbiano'
        }, catalog);

        assert.ok(res.matches.length >= 1);
        const irMatch = res.matches.find(m => m.judge_id === 'judge_3_ir');
        assert.ok(irMatch, 'Debe incluir judge_3_ir');
        const irRuleNums = irMatch.rules.map(r => r.number);
        assert.ok(irRuleNums.includes(5), 'Debe incluir Regla #5 (RRF)');
        assert.ok(irRuleNums.includes(6), 'Debe incluir Regla #6 (k=60)');
        assert.ok(irMatch.describe_command.includes('describe --judge judge_3_ir --rules'));
    });

    it('describe devuelve únicamente las reglas pedidas y soporta alias y rangos', () => {
        const catalog = judgesTool.loadCatalog(JUDGES_DIR);

        const res = judgesTool.describeJudge({
            judgeQuery: 'bandits',
            rulesArg: '4-5,14'
        }, catalog);

        assert.equal(res.judge_id, 'judge_2_bandits');
        assert.deepEqual(res.rules.map(r => r.number), [4, 5, 14]);
        assert.deepEqual(res.missing_rules, []);
    });

    it('CLI funciona en texto y JSON puro sin dependencias externas', () => {
        const listOut = execFileSync(process.execPath, [TOOL_PATH, 'list', '--json'], { encoding: 'utf8' });
        const listData = JSON.parse(listOut);
        assert.equal(listData.length, 4);

        const descOut = execFileSync(
            process.execPath,
            [TOOL_PATH, 'describe', '--judge', '2', '--rules', '14', '--compact', '--json'],
            { encoding: 'utf8' }
        );
        const descData = JSON.parse(descOut);
        assert.equal(descData.rules.length, 1);
        assert.equal(descData.rules[0].number, 14);
        assert.equal(descData.rules[0].why, undefined);
    });
});

/**
 * src/services/brainDaemonService.js
 *
 * Orquestador Central del "Cerebro Vivo":
 * Ejecuta en cadena los Motores Autónomos + Indexación Vectorial en LanceDB:
 *   1. Motor 1 (Truth Reconciler): Escanea repositorios, .env y Ollama -> actualiza fichas .md y anclas
 *   2. Motor 2 (Chat Knowledge Distiller): Revisa sesiones recientes de Antigravity -> destila nuevas
 *      herramientas, repositorios y conceptos técnicos hacia la Bóveda con Ollama local en la Torre
 *   3. Motor 3 (LanceDB Vector Indexer): Sincroniza incrementalmente todas las notas modificadas
 */

const { ejecutarReconciliacionProfunda } = require('./truthReconcilerService');
const { sincronizarVaultIncremental } = require('./vaultIndexerService');
const { destilarConocimientoDeSesiones } = require('./sessionKnowledgeExtractorService');

let isRunningCycle = false;
let lastCycleCompletedAt = 0;
const MIN_CYCLE_COOLDOWN_MS = 120000; // 2 minutos de cooldown entre ciclos automáticos

async function ejecutarCicloCerebro({
    maxVaultFiles = 60,
    maxHorasChats = 48,
    candidatosRemotos = null,
    chatEspecifico = null,
    force = false
} = {}) {
    if (isRunningCycle) {
        return { status: 'busy', message: 'Ya hay un ciclo del Cerebro en ejecución.' };
    }

    const hasRemoteCandidates = Array.isArray(candidatosRemotos) && candidatosRemotos.length > 0;
    if (!force && !hasRemoteCandidates && (Date.now() - lastCycleCompletedAt) < MIN_CYCLE_COOLDOWN_MS) {
        return { status: 'cooldown', message: 'Ciclo omitido por ventana de enfriamiento.' };
    }

    isRunningCycle = true;
    const t0 = Date.now();

    try {
        const reconciliacion = await ejecutarReconciliacionProfunda();
        const destilacion = await destilarConocimientoDeSesiones({
            maxHorasAtras: maxHorasChats,
            candidatosRemotos,
            chatEspecifico
        });
        const vaultSync = await sincronizarVaultIncremental({ maxFilesPerRun: maxVaultFiles });

        const nReconciliadas = reconciliacion?.fichasMaestrasReescritas?.length || 0;
        const nDestiladas = destilacion?.creados?.length || 0;
        const nIndexadas = vaultSync?.processed_notes || 0;
        const nBorradas = vaultSync?.deleted_notes || 0;

        if ((nReconciliadas + nDestiladas + nIndexadas + nBorradas) > 0 || force === true) {
            console.log(`[CEREBRO:CICLO] reconciliadas=${nReconciliadas} | destiladas=${nDestiladas} | indexadas=${nIndexadas} (${vaultSync?.chunks_indexed || 0} chunks) | ${Date.now() - t0}ms`);
        }

        lastCycleCompletedAt = Date.now();
        return {
            status: 'completed',
            elapsed_ms: Date.now() - t0,
            truth_reconciliation: reconciliacion,
            chat_distillation: destilacion,
            vault_vectors: vaultSync
        };
    } finally {
        isRunningCycle = false;
    }
}

module.exports = {
    ejecutarCicloCerebro
};

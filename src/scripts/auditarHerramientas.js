#!/usr/bin/env node
/**
 * src/scripts/auditarHerramientas.js
 *
 * Ejecuta la auditoría del ciclo de vida de herramientas:
 * ACTIVE, ORPHAN (auto-reconstrucción ontológica), GHOST y SILENT.
 */

const { auditarCicloVidaHerramientas } = require('../services/toolLifecycleService');

async function main() {
    console.log('🔍 [TOOL_LIFECYCLE] Iniciando auditoría del ciclo de vida de herramientas del servidor...');
    const res = await auditarCicloVidaHerramientas({ reconstruirHuerfanos: true });
    console.log('\n📊 [RESULTADO CICLO DE VIDA]:');
    console.log(`- Herramientas Activas en Bóveda y Host: ${res.activas.length}`);
    console.log(`- Huérfanas Reconstruidas (ORPHAN): ${res.huerfanosReconstruidos.length}`);
    if (res.huerfanosReconstruidos.length > 0) {
        for (const h of res.huerfanosReconstruidos) {
            console.log(`   ✨ Reconstruida: ${h.nombre} -> ${h.categoria}`);
        }
    }
    console.log(`- Desinstaladas Archivadas (GHOST): ${res.fantasmasMarcados.length}`);
    console.log(`- Herramientas Silenciadas (SILENT): ${res.ignoradas.length}`);
}

main().catch(err => {
    console.error('❌ Error en auditoría de herramientas:', err);
    process.exit(1);
});

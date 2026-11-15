#!/usr/bin/env node
/**
 * src/scripts/distillChats.js
 *
 * CLI para ejecutar la destilación autónoma de conocimiento desde sesiones de Antigravity hacia la Bóveda.
 *
 * Uso:
 *   node src/scripts/distillChats.js [--dry-run] [--hours 48] [--model qwen3.5:9b-q8_0] [--chat <uuid>]
 */

const { destilarConocimientoDeSesiones } = require('../services/sessionKnowledgeExtractorService');

async function main() {
    const args = process.argv.slice(2);
    const dryRun = args.includes('--dry-run');

    let maxHoras = 72;
    const hoursIdx = args.indexOf('--hours');
    if (hoursIdx !== -1 && args[hoursIdx + 1]) {
        maxHoras = parseInt(args[hoursIdx + 1], 10) || 72;
    }

    let modelo = process.env.OLLAMA_DOC_MODEL || 'qwen3.5:9b-q8_0';
    const modelIdx = args.indexOf('--model');
    if (modelIdx !== -1 && args[modelIdx + 1]) {
        modelo = args[modelIdx + 1];
    }

    let chatEspecifico = null;
    const chatIdx = args.indexOf('--chat');
    if (chatIdx !== -1 && args[chatIdx + 1]) {
        chatEspecifico = args[chatIdx + 1];
    }

    console.log('===============================================================');
    console.log('🧠 [DISTILL_CHATS] Iniciando Destilación Cognitiva de Sesiones');
    console.log(`   Modo: ${dryRun ? 'DRY-RUN (Simulación sin escrituras)' : 'PRODUCCIÓN (Escritura activa en Bóveda)'}`);
    console.log(`   Horas atrás: ${maxHoras}h | Modelo local: ${modelo}`);
    if (chatEspecifico) console.log(`   Chat objetivo: ${chatEspecifico}`);
    console.log('===============================================================\n');

    const resultado = await destilarConocimientoDeSesiones({
        maxHorasAtras: maxHoras,
        dryRun,
        modelo,
        chatEspecifico
    });

    console.log('\n===============================================================');
    console.log('🏁 [DISTILL_CHATS] Resultado final:');
    console.log(`   Chats analizados: ${resultado.chatsRevisados}`);
    console.log(`   Notas creadas: ${resultado.creados.length}`);
    console.log(`   Entidades ya existentes / omitidas: ${resultado.omitidos.length}`);
    if (resultado.creados.length > 0) {
        console.log('   Detalle de notas creadas:');
        resultado.creados.forEach(c => console.log(`     - ${c.nombre} (${c.ruta}) <- ${c.url}`));
    }
    console.log('===============================================================');
}

main().catch(err => {
    console.error('❌ [DISTILL_CHATS] Error fatal:', err);
    process.exit(1);
});

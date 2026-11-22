#!/usr/bin/env node
/**
 * scripts/remodel/02_analyze_gemini.js
 *
 * Bloque 2 del Pipeline de Remodelación Cognitiva:
 * - Interfaz desacoplada `--provider browser | api` (default `browser`).
 * - Modo `browser`:
 *   1. Verifica `health()` contra `Z:\GeminiBrowser`.
 *   2. Sube `tmp/vault_bundle.xml` en el Turno 0 ("Aguja en el pajar" con 3 verificaciones automáticas;
 *      si falla, guarda `tmp/turn0_debug.json` y `tmp/last_error_debug.json`, imprime resumen diagnóstico
 *      con los primeros 500 chars de `raw_text` y aborta sin gastar pasadas).
 *   3. Ejecuta en el mismo `session_id` / `chat_url` con pausa humana configurable (15-25s por defecto):
 *      - Pasada 1 dividida en 4 lotes de ~45 notas (`tmp/pass_1_batch_1.json`..`4.json` + `tmp/pass_1.json`),
 *        con reintento automático focalizado en los `note_id` faltantes si `truncated: true` o `json_valid: false`.
 *      - Pasadas 2, 3 y 4 guardando checkpoints `tmp/pass_2.json`, `tmp/pass_3.json`, `tmp/pass_4.json`
 *        (reutiliza checkpoints válidos existentes si no se pasa `--force`).
 *   4. En `finally`: invoca `closeSession(sessionId)` e imprime `chat_url` para limpieza opcional en Gemini Web.
 * - Modo `api`:
 *   Adapter limpio que exige `GEMINI_API_KEY` y `@google/genai` instalado.
 */

const fs = require('fs');
const path = require('path');
const { GeminiBrowserClient } = require('./lib/geminiBrowserClient');
const schemas = require('./lib/schemas');
const { getDefaultOutDir } = require('./01_prepare');

function readJsonCheckpointIfValid(filePath, validatorFn) {
    if (!filePath || !fs.existsSync(filePath)) return null;
    try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (!validatorFn) return parsed;
        const check = validatorFn(parsed);
        return check && check.valid ? parsed : null;
    } catch {
        return null;
    }
}

/**
 * Intenta rescatar objetos `{ note_id, note_role, aliases }` de un JSON truncado en texto crudo.
 */
function salvagePartialPass1Notes(rawText) {
    if (!rawText || typeof rawText !== 'string') return [];
    const salvaged = [];
    const objRegex = /\{\s*"note_id"\s*:\s*"([^"]+)"\s*,\s*"note_role"\s*:\s*"([^"]+)"\s*,\s*"aliases"\s*:\s*\[([^\]]*)\]\s*\}/g;
    for (const m of rawText.matchAll(objRegex)) {
        try {
            const obj = JSON.parse(m[0]);
            salvaged.push(obj);
        } catch {
            // Ignorar fragmento malformado
        }
    }
    return salvaged;
}

/**
 * Guarda artefacto de diagnóstico completo en `tmp/turn0_debug.json` y/o `tmp/last_error_debug.json`
 * e imprime en consola el resumen de telemetría y los primeros 500 chars de `raw_text`/`text`.
 */
function saveAndLogTurnDebug(outDir, passName, res = {}, validationErrors = [], { silent = false } = {}) {
    const rawSource = String(res?.raw_text || res?.text || '');
    const preview500 = rawSource.slice(0, 500).replace(/\r?\n/g, '\\n');

    const debugPayload = {
        pass: passName,
        timestamp: new Date().toISOString(),
        status: res?.status ?? null,
        ok: Boolean(res?.ok),
        code: res?.code ?? null,
        detail: res?.detail ?? null,
        chat_url: res?.chat_url ?? null,
        session_id: res?.session_id ?? null,
        extraction_method: res?.extraction_method ?? null,
        model_detected: res?.model_detected ?? null,
        elapsed_ms: Number(res?.elapsed_ms ?? 0),
        truncated: Boolean(res?.truncated),
        json_valid: Boolean(res?.json_valid),
        warnings: Array.isArray(res?.warnings) ? res.warnings : [],
        raw_len: rawSource.length,
        raw_text: String(res?.raw_text ?? ''),
        text: String(res?.text ?? ''),
        validation_errors: validationErrors
    };

    try {
        if (!fs.existsSync(outDir)) {
            fs.mkdirSync(outDir, { recursive: true });
        }
        const lastErrPath = path.join(outDir, 'last_error_debug.json');
        fs.writeFileSync(lastErrPath, JSON.stringify(debugPayload, null, 2), 'utf8');

        if (passName === 'turn_0') {
            const turn0Path = path.join(outDir, 'turn0_debug.json');
            fs.writeFileSync(turn0Path, JSON.stringify(debugPayload, null, 2), 'utf8');
        }
    } catch {
        // Ignorar errores secundarios de escritura de debug
    }

    const summaryLine = `status=${debugPayload.status} code=${debugPayload.code || 'null'} detail=${JSON.stringify(debugPayload.detail || '')} extraction_method=${debugPayload.extraction_method} elapsed_ms=${debugPayload.elapsed_ms} json_valid=${debugPayload.json_valid} truncated=${debugPayload.truncated} raw_len=${debugPayload.raw_len} warnings=${JSON.stringify(debugPayload.warnings)}`;

    if (!silent) {
        console.error(`[02_ANALYZE DEBUG][${passName}] ${summaryLine}`);
        console.error(`[02_ANALYZE DEBUG][${passName}] raw_preview(500): ${preview500 || '<VACÍO>'}`);
    }

    return {
        debugPayload,
        summaryLine,
        preview500
    };
}

/**
 * Si GeminiBrowser devolvió HTTP 422 por error de subida/puente (ej. FILE_UPLOAD_TIMEOUT, FILE_REJECTED, UPLOAD_FAILED
 * o extraction_method === null con raw_len === 0), guarda el debug y lanza el error real del servidor.
 */
function assertNotUploadOrBridge422(outDir, passName, res, { silent = false } = {}) {
    if (!res || Number(res.status) !== 422) return;
    const rawLen = String(res.raw_text || res.text || '').length;
    const code = String(res.code || '').toUpperCase();
    const isUploadCode = Boolean(code && code !== 'INVALID_JSON');
    const isEmptyExtraction422 = !res.extraction_method && rawLen === 0;

    if (isUploadCode || isEmptyExtraction422) {
        const { summaryLine } = saveAndLogTurnDebug(
            outDir,
            passName,
            res,
            [`HTTP 422 del servidor: code=${res.code || 'null'} detail=${res.detail || 'null'}`],
            { silent }
        );
        throw new Error(
            `[UPLOAD/CHAT ERROR 422] code=${res.code || 'UNKNOWN'} detail=${res.detail || 'Error 422 sin extracción de respuesta'} | ${summaryLine}`
        );
    }
}

/**
 * Adapter para `--provider api` (exige `GEMINI_API_KEY` y `@google/genai`).
 */
async function runApiProviderAdapter(options = {}) {
    const apiKey = options.apiKey || process.env.GEMINI_API_KEY || '';
    if (!apiKey.trim()) {
        throw new Error(
            '[PROVIDER API] Falta la variable de entorno GEMINI_API_KEY. ' +
            'Configura GEMINI_API_KEY o usa el proveedor por defecto (--provider browser).'
        );
    }

    let genaiSdk = null;
    try {
        // eslint-disable-next-line global-require, import/no-unresolved
        genaiSdk = require('@google/genai');
    } catch {
        throw new Error(
            '[PROVIDER API] El paquete "@google/genai" no está instalado. ' +
            'Por política de cero dependencias en producción, usa "--provider browser" o instala "@google/genai" en un entorno aislado.'
        );
    }

    return { provider: 'api', sdkLoaded: Boolean(genaiSdk) };
}

/**
 * Resuelve la lista de archivos a adjuntar en Turno 0:
 * usa `manifest.bundle_parts` si existen en `outDir`, con fallback a `[tmp/vault_bundle.xml]`.
 */
function resolveBundleAttachments(outDir, manifest = {}) {
    const rawParts = Array.isArray(manifest.bundle_parts) ? manifest.bundle_parts : [];
    const partPaths = rawParts
        .map(p => (path.isAbsolute(p) ? p : path.join(outDir, p)))
        .filter(fullPath => fs.existsSync(fullPath));

    if (partPaths.length > 0 && partPaths.length === rawParts.length) {
        return {
            attachmentPaths: partPaths,
            attachmentNames: partPaths.map(p => path.basename(p))
        };
    }

    const fallbackPath = path.join(outDir, 'vault_bundle.xml');
    if (fs.existsSync(fallbackPath)) {
        return {
            attachmentPaths: [fallbackPath],
            attachmentNames: ['vault_bundle.xml']
        };
    }

    return {
        attachmentPaths: [],
        attachmentNames: []
    };
}

/**
 * Ejecuta el flujo completo de análisis multi-turno en Gemini.
 */
async function runAnalyzeGemini({
    provider = 'browser',
    outDir = getDefaultOutDir(),
    force = false,
    model = null,
    baseUrl = undefined,
    minDelayMs = undefined,
    maxDelayMs = undefined,
    client: injectedClient = null,
    numBatches = 4,
    silent = false
} = {}) {
    const normProvider = String(provider || 'browser').trim().toLowerCase();
    if (normProvider === 'api') {
        return runApiProviderAdapter({ outDir, force, model });
    }
    if (normProvider !== 'browser') {
        throw new Error(`Proveedor desconocido "${provider}". Usa --provider browser | api`);
    }

    const manifestPath = path.join(outDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
        throw new Error(
            `No se encontró ${manifestPath}. Ejecuta primero 01_prepare.js.`
        );
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const { attachmentPaths, attachmentNames } = resolveBundleAttachments(outDir, manifest);
    if (attachmentPaths.length === 0) {
        throw new Error(
            `No se encontraron archivos de bundle (vault_bundle_part*.xml ni vault_bundle.xml) en ${outDir}. Ejecuta primero 01_prepare.js.`
        );
    }

    const bundleNoteIds = Array.isArray(manifest.bundle_note_ids) ? manifest.bundle_note_ids : [];
    const validNoteIds = Array.isArray(manifest.valid_note_ids) ? manifest.valid_note_ids : bundleNoteIds;
    const needles = Array.isArray(manifest.needles) ? manifest.needles : [];

    const client = injectedClient || new GeminiBrowserClient({
        baseUrl,
        minDelayMs,
        maxDelayMs
    });

    // 1. Verificar salud de GeminiBrowser
    const healthInfo = await client.health();
    if (healthInfo.status !== 'ok' || healthInfo.cdp_alive === false) {
        throw new Error(
            `GeminiBrowser no está saludable: ${JSON.stringify(healthInfo)}`
        );
    }

    let sessionId = null;
    let chatUrl = null;
    const checkpointsReused = [];
    const retriesPerformed = [];

    try {
        // 2. Turno 0: Subir todas las partes del bundle (o vault_bundle.xml) y validar Aguja en el Pajar + cobertura
        const turn0Prompt = schemas.buildTurn0NeedlePrompt(needles, bundleNoteIds.length, attachmentNames);
        const turn0Res = await client.chat({
            prompt: turn0Prompt,
            files: attachmentPaths,
            model,
            responseFormat: 'json',
            keepSession: true,
            renameXmlToTxt: true
        });

        sessionId = turn0Res.session_id || sessionId;
        chatUrl = turn0Res.chat_url || chatUrl;

        assertNotUploadOrBridge422(outDir, 'turn_0', turn0Res, { silent });

        const turn0RawText = turn0Res.raw_text || turn0Res.text || '';
        const needleValidation = schemas.validateTurn0NeedleResponse(
            turn0Res.json,
            needles,
            turn0RawText,
            { expectedTotalNotes: bundleNoteIds.length }
        );
        if (!needleValidation.valid) {
            const { summaryLine, preview500 } = saveAndLogTurnDebug(
                outDir,
                'turn_0',
                turn0Res,
                needleValidation.errors,
                { silent }
            );
            throw new Error(
                `[TURNO 0 FALLIDO - AGUJA EN EL PAJAR] Gemini no citó correctamente las ${needles.length} muestras del bundle ` +
                `(aciertos=${needleValidation.matchedCount}/${needles.length}, total_notes_seen=${needleValidation.totalNotesSeen ?? 'n/a'}/${bundleNoteIds.length}). ` +
                `Errores: ${needleValidation.errors.join('; ')} | ` +
                `${summaryLine} | preview="${preview500.slice(0, 200)}" (ver ${path.join(outDir, 'turn0_debug.json')})`
            );
        }

        if (!silent) {
            console.log(
                `[02_ANALYZE] Turno 0 OK (${needleValidation.matchedCount}/${needles.length} agujas verificadas, ` +
                `total_notes_seen=${needleValidation.totalNotesSeen ?? bundleNoteIds.length}/${bundleNoteIds.length}, ` +
                `archivos=${attachmentNames.join(', ')}). session_id=${sessionId}`
            );
        }

        // 3. Pasada 1: 4 lotes de ~45 notas + consolidado tmp/pass_1.json
        const batches = schemas.splitIntoBatches(bundleNoteIds, numBatches);
        const consolidatedNotesMap = new Map();

        for (let bIdx = 0; bIdx < batches.length; bIdx++) {
            const batchNum = bIdx + 1;
            const batchIds = batches[bIdx];
            const batchFilePath = path.join(outDir, `pass_1_batch_${batchNum}.json`);

            let batchData = !force
                ? readJsonCheckpointIfValid(batchFilePath, (p) => schemas.validatePass1Batch(p, batchIds))
                : null;

            if (batchData) {
                checkpointsReused.push(`pass_1_batch_${batchNum}.json`);
                const check = schemas.validatePass1Batch(batchData, batchIds);
                for (const item of check.items) {
                    consolidatedNotesMap.set(item.note_id, item);
                }
                continue;
            }

            await client.waitHumanDelay();
            const batchPrompt = schemas.buildPass1BatchPrompt(batchIds, batchNum, batches.length);
            const batchRes = await client.chat({
                prompt: batchPrompt,
                sessionId,
                chatUrl,
                responseFormat: 'json',
                keepSession: true
            });
            sessionId = batchRes.session_id || sessionId;
            chatUrl = batchRes.chat_url || chatUrl;

            const batchRaw = batchRes.raw_text || batchRes.text || '';
            let initialPayload = batchRes.json || schemas.extractJsonFromRawText(batchRaw);
            if (!initialPayload && batchRaw) {
                const salvaged = salvagePartialPass1Notes(batchRaw);
                if (salvaged.length > 0) {
                    initialPayload = { notes: salvaged };
                }
            }

            const firstCheck = schemas.validatePass1Batch(initialPayload, batchIds, batchRaw);
            const mergedBatchMap = new Map(firstCheck.byNoteId);
            let lastBatchRes = batchRes;

            // Reintento automático de note_id faltantes si hubo truncamiento, JSON inválido o notas omitidas
            if (batchRes.truncated || !batchRes.json_valid || firstCheck.missingNoteIds.length > 0) {
                const missingIds = firstCheck.missingNoteIds.length > 0 ? firstCheck.missingNoteIds : batchIds;
                retriesPerformed.push({
                    pass: `pass_1_batch_${batchNum}`,
                    missingCount: missingIds.length,
                    missingIds
                });

                await client.waitHumanDelay();
                const retryPrompt = schemas.buildPass1RetryPrompt(missingIds);
                const retryRes = await client.chat({
                    prompt: retryPrompt,
                    sessionId,
                    chatUrl,
                    responseFormat: 'json',
                    keepSession: true
                });
                lastBatchRes = retryRes;
                sessionId = retryRes.session_id || sessionId;
                chatUrl = retryRes.chat_url || chatUrl;

                const retryRaw = retryRes.raw_text || retryRes.text || '';
                let retryPayload = retryRes.json || schemas.extractJsonFromRawText(retryRaw);
                if (!retryPayload && retryRaw) {
                    const salvagedRetry = salvagePartialPass1Notes(retryRaw);
                    if (salvagedRetry.length > 0) {
                        retryPayload = { notes: salvagedRetry };
                    }
                }

                const retryCheck = schemas.validatePass1Batch(retryPayload, missingIds, retryRaw);
                for (const [nId, item] of retryCheck.byNoteId.entries()) {
                    mergedBatchMap.set(nId, item);
                }
            }

            const finalBatchNotes = Array.from(mergedBatchMap.values());
            if (finalBatchNotes.length === 0) {
                saveAndLogTurnDebug(outDir, `pass_1_batch_${batchNum}`, lastBatchRes, firstCheck.errors, { silent });
                throw new Error(`[PASADA 1 LOTE ${batchNum}] Falló la extracción JSON incluso tras reintento.`);
            }

            batchData = {
                batch_index: batchNum,
                total_batches: batches.length,
                notes: finalBatchNotes
            };
            fs.writeFileSync(batchFilePath, JSON.stringify(batchData, null, 2), 'utf8');

            for (const item of finalBatchNotes) {
                consolidatedNotesMap.set(item.note_id, item);
            }
        }

        const pass1Data = {
            generated_at: new Date().toISOString(),
            total_notes: consolidatedNotesMap.size,
            notes: Array.from(consolidatedNotesMap.values())
        };
        const pass1Path = path.join(outDir, 'pass_1.json');
        fs.writeFileSync(pass1Path, JSON.stringify(pass1Data, null, 2), 'utf8');

        // Identificar notas general_philosophy e índice maestro para bloquear en Pasada 2
        const blockedNoteIds = pass1Data.notes
            .filter(n => n.note_role === 'general_philosophy')
            .map(n => n.note_id);
        if (!blockedNoteIds.includes('000 - Índice Maestro.md')) {
            blockedNoteIds.push('000 - Índice Maestro.md');
        }

        // 4. Pasada 2: Aristas técnicas faltantes (tmp/pass_2.json)
        const pass2Path = path.join(outDir, 'pass_2.json');
        let pass2Data = !force
            ? readJsonCheckpointIfValid(pass2Path, (p) => schemas.validatePass2Response(p, {
                validNoteIds,
                blockedNoteIds,
                minConfidence: 0.80
            }))
            : null;

        if (pass2Data) {
            checkpointsReused.push('pass_2.json');
        } else {
            await client.waitHumanDelay();
            const pass2Prompt = schemas.buildPass2Prompt(validNoteIds, blockedNoteIds);
            let pass2Res = await client.chat({
                prompt: pass2Prompt,
                sessionId,
                chatUrl,
                responseFormat: 'json',
                keepSession: true
            });
            sessionId = pass2Res.session_id || sessionId;
            chatUrl = pass2Res.chat_url || chatUrl;

            let p2Check = schemas.validatePass2Response(pass2Res.json, {
                validNoteIds,
                blockedNoteIds,
                minConfidence: 0.80,
                rawTextFallback: pass2Res.raw_text || pass2Res.text || ''
            });

            if (pass2Res.truncated || !pass2Res.json_valid || !p2Check.valid) {
                retriesPerformed.push({ pass: 'pass_2' });
                await client.waitHumanDelay();
                pass2Res = await client.chat({
                    prompt: `${pass2Prompt}\n\nIMPORTANTE: Tu respuesta anterior se truncó o no fue JSON válido. Devuelve SOLO el JSON completo con la clave "edges".`,
                    sessionId,
                    chatUrl,
                    responseFormat: 'json',
                    keepSession: true
                });
                sessionId = pass2Res.session_id || sessionId;
                chatUrl = pass2Res.chat_url || chatUrl;
                p2Check = schemas.validatePass2Response(pass2Res.json, {
                    validNoteIds,
                    blockedNoteIds,
                    minConfidence: 0.80,
                    rawTextFallback: pass2Res.raw_text || pass2Res.text || ''
                });
            }

            if (!p2Check.valid) {
                saveAndLogTurnDebug(outDir, 'pass_2', pass2Res, p2Check.errors, { silent });
                throw new Error(`[PASADA 2] Respuesta JSON inválida: ${p2Check.errors.join('; ')}`);
            }

            pass2Data = {
                generated_at: new Date().toISOString(),
                edges: p2Check.edges
            };
            fs.writeFileSync(pass2Path, JSON.stringify(pass2Data, null, 2), 'utf8');
        }

        // 5. Pasada 3: Merges, Contradicciones y Stale/Empty (tmp/pass_3.json)
        const pass3Path = path.join(outDir, 'pass_3.json');
        let pass3Data = !force
            ? readJsonCheckpointIfValid(pass3Path, (p) => schemas.validatePass3Response(p))
            : null;

        if (pass3Data) {
            checkpointsReused.push('pass_3.json');
        } else {
            await client.waitHumanDelay();
            const pass3Prompt = schemas.buildPass3Prompt();
            let pass3Res = await client.chat({
                prompt: pass3Prompt,
                sessionId,
                chatUrl,
                responseFormat: 'json',
                keepSession: true
            });
            sessionId = pass3Res.session_id || sessionId;
            chatUrl = pass3Res.chat_url || chatUrl;

            let p3Check = schemas.validatePass3Response(pass3Res.json, {
                rawTextFallback: pass3Res.raw_text || pass3Res.text || ''
            });
            if (pass3Res.truncated || !pass3Res.json_valid || !p3Check.valid) {
                retriesPerformed.push({ pass: 'pass_3' });
                await client.waitHumanDelay();
                pass3Res = await client.chat({
                    prompt: `${pass3Prompt}\n\nIMPORTANTE: Devuelve ÚNICAMENTE un objeto JSON válido con "merges", "contradictions" y "stale_or_empty".`,
                    sessionId,
                    chatUrl,
                    responseFormat: 'json',
                    keepSession: true
                });
                sessionId = pass3Res.session_id || sessionId;
                chatUrl = pass3Res.chat_url || chatUrl;
                p3Check = schemas.validatePass3Response(pass3Res.json, {
                    rawTextFallback: pass3Res.raw_text || pass3Res.text || ''
                });
            }

            if (!p3Check.valid) {
                saveAndLogTurnDebug(outDir, 'pass_3', pass3Res, p3Check.errors, { silent });
                throw new Error(`[PASADA 3] Respuesta JSON inválida: ${p3Check.errors.join('; ')}`);
            }

            pass3Data = {
                generated_at: new Date().toISOString(),
                ...p3Check.data
            };
            fs.writeFileSync(pass3Path, JSON.stringify(pass3Data, null, 2), 'utf8');
        }

        // 6. Pasada 4: Taxonomía, Monolitos y Huérfanas (tmp/pass_4.json)
        const pass4Path = path.join(outDir, 'pass_4.json');
        let pass4Data = !force
            ? readJsonCheckpointIfValid(pass4Path, (p) => schemas.validatePass4Response(p))
            : null;

        if (pass4Data) {
            checkpointsReused.push('pass_4.json');
        } else {
            await client.waitHumanDelay();
            const pass4Prompt = schemas.buildPass4Prompt();
            let pass4Res = await client.chat({
                prompt: pass4Prompt,
                sessionId,
                chatUrl,
                responseFormat: 'json',
                keepSession: true
            });
            sessionId = pass4Res.session_id || sessionId;
            chatUrl = pass4Res.chat_url || chatUrl;

            let p4Check = schemas.validatePass4Response(pass4Res.json, {
                rawTextFallback: pass4Res.raw_text || pass4Res.text || ''
            });
            if (pass4Res.truncated || !pass4Res.json_valid || !p4Check.valid) {
                retriesPerformed.push({ pass: 'pass_4' });
                await client.waitHumanDelay();
                pass4Res = await client.chat({
                    prompt: `${pass4Prompt}\n\nIMPORTANTE: Devuelve ÚNICAMENTE un objeto JSON válido con "taxonomy_issues", "monoliths" y "orphans".`,
                    sessionId,
                    chatUrl,
                    responseFormat: 'json',
                    keepSession: true
                });
                sessionId = pass4Res.session_id || sessionId;
                chatUrl = pass4Res.chat_url || chatUrl;
                p4Check = schemas.validatePass4Response(pass4Res.json, {
                    rawTextFallback: pass4Res.raw_text || pass4Res.text || ''
                });
            }

            if (!p4Check.valid) {
                saveAndLogTurnDebug(outDir, 'pass_4', pass4Res, p4Check.errors, { silent });
                throw new Error(`[PASADA 4] Respuesta JSON inválida: ${p4Check.errors.join('; ')}`);
            }

            pass4Data = {
                generated_at: new Date().toISOString(),
                ...p4Check.data
            };
            fs.writeFileSync(pass4Path, JSON.stringify(pass4Data, null, 2), 'utf8');
        }

        return {
            ok: true,
            provider: 'browser',
            sessionId,
            chatUrl,
            checkpointsReused,
            retriesPerformed,
            pass1Path,
            pass2Path,
            pass3Path,
            pass4Path
        };
    } finally {
        if (sessionId) {
            try {
                await client.closeSession(sessionId);
            } catch (closeErr) {
                if (!silent) {
                    console.warn(`[02_ANALYZE] Advertencia al cerrar sesión ${sessionId}: ${closeErr.message}`);
                }
            }
        }
        if (chatUrl && !silent) {
            console.log(`[02_ANALYZE] Hilo de conversación Gemini Web (puedes borrarlo manualmente si lo deseas): ${chatUrl}`);
        }
    }
}

function parseCliArgs(argv = process.argv.slice(2)) {
    const opts = {
        provider: 'browser',
        outDir: getDefaultOutDir(),
        force: false,
        model: null,
        baseUrl: undefined
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--provider' && argv[i + 1]) {
            opts.provider = argv[++i];
        } else if (arg.startsWith('--provider=')) {
            opts.provider = arg.split('=')[1];
        } else if (arg === '--force') {
            opts.force = true;
        } else if (arg === '--model' && argv[i + 1]) {
            opts.model = argv[++i];
        } else if (arg === '--out-dir' && argv[i + 1]) {
            opts.outDir = path.resolve(argv[++i]);
        } else if (arg === '--base-url' && argv[i + 1]) {
            opts.baseUrl = argv[++i];
        }
    }

    return opts;
}

if (require.main === module) {
    runAnalyzeGemini(parseCliArgs()).catch(err => {
        console.error(`[02_ANALYZE ERROR] ${err.message}`);
        process.exit(1);
    });
}

module.exports = {
    runAnalyzeGemini,
    runApiProviderAdapter,
    resolveBundleAttachments,
    readJsonCheckpointIfValid,
    salvagePartialPass1Notes,
    saveAndLogTurnDebug,
    assertNotUploadOrBridge422,
    parseCliArgs
};

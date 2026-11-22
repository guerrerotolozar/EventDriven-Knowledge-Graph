/**
 * scripts/remodel/lib/geminiBrowserClient.js
 *
 * Cliente HTTP Node 24 nativo (`fetch` + `FormData` + `Blob`, 0 dependencias npm)
 * para `Z:\GeminiBrowser` (`http://gemini-browser:8000`).
 *
 * Contrato 1:1 con `Z:\GeminiBrowser\app.py`:
 * - GET /health -> { status, cdp_alive, profile, active_sessions, busy, authenticated_hint }
 * - POST /chat (multipart/form-data):
 *     prompt, session_id, chat_url, files, rename_xml_to_txt ("true"),
 *     model, response_format ("text"|"markdown"|"json"), timeout_sec ("240"), keep_session ("true")
 *   Respuesta JSON:
 *     { ok, session_id, chat_url, turn_index, model_detected, text, raw_text,
 *       json, json_valid, truncated, extraction_method, elapsed_ms, warnings }
 * - DELETE /sessions/{session_id}
 */

const fs = require('fs');
const path = require('path');
const { extractJsonFromRawText } = require('./schemas');

const DEFAULT_BASE_URL = (process.env.GEMINI_BROWSER_URL || 'http://gemini-browser:8000').trim().replace(/\/+$/, '');
const DEFAULT_HTTP_TIMEOUT_MS = 330_000;
const DEFAULT_MIN_DELAY_MS = 15_000;
const DEFAULT_MAX_DELAY_MS = 25_000;

function sleep(ms) {
    const duration = Number(ms) || 0;
    if (duration <= 0) return Promise.resolve(0);
    return new Promise(resolve => setTimeout(() => resolve(duration), duration));
}

function computeHumanDelayMs(minDelayMs = DEFAULT_MIN_DELAY_MS, maxDelayMs = DEFAULT_MAX_DELAY_MS) {
    const min = Math.max(0, Number(minDelayMs) || 0);
    const max = Math.max(min, Number(maxDelayMs) || 0);
    if (max <= 0) return 0;
    if (min === max) return min;
    return Math.floor(min + Math.random() * (max - min + 1));
}

class GeminiBrowserClient {
    constructor(options = {}) {
        this.baseUrl = String(options.baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
        this.httpTimeoutMs = Number(options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);
        this.minDelayMs = Number(
            options.minDelayMs ?? process.env.GEMINI_BROWSER_MIN_DELAY_MS ?? DEFAULT_MIN_DELAY_MS
        );
        this.maxDelayMs = Number(
            options.maxDelayMs ?? process.env.GEMINI_BROWSER_MAX_DELAY_MS ?? DEFAULT_MAX_DELAY_MS
        );
        this.apiKey = options.apiKey || process.env.GEMINI_BROWSER_API_KEY || '';
    }

    _buildHeaders(extra = {}) {
        const headers = { ...extra };
        if (this.apiKey) {
            headers['X-API-Key'] = this.apiKey;
        }
        return headers;
    }

    /**
     * Pausa humana configurable entre turnos (15s–25s por defecto, 0ms en tests).
     */
    async waitHumanDelay() {
        const delayMs = computeHumanDelayMs(this.minDelayMs, this.maxDelayMs);
        await sleep(delayMs);
        return delayMs;
    }

    /**
     * GET /health
     */
    async health() {
        const res = await fetch(`${this.baseUrl}/health`, {
            method: 'GET',
            headers: this._buildHeaders(),
            signal: AbortSignal.timeout(this.httpTimeoutMs)
        });

        let data = null;
        const raw = await res.text();
        try {
            data = raw ? JSON.parse(raw) : {};
        } catch {
            data = { status: 'error', raw };
        }

        if (!res.ok) {
            const err = new Error(`GeminiBrowser /health falló con HTTP ${res.status}: ${raw}`);
            err.status = res.status;
            err.payload = data;
            throw err;
        }

        return {
            status: data.status ?? 'ok',
            cdp_alive: Boolean(data.cdp_alive ?? true),
            profile: data.profile ?? null,
            active_sessions: Number(data.active_sessions ?? 0),
            busy: Boolean(data.busy ?? false),
            authenticated_hint: data.authenticated_hint ?? true
        };
    }

    /**
     * POST /chat (multipart/form-data)
     */
    async chat({
        prompt,
        files = [],
        sessionId = null,
        chatUrl = null,
        model = null,
        responseFormat = 'json',
        timeoutSec = 240,
        keepSession = true,
        renameXmlToTxt = true
    } = {}) {
        if (!prompt || typeof prompt !== 'string') {
            throw new Error('GeminiBrowserClient.chat requiere un "prompt" de texto no vacío');
        }

        const formData = new FormData();
        formData.append('prompt', prompt);

        if (sessionId) {
            formData.append('session_id', String(sessionId));
        }
        if (chatUrl) {
            formData.append('chat_url', String(chatUrl));
        }

        formData.append('rename_xml_to_txt', renameXmlToTxt ? 'true' : 'false');

        if (model) {
            formData.append('model', String(model));
        }

        formData.append('response_format', String(responseFormat || 'text'));
        formData.append('timeout_sec', String(timeoutSec ?? 240));
        formData.append('keep_session', keepSession ? 'true' : 'false');

        const fileList = Array.isArray(files) ? files : (files ? [files] : []);
        for (const fileEntry of fileList) {
            if (!fileEntry) continue;
            if (typeof fileEntry === 'string') {
                const fullPath = path.resolve(fileEntry);
                const buf = fs.readFileSync(fullPath);
                const filename = path.basename(fullPath);
                const blob = new Blob([buf], { type: 'text/plain' });
                formData.append('files', blob, filename);
            } else if (typeof fileEntry === 'object') {
                const filename = fileEntry.filename || (fileEntry.path ? path.basename(fileEntry.path) : 'attachment.txt');
                const content = fileEntry.content !== undefined
                    ? fileEntry.content
                    : fs.readFileSync(path.resolve(fileEntry.path));
                const blob = new Blob([content], { type: fileEntry.contentType || 'text/plain' });
                formData.append('files', blob, filename);
            }
        }

        const res = await fetch(`${this.baseUrl}/chat`, {
            method: 'POST',
            headers: this._buildHeaders(),
            body: formData,
            signal: AbortSignal.timeout(this.httpTimeoutMs)
        });

        const rawBody = await res.text();
        let data = null;
        try {
            data = rawBody ? JSON.parse(rawBody) : null;
        } catch {
            data = null;
        }

        const payload = (data && typeof data.detail === 'object' && data.detail !== null && !('ok' in data))
            ? data.detail
            : data;

        // Si es 422 por JSON inválido/truncado pero incluye contexto de sesión o raw_text para diagnóstico/reintento
        if (res.status === 422 && payload && typeof payload === 'object' && ('json_valid' in payload || 'truncated' in payload || 'raw_text' in payload)) {
            return this._normalizeChatResponse(payload, false, res.status);
        }

        if (!res.ok) {
            const detailMsg = (payload && (payload.detail || payload.error || payload.message)) || rawBody || `HTTP ${res.status}`;
            const err = new Error(`GeminiBrowser POST /chat falló (${res.status}): ${typeof detailMsg === 'string' ? detailMsg : JSON.stringify(detailMsg)}`);
            err.status = res.status;
            err.payload = payload || { raw: rawBody };
            throw err;
        }

        return this._normalizeChatResponse(payload || {}, true, res.status);
    }

    _normalizeChatResponse(payload, defaultOk = true, httpStatus = 200) {
        let parsedJson = payload.json ?? null;
        let jsonValid = Boolean(payload.json_valid);
        const text = String(payload.text ?? payload.raw_text ?? '');
        const rawText = String(payload.raw_text ?? payload.text ?? '');

        if (parsedJson === null) {
            const candidateText = rawText.trim() || text.trim();
            if (candidateText) {
                const extracted = extractJsonFromRawText(candidateText);
                if (extracted !== null) {
                    parsedJson = extracted;
                    jsonValid = true;
                }
            }
        }

        return {
            status: Number(payload.status ?? httpStatus),
            ok: Boolean(payload.ok ?? defaultOk),
            code: payload.code ?? null,
            detail: payload.detail ?? null,
            session_id: payload.session_id ?? null,
            chat_url: payload.chat_url ?? null,
            turn_index: Number(payload.turn_index ?? 0),
            model_detected: payload.model_detected ?? null,
            text,
            raw_text: rawText,
            json: parsedJson,
            json_valid: jsonValid,
            truncated: Boolean(payload.truncated ?? false),
            extraction_method: payload.extraction_method ?? null,
            elapsed_ms: Number(payload.elapsed_ms ?? 0),
            warnings: Array.isArray(payload.warnings) ? payload.warnings : []
        };
    }

    /**
     * DELETE /sessions/{session_id}
     */
    async closeSession(sessionId) {
        if (!sessionId) return { ok: false, skipped: true };

        const res = await fetch(`${this.baseUrl}/sessions/${encodeURIComponent(String(sessionId))}`, {
            method: 'DELETE',
            headers: this._buildHeaders(),
            signal: AbortSignal.timeout(this.httpTimeoutMs)
        });

        const raw = await res.text();
        let data = {};
        try {
            data = raw ? JSON.parse(raw) : { ok: res.ok };
        } catch {
            data = { ok: res.ok, raw };
        }

        if (!res.ok && res.status !== 404) {
            const err = new Error(`GeminiBrowser DELETE /sessions/${sessionId} falló con HTTP ${res.status}`);
            err.status = res.status;
            err.payload = data;
            throw err;
        }

        return data;
    }
}

function createGeminiBrowserClient(options = {}) {
    return new GeminiBrowserClient(options);
}

module.exports = {
    DEFAULT_BASE_URL,
    DEFAULT_HTTP_TIMEOUT_MS,
    DEFAULT_MIN_DELAY_MS,
    DEFAULT_MAX_DELAY_MS,
    GeminiBrowserClient,
    createGeminiBrowserClient,
    computeHumanDelayMs,
    sleep
};

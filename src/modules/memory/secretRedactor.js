/**
 * src/modules/memory/secretRedactor.js
 *
 * Sanitizador determinista de secretos (0 dependencias externas, O(n) anti-ReDoS).
 * Se ejecuta antes de persistir memoria episódica o bitácoras Markdown.
 */

const PRIVATE_OPEN_TAG = '<private>';
const PRIVATE_CLOSE_TAG = '</private>';

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{1,40}PRIVATE KEY-----/g;
const PEM_END_RE = /-----END [A-Z0-9 ]{1,40}PRIVATE KEY-----/g;

const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,4096}\.[A-Za-z0-9_-]{10,4096}\.[A-Za-z0-9_-]{10,4096}/g;
const API_KEY_RE = /\b(?:sk-[A-Za-z0-9_-]{20,256}|AIza[0-9A-Za-z_-]{30,128}|ghp_[A-Za-z0-9]{25,128}|xox[baprs]-[A-Za-z0-9-]{20,256}|crm_[A-Za-z0-9_-]{20,256})/g;
const URL_CRED_RE = /\b(https?|postgres(?:ql)?|mongodb(?:\+srv)?|redis|amqp):\/\/([^:\s/@]{1,64}:[^@\s/]{4,128})@/gi;
const KV_SECRET_RE = /\b(API_KEY|ARTURO_API_KEY[A-Z0-9_]*|CEREBRO_API_KEY|PASSWORD|SECRET|TOKEN|PRIVATE_KEY|x-arturo-key)(\s*[:=]\s*)["']?([^\s"']{8,128})["']?/gi;

/**
 * Redacta bloques <private>...</private> en O(n) sin backtracking regex.
 */
function redactPrivateBlocks(input, recordHit) {
    const lower = input.toLowerCase();
    let cursor = 0;
    let out = '';

    while (cursor < input.length) {
        const start = lower.indexOf(PRIVATE_OPEN_TAG, cursor);
        if (start === -1) break;
        const end = lower.indexOf(PRIVATE_CLOSE_TAG, start + PRIVATE_OPEN_TAG.length);
        if (end === -1) break;

        out += input.slice(cursor, start) + '[REDACTED:PRIVATE]';
        recordHit('PRIVATE');
        cursor = end + PRIVATE_CLOSE_TAG.length;
    }

    if (cursor === 0) return input;
    return out + input.slice(cursor);
}

/**
 * Redacta bloques PEM de claves privadas en O(n) sin backtracking regex.
 */
function redactPemBlocks(input, recordHit) {
    PEM_BEGIN_RE.lastIndex = 0;
    let cursor = 0;
    let out = '';

    while (cursor < input.length) {
        PEM_BEGIN_RE.lastIndex = cursor;
        const beginMatch = PEM_BEGIN_RE.exec(input);
        if (!beginMatch) break;

        PEM_END_RE.lastIndex = beginMatch.index + beginMatch[0].length;
        const endMatch = PEM_END_RE.exec(input);
        if (!endMatch) break;

        out += input.slice(cursor, beginMatch.index) + '[REDACTED:PEM_KEY]';
        recordHit('PEM_KEY');
        cursor = endMatch.index + endMatch[0].length;
    }

    if (cursor === 0) return input;
    return out + input.slice(cursor);
}

/**
 * Sanitiza credenciales, tokens y bloques privados de un texto antes de persistirlo o vectorizarlo.
 * @param {string} text
 * @returns {{ text: string, redactedCount: number, types: string[] }}
 */
function redactSecrets(text) {
    if (text === null || text === undefined) {
        return { text: '', redactedCount: 0, types: [] };
    }

    let current = String(text);
    if (!current) {
        return { text: '', redactedCount: 0, types: [] };
    }

    let redactedCount = 0;
    const typeSet = new Set();
    const recordHit = (type) => {
        redactedCount++;
        typeSet.add(type);
    };

    current = redactPrivateBlocks(current, recordHit);
    current = redactPemBlocks(current, recordHit);

    current = current.replace(JWT_RE, () => {
        recordHit('JWT');
        return '[REDACTED:JWT]';
    });

    current = current.replace(API_KEY_RE, () => {
        recordHit('API_KEY');
        return '[REDACTED:API_KEY]';
    });

    current = current.replace(URL_CRED_RE, (fullMatch, scheme, userPass) => {
        if (userPass === '[REDACTED:URL_CRED]') {
            return fullMatch;
        }
        recordHit('URL_CRED');
        return `${scheme}://[REDACTED:URL_CRED]@`;
    });

    current = current.replace(KV_SECRET_RE, (fullMatch, keyName, sep, value) => {
        if (String(value || '').startsWith('[REDACTED:')) {
            return fullMatch;
        }
        recordHit('SECRET');
        return `${keyName}${sep}[REDACTED:SECRET]`;
    });

    return {
        text: current,
        redactedCount,
        types: Array.from(typeSet)
    };
}

module.exports = {
    redactSecrets
};

/**
 * IFM hosted chat (K2 Horizon).
 *
 * K2 Think V2 was retired on 3 October 2026: api.k2think.ai no longer resolves,
 * and MBZUAI-IFM/K2-Think-v2 is not served. The replacement is
 * POST https://api.ifm.ai/v1/chat/completions with model IFM/K2-Horizon-375B-A23B.
 * https://docs.ifm.ai/docs/deprecation.md
 */

export const DEFAULT_IFM_BASE_URL = 'https://api.ifm.ai/v1';
export const DEFAULT_IFM_MODEL = 'IFM/K2-Horizon-375B-A23B';

/** Leave headroom under vercel.json maxDuration (60s) so we can return JSON. */
export const UPSTREAM_TIMEOUT_MS = 55_000;

const ALLOWED_ROLES = new Set(['system', 'user', 'assistant']);

export function parseApiKey(raw) {
    let key = (raw || '').trim();
    if (key.toLowerCase().startsWith('bearer ')) key = key.slice(7).trim();
    if (key.startsWith('{') && key.endsWith('}')) key = key.slice(1, -1).trim();
    if (
        (key.startsWith('"') && key.endsWith('"')) ||
        (key.startsWith("'") && key.endsWith("'"))
    ) {
        key = key.slice(1, -1).trim();
    }
    return key;
}

function safeLogToken(value) {
    return typeof value === 'string' && /^[a-z0-9_]{1,64}$/i.test(value) ? value : '';
}

/**
 * @param {Record<string, string | undefined>} env
 */
export function resolveIfmConfig(env = {}) {
    const apiKey = parseApiKey(env.IFM_API_KEY) || parseApiKey(env.K2_API_KEY);
    const model = (env.IFM_MODEL || '').trim() || DEFAULT_IFM_MODEL;

    const rawBase = (env.IFM_BASE_URL || '').trim() || DEFAULT_IFM_BASE_URL;
    let baseUrl = DEFAULT_IFM_BASE_URL;
    let baseUrlError = '';

    try {
        const url = new URL(rawBase);
        if (url.protocol !== 'https:') {
            baseUrlError = 'IFM_BASE_URL must use https.';
        } else if (url.username || url.password || url.search || url.hash) {
            baseUrlError = 'IFM_BASE_URL must be an https origin and path, with no credentials or query.';
        } else {
            baseUrl = `${url.origin}${url.pathname}`.replace(/\/+$/, '');
        }
    } catch {
        baseUrlError = 'IFM_BASE_URL is not a valid URL.';
    }

    const trimmed = baseUrl.replace(/\/+$/, '');
    const chatCompletionsUrl = trimmed.endsWith('/chat/completions')
        ? trimmed
        : `${trimmed}/chat/completions`;

    return { apiKey, model, baseUrl, chatCompletionsUrl, baseUrlError };
}

/**
 * Abort the upstream call when it runs too long.
 * The timer does not keep the process alive on its own, and cancel() clears it
 * once the response is finished so a warm isolate is not held open.
 */
export function createUpstreamTimeout(ms = UPSTREAM_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => {
        controller.abort(
            new DOMException('The operation was aborted due to timeout', 'TimeoutError')
        );
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    return {
        signal: controller.signal,
        cancel() {
            clearTimeout(timer);
        },
    };
}

/**
 * Keep only text roles the IFM chat API accepts, including Horizon's
 * reasoning_content on assistant turns (must be replayed verbatim, even as "").
 */
export function sanitizeChatMessages(messages) {
    if (!Array.isArray(messages) || messages.length === 0) {
        return { ok: false, error: 'Request must include a non-empty messages array.' };
    }

    const out = [];
    for (const message of messages) {
        if (!message || typeof message !== 'object') continue;
        const role = message.role;
        if (!ALLOWED_ROLES.has(role)) continue;

        const content = typeof message.content === 'string' ? message.content : '';
        const hasReasoning =
            role === 'assistant' && typeof message.reasoning_content === 'string';
        if (!content.trim() && !hasReasoning) continue;

        const next = { role, content };
        if (hasReasoning) next.reasoning_content = message.reasoning_content;
        out.push(next);
    }

    if (out.length === 0) {
        return { ok: false, error: 'Request must include a non-empty messages array.' };
    }
    return { ok: true, messages: out };
}

function readUpstreamError(bodyText) {
    let type = '';
    let code = '';
    let message = '';
    if (!bodyText || typeof bodyText !== 'string') {
        return { type, code, message };
    }
    try {
        const parsed = JSON.parse(bodyText);
        const err = parsed?.error;
        if (typeof err === 'string') {
            message = err;
        } else if (err && typeof err === 'object') {
            type = typeof err.type === 'string' ? err.type : '';
            code = typeof err.code === 'string' ? err.code : '';
            message = typeof err.message === 'string' ? err.message : '';
        } else if (typeof parsed?.message === 'string') {
            message = parsed.message;
        }
    } catch {
        /* non-JSON body — do not surface it; it can be HTML or unexpected text */
    }
    return { type, code, message };
}

/**
 * Student-facing error. Never copies the upstream body: IFM's 401 message
 * includes a fragment of the API key.
 */
export function publicUpstreamError(status, bodyText) {
    const { type, code, message } = readUpstreamError(bodyText);
    const http = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502;

    const authFailed =
        http === 401 ||
        code === 'invalid_api_key' ||
        type === 'authentication_error' ||
        /api key/i.test(message);

    let error;
    if (authFailed) {
        error =
            'The AI service rejected the API key. In Vercel, set IFM_API_KEY to a key from https://platform.ifm.ai/api-keys (a retired K2 Think key will not work), then redeploy.';
    } else if (http === 403 || type === 'permission_error') {
        error =
            'The API key is not allowed to call K2 Horizon (IFM/K2-Horizon-375B-A23B). Check the key entitlements in the IFM Platform.';
    } else if (
        http === 404 ||
        http === 410 ||
        type === 'not_found_error' ||
        type === 'deprecated_model_error'
    ) {
        error =
            'That AI model is no longer available. Masar calls IFM/K2-Horizon-375B-A23B at https://api.ifm.ai/v1.';
    } else if (http === 429 || type === 'rate_limit_error') {
        error = 'The AI service is rate-limited right now. Wait a moment and try again.';
    } else if (http === 408 || http === 504 || type === 'timeout_error') {
        error =
            'The AI service timed out before it finished. Please try again — a shorter follow-up is usually faster.';
    } else if (http === 413 || type === 'request_too_large') {
        error = 'That request is too large for the AI service. Try a shorter question.';
    } else if (
        http === 502 ||
        http === 503 ||
        http === 529 ||
        type === 'upstream_error' ||
        type === 'service_unavailable' ||
        type === 'overloaded_error' ||
        type === 'api_error'
    ) {
        error = 'The AI service is temporarily unavailable. Please try again in a moment.';
    } else if (
        http === 400 ||
        http === 422 ||
        type === 'invalid_request_error' ||
        type === 'validation_error'
    ) {
        error = 'The AI service rejected the request. Please try again.';
    } else {
        error = 'The AI service failed to respond. Please try again.';
    }

    return {
        status: authFailed ? 401 : http,
        body: { error, code: safeLogToken(code) || safeLogToken(type) || 'upstream_error' },
        log: {
            status: http,
            type: safeLogToken(type),
            code: safeLogToken(code),
        },
    };
}

export function publicFetchFailure(error) {
    const name = error?.name || '';
    if (name === 'TimeoutError' || name === 'AbortError') {
        return {
            status: 504,
            body: {
                error: 'The AI service took too long to respond. Please try again.',
                code: 'timeout',
            },
        };
    }
    return {
        status: 502,
        body: {
            error: 'Could not reach the AI service at api.ifm.ai. Please try again in a moment.',
            code: 'upstream_unreachable',
        },
    };
}

export const MISSING_API_KEY_BODY = {
    error: 'Masar has no AI API key configured. In Vercel, set IFM_API_KEY to a key from https://platform.ifm.ai/api-keys (K2_API_KEY is still accepted as a fallback), then redeploy.',
    code: 'missing_api_key',
};

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import handler from '../api/chat.js';
import {
    DEFAULT_IFM_MODEL,
    MISSING_API_KEY_BODY,
    publicFetchFailure,
    publicUpstreamError,
    resolveIfmConfig,
    sanitizeChatMessages,
} from './ifmChat.js';

const FAKE_KEY = 'IFM-unit-test-key-do-not-use';
const ENV_KEYS = ['IFM_API_KEY', 'K2_API_KEY', 'IFM_BASE_URL', 'IFM_MODEL'];

function saveEnv() {
    return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot) {
    for (const key of ENV_KEYS) {
        if (snapshot[key] === undefined) delete process.env[key];
        else process.env[key] = snapshot[key];
    }
}

function post(body) {
    return handler(
        new Request('https://masar.test/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: typeof body === 'string' ? body : JSON.stringify(body),
        })
    );
}

describe('IFM chat proxy', { concurrency: false }, () => {
    const envSnapshot = saveEnv();
    const originalFetch = globalThis.fetch;
    let logs;

    afterEach(() => {
        restoreEnv(envSnapshot);
        globalThis.fetch = originalFetch;
        console.error = logs?.originalError ?? console.error;
    });

    function spyLogs() {
        logs = { lines: [], originalError: console.error };
        console.error = (...args) => {
            logs.lines.push(args.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' '));
        };
    }

    it('targets K2 Horizon on api.ifm.ai', () => {
        const config = resolveIfmConfig({});
        assert.equal(config.chatCompletionsUrl, 'https://api.ifm.ai/v1/chat/completions');
        assert.equal(config.model, DEFAULT_IFM_MODEL);
        assert.equal(config.model, 'IFM/K2-Horizon-375B-A23B');
    });

    it('prefers IFM_API_KEY and strips Bearer/quotes', () => {
        const config = resolveIfmConfig({
            IFM_API_KEY: `Bearer "${FAKE_KEY}"`,
            K2_API_KEY: 'legacy-key',
            IFM_MODEL: 'IFM/K2-Horizon-375B-A23B',
        });
        assert.equal(config.apiKey, FAKE_KEY);
        assert.equal(config.model, 'IFM/K2-Horizon-375B-A23B');
    });

    it('falls back to K2_API_KEY', () => {
        const config = resolveIfmConfig({ K2_API_KEY: 'legacy-key' });
        assert.equal(config.apiKey, 'legacy-key');
    });

    it('rejects a non-https base URL without echoing it', () => {
        const config = resolveIfmConfig({ IFM_BASE_URL: 'http://evil.example/v1?token=secret' });
        assert.match(config.baseUrlError, /https/);
        assert.equal(config.baseUrlError.includes('evil.example'), false);
        assert.equal(config.baseUrlError.includes('secret'), false);
    });

    it('keeps assistant reasoning_content and drops unknown fields', () => {
        const result = sanitizeChatMessages([
            { role: 'system', content: 'rules' },
            { role: 'user', content: '  ' },
            {
                role: 'assistant',
                content: 'answer',
                reasoning_content: '',
                apiKey: FAKE_KEY,
            },
            { role: 'tool', content: 'nope' },
        ]);
        assert.equal(result.ok, true);
        assert.deepEqual(result.messages, [
            { role: 'system', content: 'rules' },
            { role: 'assistant', content: 'answer', reasoning_content: '' },
        ]);
    });

    it('does not copy upstream key fragments into public errors', () => {
        const mapped = publicUpstreamError(
            401,
            JSON.stringify({
                error: {
                    message: `Incorrect API key provided: ${FAKE_KEY}.`,
                    type: 'invalid_request_error',
                    code: 'invalid_api_key',
                },
            })
        );
        const encoded = JSON.stringify(mapped.body);
        assert.equal(mapped.status, 401);
        assert.equal(encoded.includes(FAKE_KEY), false);
        assert.equal(encoded.includes('Incorrect API key'), false);
        assert.match(mapped.body.error, /IFM_API_KEY/);
        assert.equal(mapped.body.code, 'invalid_api_key');
    });

    it('maps a dead upstream to a clear message instead of the thrown text', () => {
        const mapped = publicFetchFailure(new Error(`internal error ${FAKE_KEY}`));
        assert.equal(mapped.status, 502);
        assert.equal(JSON.stringify(mapped.body).includes(FAKE_KEY), false);
        assert.equal(mapped.body.error.includes('internal error'), false);
        assert.match(mapped.body.error, /api\.ifm\.ai/);
    });

    it('returns a configuration error when no key is set', async () => {
        delete process.env.IFM_API_KEY;
        delete process.env.K2_API_KEY;
        let called = false;
        globalThis.fetch = async () => {
            called = true;
            throw new Error('should not fetch');
        };
        const response = await post({ messages: [{ role: 'user', content: 'hello' }] });
        const body = await response.json();
        assert.equal(response.status, 500);
        assert.equal(body.error, MISSING_API_KEY_BODY.error);
        assert.equal(called, false);
        assert.equal(JSON.stringify(body).includes(FAKE_KEY), false);
    });

    it('surfaces auth failure without logging the key', async () => {
        process.env.IFM_API_KEY = FAKE_KEY;
        delete process.env.K2_API_KEY;
        spyLogs();
        globalThis.fetch = async (url, init) => {
            assert.equal(url, 'https://api.ifm.ai/v1/chat/completions');
            assert.equal(init.headers.Authorization, `Bearer ${FAKE_KEY}`);
            const sent = JSON.parse(init.body);
            assert.equal(sent.model, 'IFM/K2-Horizon-375B-A23B');
            assert.equal(sent.stream, true);
            assert.equal(sent.temperature, 1);
            assert.equal(sent.top_p, 0.95);
            assert.equal(JSON.stringify(sent).includes('apiKey'), false);
            return new Response(
                JSON.stringify({
                    error: {
                        message: `Incorrect API key provided: ${FAKE_KEY}.`,
                        type: 'invalid_request_error',
                        code: 'invalid_api_key',
                    },
                }),
                { status: 401, headers: { 'Content-Type': 'application/json' } }
            );
        };

        const response = await post({
            messages: [
                { role: 'user', content: 'Which UAE programs fit me?', apiKey: FAKE_KEY },
                { role: 'assistant', content: 'Here is a fit.', reasoning_content: 'checked the list' },
            ],
        });
        const body = await response.json();
        assert.equal(response.status, 401);
        assert.match(body.error, /platform\.ifm\.ai\/api-keys/);
        const packed = JSON.stringify(body) + logs.lines.join('\n');
        assert.equal(packed.includes(FAKE_KEY), false);
        assert.match(logs.lines.join('\n'), /401/);
        assert.match(logs.lines.join('\n'), /invalid_api_key/);
    });

    it('turns a DNS-style failure into a reachable error', async () => {
        process.env.K2_API_KEY = FAKE_KEY;
        delete process.env.IFM_API_KEY;
        spyLogs();
        globalThis.fetch = async () => {
            throw new Error('internal error');
        };
        const response = await post({ messages: [{ role: 'user', content: 'hello' }] });
        const body = await response.json();
        assert.equal(response.status, 502);
        assert.match(body.error, /Could not reach the AI service/);
        assert.notEqual(body.error, 'internal error');
        assert.equal((JSON.stringify(body) + logs.lines.join('\n')).includes(FAKE_KEY), false);
    });

    it('returns a timeout message when the upstream abort fires', async () => {
        process.env.IFM_API_KEY = FAKE_KEY;
        spyLogs();
        globalThis.fetch = async () => {
            throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        };
        const response = await post({ messages: [{ role: 'user', content: 'hello' }] });
        const body = await response.json();
        assert.equal(response.status, 504);
        assert.match(body.error, /too long/);
        assert.equal((JSON.stringify(body) + logs.lines.join('\n')).includes(FAKE_KEY), false);
    });

    it('streams model text and does not leak the key', async () => {
        process.env.IFM_API_KEY = FAKE_KEY;
        let seen;
        globalThis.fetch = async (url, init) => {
            seen = { url, body: JSON.parse(init.body), authorization: init.headers.Authorization };
            const sse = [
                `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'think' } }] })}`,
                `data: ${JSON.stringify({ choices: [{ delta: { content: 'Khalifa University is a fit.' } }] })}`,
                'data: [DONE]',
                '',
            ].join('\n');
            return new Response(sse, {
                status: 200,
                headers: { 'Content-Type': 'text/event-stream' },
            });
        };

        const response = await post({
            name: 'Sara',
            messages: [
                { role: 'system', content: 'Be concise.' },
                { role: 'user', content: 'Explain my matches.' },
            ],
        });
        const text = await response.text();
        assert.equal(response.status, 200);
        assert.match(text, /Khalifa University is a fit/);
        assert.equal(text.includes(FAKE_KEY), false);
        assert.equal(seen.url, 'https://api.ifm.ai/v1/chat/completions');
        assert.equal(seen.authorization, `Bearer ${FAKE_KEY}`);
        assert.equal(seen.body.messages.at(-1).content, 'Explain my matches.');
        assert.match(seen.body.messages[0].content, /Sara/);
        assert.equal(seen.body.messages.some((message) => 'apiKey' in message), false);
    });

    it('rejects an empty message list', async () => {
        process.env.IFM_API_KEY = FAKE_KEY;
        const response = await post({ messages: [] });
        const body = await response.json();
        assert.equal(response.status, 400);
        assert.match(body.error, /messages/);
    });
});

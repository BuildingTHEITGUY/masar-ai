import { sanitizeK2Final } from './sanitizeK2Output';

function readErrorMessage(payload, status) {
  let raw = payload?.error ?? payload?.detail ?? payload?.message ?? '';
  if (raw && typeof raw === 'object') raw = raw.message || raw.code || '';
  if (typeof raw !== 'string') raw = '';
  raw = raw.replace(/\b(?:IFM-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]+)\b/g, '[redacted]').trim();
  if (!raw || /^internal error$/i.test(raw)) {
    if (status === 504) {
      return 'The AI service took too long to respond. Please try again.';
    }
    if (status === 401 || status === 403) {
      return 'The AI service rejected the API key. An administrator needs to set IFM_API_KEY in Vercel and redeploy.';
    }
    return `The AI service failed (${status}). Please try again.`;
  }
  return raw;
}

/**
 * Streams tokens from POST /api/chat (Vercel → IFM K2 Horizon).
 * Chain-of-thought is stripped before reaching the UI.
 */
export async function streamK2Chat(messages, onChunk, signal, profilePayload = {}) {
  let response;
  try {
    response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages,
        ...profilePayload,
      }),
      signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new Error('Could not reach Masar. Check your connection and try again.', { cause: err });
  }

  if (!response.ok) {
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      /* HTML or empty gateway error — fall back to the status code */
    }
    throw new Error(readErrorMessage(payload, response.status));
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error('The AI service returned an empty response. Please try again.');
  }

  const decoder = new TextDecoder();
  let sseBuffer = '';
  let rawAccumulated = '';
  let reasoningChars = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    sseBuffer += decoder.decode(value, { stream: true });
    const lines = sseBuffer.split('\n');
    sseBuffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;

      const payload = trimmed.slice(5).trim();
      if (payload === '[DONE]') continue;

      let json;
      try {
        json = JSON.parse(payload);
      } catch {
        continue;
      }
      if (json.error) {
        throw new Error(readErrorMessage(json, 502));
      }
      const delta = json.choices?.[0]?.delta;

      if (delta?.reasoning_content) {
        reasoningChars += delta.reasoning_content.length;
        if (import.meta.env?.DEV) {
          console.debug('[K2] reasoning chunk chars:', delta.reasoning_content.length, 'total:', reasoningChars);
        }
      }

      const text = delta?.content ?? json.choices?.[0]?.message?.content;
      if (text) {
        rawAccumulated += text;
        const visible = sanitizeK2Final(rawAccumulated);
        if (visible) onChunk(visible);
      }
    }
  }

  if (import.meta.env?.DEV && reasoningChars > 0) {
    console.debug('[K2] stream complete — content chars:', rawAccumulated.length, 'reasoning chars:', reasoningChars);
  }

  return sanitizeK2Final(rawAccumulated);
}

export { sanitizeK2Final };

// The host must load its own model configuration before it can start a turn.
// Retry only the two read operations. Never cache responses or replay generation.
import { setTimeout as delay } from 'node:timers/promises';

const transient = new Set([408, 500, 502, 503, 504]);
const maxBytes = 4 * 1024 * 1024;
export const modelRead = route => route === 'loadCodeAssist' || route === 'fetchAvailableModels';

function validModelResponse(route, bytes) {
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { return false; }
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.error) return false;
  if (route === 'loadCodeAssist') return true;
  const models = value.models ?? value.availableModels ?? value.available_models;
  return models && typeof models === 'object' &&
    Object.values(models).some(item => item && typeof item === 'object' && !Array.isArray(item));
}

export async function readMetadata({ fetchImpl, url, route, headers, body, signal }) {
  const model = modelRead(route);
  const payload = JSON.stringify(body);
  const limit = model ? 2 : 1;
  for (let attempts = 1; attempts <= limit; attempts++) {
    signal.throwIfAborted();
    const timeout = AbortSignal.timeout(model ? 6000 : 20000);
    const attemptSignal = AbortSignal.any([signal, timeout]);
    let result;
    try {
      const response = await fetchImpl(url, {
        method: 'POST', headers, body: payload, redirect: 'error', signal: attemptSignal,
      });
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body ?? []) {
        size += chunk.length;
        if (size > maxBytes) return { attempts, reason: 'too_large' };
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      const { status } = response;
      if (model && response.ok && !validModelResponse(route, bytes)) {
        return { attempts, reason: 'invalid_response' };
      }
      result = { attempts, status, bytes, contentType: response.headers.get('content-type') ?? 'application/json',
        reason: response.ok ? null : 'HTTP ' + status };
      if (!transient.has(status)) return result;
    } catch (error) {
      signal.throwIfAborted();
      if (error?.code === 'PROXY_UNSUPPORTED') return { attempts, reason: 'unsupported_proxy' };
      if (error?.code === 'PROXY_RESOLUTION_FAILED') return { attempts, reason: 'proxy_lookup' };
      result = { attempts, reason: timeout.aborted || error?.name === 'TimeoutError' ? 'timeout' : 'network' };
    }
    if (attempts === limit) return result;
    await delay(250, undefined, { signal });
  }
}

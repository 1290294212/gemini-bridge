import { isIP } from 'node:net';
import { fetchWithProxy } from '../vendor/gemini-app2api/src/gateway/outbound-proxy.mjs';

// The first endpoint is the one used by native OAuth refresh.
const endpoints = Object.freeze([
  'https://www.googleapis.com/oauth2/v4/token',
  'https://oauth2.googleapis.com/token',
  'https://accounts.google.com',
  'https://api.github.com',
]);
const trace = 'https://www.cloudflare.com/cdn-cgi/trace';

export function createNetworkCheck({ fetchImpl = fetchWithProxy, clock = () => performance.now() } = {}) {
  let pending, cached, sampledAt = -Infinity;
  async function probe(url) {
    const signal = AbortSignal.timeout(5000), start = clock();
    try {
      const response = await fetchImpl(url, { method: 'HEAD', redirect: 'manual', signal });
      // A method or authorization rejection still proves the service responded over HTTPS.
      const ms = Math.max(0, Math.round(clock() - start));
      return { url, ms, httpStatus: response.status, status: ms < 300 ? 'good' : ms < 1000 ? 'slow' : 'high' };
    } catch (error) {
      return { url, ms: null, status: signal.aborted || error?.name === 'TimeoutError' ? 'timeout' : 'offline' };
    }
  }
  async function location() {
    try {
      const response = await fetchImpl(trace, { redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (!response.ok) { await response.body?.cancel(); return {}; }
      const text = await response.text();
      const ip = /^ip=([^\s]+)$/m.exec(text)?.[1];
      const region = /^loc=([A-Z]{2})$/m.exec(text)?.[1];
      return { ip: isIP(ip || '') ? ip : null, region: region && region !== 'XX' ? region : null };
    } catch { return {}; }
  }
  return function check({ force = false } = {}) {
    if (pending) return pending;
    if (!force && cached && clock() - sampledAt < 60000) return Promise.resolve(cached);
    pending = Promise.all([location(), Promise.all(endpoints.map(probe))]).then(([identity, rows]) => {
      sampledAt = clock();
      cached = { ip: identity.ip ?? null, region: identity.region ?? null, rows };
      return cached;
    }).finally(() => { pending = null; });
    return pending;
  };
}

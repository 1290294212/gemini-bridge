import { isIP } from 'node:net';
import { outbound } from './outbound.mjs';

// The first endpoint is the one used by native OAuth refresh.
const services = Object.freeze([
  'https://www.googleapis.com/oauth2/v4/token',
  'https://oauth2.googleapis.com/token',
  'https://accounts.google.com',
  'https://api.github.com',
]);
const trace = 'https://www.cloudflare.com/cdn-cgi/trace';

export function createNetworkCheck({ routes = outbound, fetchImpl = routes.fetch,
  nativeUrl = 'https://daily-cloudcode-pa.googleapis.com', clock = () => performance.now() } = {}) {
  const endpoints = [...services, nativeUrl + '/', 'https://robinfrontend-pa.googleapis.com/'];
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
    if (force) routes.refresh();
    pending = Promise.all([location(), Promise.all(endpoints.map(probe)), routes.describe([...endpoints, trace])])
      .then(([identity, rows, modes]) => {
      sampledAt = clock();
      const mode = new Set(modes).size === 1 ? modes[0] : 'mixed';
      cached = { ip: identity.ip ?? null, region: identity.region ?? null, mode,
        rows: rows.map((row, i) => ({ ...row, mode: modes[i] })) };
      return cached;
    }).finally(() => { pending = null; });
    return pending;
  };
}

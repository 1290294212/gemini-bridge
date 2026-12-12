import { outbound } from './outbound.mjs';
import { pluginName, version } from './plugin-info.mjs';

const repository = '1290294212/gemini-bridge-for-antigravity';
const releases = `https://github.com/${repository}/releases`;
const endpoint = `https://api.github.com/repos/${repository}/releases/latest`;
const stable = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const checkInterval = 60 * 60 * 1000;
const redirects = new Set([301, 302, 303, 307, 308]);

function releaseDetails(tag) {
  const latest = typeof tag === 'string' && tag.startsWith('v') ? tag.slice(1) : '';
  if (!stable.test(latest)) throw Error();
  const filename = `${pluginName}-${latest}.zip`;
  return { latest, filename, releaseUrl: `${releases}/tag/${tag}`, downloadUrl: `${releases}/download/${tag}/${filename}` };
}

function isNewer(latest, installed) {
  const current = installed.split('-', 1)[0];
  if (!stable.test(current)) return false;
  const before = current.split('.').map(Number);
  const after = latest.split('.').map(Number);
  const index = after.findIndex((part, offset) => part !== before[offset]);
  return index < 0 ? installed !== current : after[index] > before[index];
}

export function createUpdateChecker({ fetchImpl = outbound.fetch, now = Date.now, installed = version } = {}) {
  async function checkPublicRelease() {
    const head = url => fetchImpl(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(5000) });
    const response = await head(`${releases}/latest`);
    if (!redirects.has(response.status)) throw Error();
    const latestUrl = new URL(response.headers.get('location'), releases);
    const details = releaseDetails(latestUrl.pathname.split('/').at(-1));
    if (latestUrl.href !== details.releaseUrl) throw Error();
    const asset = await head(details.downloadUrl);
    if (asset.status === 200 && /^application\/(?:zip|octet-stream)(?:;|$)/i.test(asset.headers.get('content-type') ?? '')) return details;
    if (!redirects.has(asset.status)) throw Error();
    const target = new URL(asset.headers.get('location'));
    if (target.origin !== 'https://release-assets.githubusercontent.com' || target.username || target.password) throw Error();
    return details;
  }

  let cached, checkedAt = -Infinity, pending;
  return async function checkUpdates({ force = false } = {}) {
    if (pending) return pending;
    if (cached && now() - checkedAt < (force === true || cached.status === 'unavailable' ? 30_000 : checkInterval)) return cached;
    pending = (async () => {
      try {
        const response = await fetchImpl(endpoint, {
          headers: { accept: 'application/vnd.github+json' }, redirect: 'error', signal: AbortSignal.timeout(5000),
        });
        let details;
        if (response.status === 429 || (response.status === 403 && response.headers?.get('x-ratelimit-remaining') === '0')) {
          details = await checkPublicRelease();
        } else {
          if (!response.ok) throw Error();
          const published = await response.json();
          details = releaseDetails(published.tag_name);
          if (published.draft !== false || published.prerelease !== false || !Array.isArray(published.assets)
            || !published.assets.some(asset => asset?.name === details.filename
              && asset.browser_download_url === details.downloadUrl && asset.state === 'uploaded')) throw Error();
        }
        const { latest, downloadUrl, releaseUrl } = details;
        cached = { status: isNewer(latest, installed) ? 'available' : 'current', installed, latest, downloadUrl, releaseUrl };
      } catch {
        cached = { status: 'unavailable', installed };
      }
      checkedAt = now();
      if (cached.status !== 'unavailable') cached.nextCheckAt = checkedAt + checkInterval;
      return cached;
    })();
    try { return await pending; } finally { pending = undefined; }
  };
}

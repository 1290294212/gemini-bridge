import { pluginName, version } from './plugin-info.mjs';

const repository = '1290294212/gemini-bridge-for-antigravity';
const releases = `https://github.com/${repository}/releases`;
const endpoint = `https://api.github.com/repos/${repository}/releases/latest`;
const stable = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const sixHours = 6 * 60 * 60 * 1000;

function isNewer(latest, installed) {
  const current = installed.split('-', 1)[0];
  if (!stable.test(current)) return false;
  const before = current.split('.').map(Number);
  const after = latest.split('.').map(Number);
  const index = after.findIndex((part, offset) => part !== before[offset]);
  return index < 0 ? installed !== current : after[index] > before[index];
}

export function createUpdateChecker({ fetchImpl = fetch, now = Date.now, installed = version } = {}) {
  let cached, checkedAt = -Infinity, pending;
  return async function checkUpdates({ force = false } = {}) {
    if (pending) return pending;
    if (cached && now() - checkedAt < (force === true || cached.status === 'unavailable' ? 30_000 : sixHours)) return cached;
    pending = (async () => {
      try {
        const response = await fetchImpl(endpoint, {
          headers: { accept: 'application/vnd.github+json' }, redirect: 'error', signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) throw Error();
        const published = await response.json();
        const tag = published.tag_name;
        const latest = typeof tag === 'string' && tag.startsWith('v') ? tag.slice(1) : '';
        if (!stable.test(latest) || published.draft !== false || published.prerelease !== false) throw Error();
        const filename = `${pluginName}-${latest}.zip`;
        const downloadUrl = `${releases}/download/${tag}/${filename}`;
        if (!Array.isArray(published.assets) || !published.assets.some(asset =>
          asset?.name === filename && asset.browser_download_url === downloadUrl && asset.state === 'uploaded')) throw Error();
        cached = { status: isNewer(latest, installed) ? 'available' : 'current', installed, latest, downloadUrl,
          releaseUrl: `${releases}/tag/${tag}` };
      } catch {
        cached = { status: 'unavailable', installed };
      }
      checkedAt = now();
      return cached;
    })();
    try { return await pending; } finally { pending = undefined; }
  };
}

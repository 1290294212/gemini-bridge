import { displayName, version } from './plugin-info.mjs';
import { readFileSync } from 'node:fs';

const logo = readFileSync(new URL('../assets/gemini.svg', import.meta.url)).toString('base64');

const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

function buildHaloSvg(completed) {
  const rings = [
    { r: 210, count: 28, len: 8, width: 2.2, opacity: 0.72, offset: 0.08 },
    { r: 255, count: 36, len: 10, width: 2.3, opacity: 0.62, offset: 0.21 },
    { r: 305, count: 44, len: 11, width: 2.2, opacity: 0.48, offset: 0.04 },
    { r: 358, count: 52, len: 10, width: 2.0, opacity: 0.34, offset: 0.17 },
    { r: 412, count: 60, len: 8, width: 1.8, opacity: 0.22, offset: 0.11 },
    { r: 465, count: 68, len: 6, width: 1.5, opacity: 0.12, offset: 0.27 },
  ];
  const cx = 500;
  const cy = 500;
  const parts = [];
  for (let ri = 0; ri < rings.length; ri++) {
    const ring = rings[ri];
    for (let i = 0; i < ring.count; i++) {
      const jitter = ((i * 37 + ri * 17) % 11 - 5) * 0.0045;
      const angle = (i / ring.count) * Math.PI * 2 + ring.offset + jitter;
      const rJitter = ((i * 29 + ri * 13) % 9 - 4) * 2.2;
      const r1 = ring.r + rJitter;
      const r2 = r1 + ring.len + ((i + ri) % 3) * 1.4;
      const x1 = (cx + Math.cos(angle) * r1).toFixed(1);
      const y1 = (cy + Math.sin(angle) * r1).toFixed(1);
      const x2 = (cx + Math.cos(angle) * r2).toFixed(1);
      const y2 = (cy + Math.sin(angle) * r2).toFixed(1);
      const op = Math.max(0.06, ring.opacity - ((i * 7 + ri * 3) % 5) * 0.04).toFixed(2);
      parts.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke-width="${ring.width}" stroke-opacity="${op}"/>`);
    }
  }
  const tone = completed ? 'halo-ok' : 'halo-err';
  return `<svg class="halo ${tone}" viewBox="0 0 1000 1000" fill="none" aria-hidden="true"><g stroke-linecap="round">${parts.join('')}</g></svg>`;
}

export function renderOAuthPage(completed) {
  const title = completed ? 'Google 授权已完成' : 'Google 授权未完成';
  const message = completed
    ? '请返回 Antigravity 插件面板查看账号状态，现在可以关闭此页面。'
    : '请关闭此页面，返回 Antigravity 插件面板重新发起授权。';
  const statusText = completed ? '本机授权已安全保存' : '本次授权未生效';
  const halo = buildHaloSvg(completed);
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · ${escapeHtml(displayName)}</title>
<style>
:root{color-scheme:light dark;--bg:#ffffff;--text:#111318;--muted:#5f6368;--pill-bg:#f3f5f9;--pill-text:#475569;--pill-line:#e2e8f0;--particle:#2563eb;--particle-err:#ea580c;--dot-ok:#16a34a;--dot-err:#ea580c}
*{box-sizing:border-box}
html,body{margin:0;height:100%;background:var(--bg);color:var(--text);font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB",sans-serif;-webkit-font-smoothing:antialiased}
body{position:relative;min-height:100vh;display:grid;place-items:center;padding:24px;overflow:hidden}
.halo{position:fixed;inset:50% auto auto 50%;width:min(980px,130vmin);height:min(980px,130vmin);transform:translate(-50%,-50%);pointer-events:none;z-index:0;animation:halo-breathe 9s ease-in-out infinite}
.halo-ok{stroke:var(--particle)}
.halo-err{stroke:var(--particle-err)}
@keyframes halo-breathe{0%,100%{transform:translate(-50%,-50%) scale(1) rotate(0deg);opacity:.92}50%{transform:translate(-50%,-50%) scale(1.035) rotate(2deg);opacity:1}}
main{position:relative;z-index:1;width:min(100%,560px);text-align:center;padding:24px 16px}
.brand{display:inline-flex;align-items:center;justify-content:center;gap:10px;flex-wrap:wrap;margin-bottom:18px}
.brand-name{font-size:22px;font-weight:500;letter-spacing:-0.3px;color:var(--text)}
.version{font-size:11.5px;font-weight:500;color:var(--pill-text);background:var(--pill-bg);border:1px solid var(--pill-line);border-radius:999px;padding:2px 9px}
h1{margin:0 0 12px;font-size:30px;font-weight:600;line-height:1.25;letter-spacing:-0.4px;color:var(--text)}
p{margin:0 auto;max-width:440px;font-size:14.5px;line-height:1.65;color:var(--muted)}
.status-row{display:inline-flex;align-items:center;justify-content:center;gap:8px;margin-top:24px;padding:6px 14px;border-radius:999px;background:var(--pill-bg);border:1px solid var(--pill-line);font-size:12.5px;color:var(--pill-text)}
.dot{width:7px;height:7px;border-radius:50%;flex-shrink:0}
.dot-ok{background:var(--dot-ok)}
.dot-err{background:var(--dot-err)}
@media(max-width:480px){.brand-name{font-size:18px}h1{font-size:24px}p{font-size:13.5px}}
@media(prefers-color-scheme:dark){:root{--bg:#0f131a;--text:#edf2fa;--muted:#9aa6b8;--pill-bg:#18202c;--pill-text:#cbd5e1;--pill-line:#283244;--particle:#60a5fa;--particle-err:#fb923c;--dot-ok:#4ade80;--dot-err:#fb923c}}
@media(prefers-reduced-motion:reduce){.halo{animation:none}}
</style></head><body>
${halo}
<main>
  <div class="brand"><img src="data:image/svg+xml;base64,${logo}" width="28" height="28" alt=""><span class="brand-name">${escapeHtml(displayName)}</span><span class="version">v${escapeHtml(version)}</span></div>
  <h1>${title}</h1>
  <p>${message}</p>
  <div class="status-row"><span class="dot ${completed ? 'dot-ok' : 'dot-err'}" aria-hidden="true"></span><span>${statusText}</span></div>
</main>
</body></html>`;
}

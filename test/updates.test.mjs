import test from 'node:test';
import assert from 'node:assert/strict';
import { createUpdateChecker } from '../src/updates.mjs';

const release = version => ({ tag_name: `v${version}`, draft: false, prerelease: false, assets: [{
  name: `gemini-bridge-for-antigravity-${version}.zip`, state: 'uploaded',
  browser_download_url: `https://github.com/1290294212/gemini-bridge-for-antigravity/releases/download/v${version}/gemini-bridge-for-antigravity-${version}.zip`,
}] });

test('update checker offers only newer official packages and throttles concurrent requests', async () => {
  let calls = 0, time = 0, response = release('1.10.0');
  const check = createUpdateChecker({ installed: '1.9.9', now: () => time, async fetchImpl(url, options) {
    assert.equal(url, 'https://api.github.com/repos/1290294212/gemini-bridge-for-antigravity/releases/latest');
    assert.equal(options.redirect, 'error');
    calls++;
    return { ok: true, json: async () => response };
  } });
  const results = await Promise.all([check(), check()]);
  assert.ok(results.every(value => value.status === 'available' && value.latest === '1.10.0'));
  assert.equal(calls, 1);
  response = release('1.9.9');
  response.assets[0].browser_download_url = 'https://example.invalid/fake.zip';
  time += 31_000;
  assert.deepEqual(await check({ force: true }), { status: 'unavailable', installed: '1.9.9' });
  assert.equal(calls, 2);
  time += 31_000;
  response = release('1.9.8');
  assert.equal((await check()).status, 'current');
});

test('a rate-limited API falls back to a verified package on the official release page', async () => {
  const seen = [];
  const origin = 'https://github.com/1290294212/gemini-bridge-for-antigravity/releases';
  const asset = `${origin}/download/v1.4.0/gemini-bridge-for-antigravity-1.4.0.zip`;
  const check = createUpdateChecker({ installed: '1.3.4-rc.4', async fetchImpl(url, options) {
    seen.push([url, options.method, options.redirect]);
    if (url.startsWith('https://api.github.com/')) return { status: 403, ok: false, headers: new Headers({ 'x-ratelimit-remaining': '0' }) };
    return new Response(null, { status: 302, headers: { location: url === asset
      ? 'https://release-assets.githubusercontent.com/example' : `${origin}/tag/v1.4.0` } });
  } });
  assert.equal((await check()).downloadUrl, asset);
  assert.deepEqual(seen.slice(1), [[`${origin}/latest`, 'HEAD', 'manual'], [asset, 'HEAD', 'manual']]);
});

test('update fallback refuses redirects outside the official repository or asset host', async () => {
  const origin = 'https://github.com/1290294212/gemini-bridge-for-antigravity/releases';
  for (const location of ['https://example.invalid/tag/v1.4.0', `${origin}/tag/v1.4.0-rc.1`, 'https://example.invalid/package.zip']) {
    let calls = 0;
    const check = createUpdateChecker({ installed: '1.3.4-rc.4', async fetchImpl() {
      if (++calls === 1) return new Response(null, { status: 429 });
      return new Response(null, { status: 302, headers: { location: location.endsWith('.zip') && calls === 2
        ? `${origin}/tag/v1.4.0` : location } });
    } });
    assert.equal((await check()).status, 'unavailable');
  }
});

test('shared cache expires after one hour and preserves the 30 second manual throttle',async()=>{
  let now=0,calls=0;
  const check=createUpdateChecker({installed:'2.0.0',now:()=>now,fetchImpl:async()=>{
    calls++;return {ok:true,json:async()=>release('2.1.0')};
  }});
  await check();now=29999;await check({force:true});assert.equal(calls,1);
  now=3599999;await check();assert.equal(calls,1);
  now=3600000;await check();assert.equal(calls,2);
});

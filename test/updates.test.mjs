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

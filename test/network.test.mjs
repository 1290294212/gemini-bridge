import assert from 'node:assert/strict';
import test from 'node:test';
import { createNetworkCheck } from '../src/network.mjs';

test('fixed unauthenticated HEADs classify latency, timeout and unreachable separately; force bypasses cache', async () => {
  let ms = 0, calls = 0;
  const check = createNetworkCheck({ clock: () => ms, async fetchImpl(url, options) {
    calls++;
    if (url.endsWith('/trace')) return new Response('ip=203.0.113.5\nloc=US\n');
    assert.equal(options.method, 'HEAD');
    assert.equal(options.body, undefined);
    assert.equal(options.headers, undefined);
    if (url.includes('accounts.google')) throw new DOMException('late', 'TimeoutError');
    if (url.includes('github')) throw new TypeError('offline');
    return new Response(null, { status: 405 });
  } });
  const pending = check();
  assert.equal(check({ force: true }), pending);
  ms = 300;
  const first = await pending;
  assert.deepEqual(first.rows.map(r => r.status), ['slow','slow','timeout','offline']);
  assert.equal(first.ip, '203.0.113.5');
  assert.equal(first.region, 'US');
  assert.equal(await check(), first);
  const next = check({force:true});
  ms += 1000;
  assert.equal((await next).rows[0].status, 'high');
  assert.equal((await check({force:true})).rows[0].status, 'good');
  assert.equal(calls, 15);
});

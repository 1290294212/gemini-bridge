import assert from 'node:assert/strict';
import test from 'node:test';
import { createNetworkCheck } from '../src/network.mjs';

test('fixed unauthenticated HEADs classify latency, timeout and unreachable separately; force bypasses cache', async () => {
  let ms = 0, calls = 0;
  const check = createNetworkCheck({ routes:{refresh(){},describe:async urls=>urls.map(()=> 'direct')},clock: () => ms, async fetchImpl(url, options) {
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
  assert.deepEqual(first.rows.map(r => r.status), ['slow','slow','timeout','offline','slow','slow']);
  assert.equal(first.ip, '203.0.113.5');
  assert.equal(first.region, 'US');
  assert.equal(await check(), first);
  const next = check({force:true});
  ms += 1000;
  assert.equal((await next).rows[0].status, 'high');
  assert.equal((await check({force:true})).rows[0].status, 'good');
  assert.equal(calls, 21);
});

test('network diagnostics cover model endpoints and show per-target decisions without proxy URLs',async()=>{
  let refreshed=0;
  const routes={refresh(){refreshed++;},describe:async urls=>urls.map(u=>u.includes('github')?'direct':'system'),
    fetch:async()=>new Response(null,{status:404})};
  const check=createNetworkCheck({routes,fetchImpl:routes.fetch});
  const result=await check({force:true});
  assert.equal(refreshed,1);
  assert.equal(result.rows.length,6);
  assert.equal(result.rows.find(r=>r.url.includes('robinfrontend')).mode,'system');
  assert.equal(result.rows.find(r=>r.url.includes('cloudcode')).mode,'system');
  assert.equal(result.rows.find(r=>r.url.includes('github')).mode,'direct');
  assert.equal(result.mode,'mixed');
  assert.doesNotMatch(JSON.stringify(result),/proxy:|password/);
});

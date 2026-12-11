import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAdmin, resolvePreload } from '../src/admin.mjs';
const C='11111111-1111-4111-8111-111111111111';
async function fixture(t) {
  const staticDir=await fs.mkdtemp(path.join(os.tmpdir(),'bridge-admin-'));
  await fs.writeFile(path.join(staticDir,'index.html'),'<!doctype html><script src="/preload.js"></script>');
  await fs.writeFile(path.join(staticDir,'app.js'),'void 0;');await fs.writeFile(path.join(staticDir,'style.css'),'body{}');
  const preloadPath=path.join(staticDir,'official-preload.js');await fs.writeFile(preloadPath,'window.sidecar={fetch:fetch};');
  const calls=[];const host={};for(const method of ['syncContext','initializeContext','resetMapping','state','mode','select','setDefault','retry','cancel','startLogin','loginStatus','completeLogin','cancelLogin','rename','remove','quota'])host[method]=async body=>{calls.push({method,body});return {ok:true};};
  const admin=await createAdmin({host,token:'TOKEN_SECRET',staticDir,preloadPath});
  t.after(async()=>{await admin.close();await fs.rm(staticDir,{recursive:true,force:true});});
  const post=(route='/api/state',body={conversationId:C},headers={})=>fetch(admin.url+route,{method:'POST',headers:{'content-type':'application/json','x-sidecar-token':'TOKEN_SECRET',...headers},body:JSON.stringify(body)});
  return {admin,post,calls,host,staticDir};
}
test('admin requires nonempty token and exact authenticated POST; no GET state or query-token access',async t=>{
  await assert.rejects(createAdmin({host:{},token:''}),{code:'ADMIN_TOKEN_REQUIRED'});
  const f=await fixture(t);assert.equal((await f.post()).status,200);
  assert.equal((await f.post('/api/state',{}, {'x-sidecar-token':''})).status,401);
  assert.equal((await f.post('/api/state',{}, {'x-sidecar-token':'WRONG'})).status,401);
  assert.equal((await fetch(f.admin.url+'/api/state?token=TOKEN_SECRET')).status,405);
  assert.equal((await f.post('/api/account/token')).status,404);assert.equal((await f.post('/_sidecar/send-message')).status,404);
});
test('official plugin origin and opaque null bootstrap work, other origins do not; local API is not CORS-readable',async t=>{
  const f=await fixture(t);assert.equal((await f.post('/api/state',{}, {origin:'plugin://gemini-bridge-for-antigravity'})).status,200);
  assert.equal((await f.post('/api/state',{}, {origin:'plugin://gemini-bridge'})).status,403);
  assert.equal((await f.post('/api/state',{}, {origin:'null'})).status,200);
  const r=await f.post('/api/state',{}, {origin:'https://evil.example'});assert.equal(r.status,403);assert.equal(r.headers.has('access-control-allow-origin'),false);
  assert.equal((await f.post('/api/state',{}, {origin:'plugin://other'})).status,403);
});
test('JSON type, request size, body shape and routes are constrained without leaking exceptions',async t=>{
  const f=await fixture(t);assert.equal((await f.post('/api/state',{}, {'content-type':'text/plain'})).status,415);
  assert.equal((await f.post('/api/state',{payload:'x'.repeat(70000)})).status,413);
  f.host.state=async()=>{throw Error('TOKEN_SECRET https://secret.example/oauth?code=TOP_SECRET');};
  const r=await f.post();assert.equal(r.status,500);assert.ok(!(await r.text()).includes('SECRET'));
});
test('static GET has only fixed panel assets and official preload, never account state or path traversal',async t=>{
  const f=await fixture(t);assert.match(await (await fetch(f.admin.url+'/')).text(),/doctype/);
  assert.match(await(await fetch(f.admin.url+'/preload.js')).text(),/window.sidecar/);
  assert.equal((await fetch(f.admin.url+'/owner.lock')).status,404);
  assert.equal((await fetch(f.admin.url+'/../src/accounts.mjs')).status,404);
  assert.equal(f.calls.length,0);
});
test('serves the bundled SVG logo through one fixed local route with the correct MIME type', async t => {
  const f = await fixture(t);
  const response = await fetch(f.admin.url + '/logo.svg');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const expected = await fs.readFile(new URL('../assets/gemini.svg', import.meta.url), 'utf8');
  assert.equal(await response.text(), expected);
  assert.equal((await fetch(f.admin.url + '/assets/other.svg')).status, 404);
  assert.equal((await fetch(f.admin.url + '/logo.svg', { method: 'POST' })).status, 405);
});
test('only documented POST calls reach host and readonly official metadata bootstrap exposes no agent methods',async t=>{
  const f=await fixture(t);
  const pairs=[['/api/mode','mode'],['/api/select','select'],['/api/default','setDefault'],['/api/retry','retry'],['/api/cancel','cancel'],['/api/account/login','startLogin'],['/api/account/login-status','loginStatus'],['/api/account/callback','completeLogin'],['/api/account/cancel-login','cancelLogin'],['/api/account/rename','rename'],['/api/account/remove','remove'],['/api/account/quota','quota']];
  for(const [route,method]of pairs){assert.equal((await f.post(route)).status,200);assert.equal(f.calls.at(-1).method,method);}
  const r=await f.post('/_sidecar/get-conversation-metadata');assert.deepEqual(await r.json(),{response:{conversationMetadata:{metadata:{}}}});
  assert.equal((await f.post('/_sidecar/new-conversation')).status,404);
});
test('installed Sidecar plugin origin is exact for this plugin, sidecar and listening port',async t=>{
  const f=await fixture(t),port=new URL(f.admin.url).port;
  assert.equal((await f.post('/api/state',{}, {origin:`plugin://gemini-bridge-for-antigravity--bridge-${port}`})).status,200);
  assert.equal((await f.post('/api/state',{}, {origin:`plugin://gemini-bridge-for-antigravity--other-${port}`})).status,403);
});
test('serves a classic script bundle for native plugin protocol compatibility', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.staticDir, 'format.mjs'), 'export const marker = 1;');
  await fs.writeFile(path.join(f.staticDir, 'app.js'), 'import {marker} from "./format.mjs";\nawait Promise.resolve(marker);');
  const response = await fetch(f.admin.url + '/bundle.js');
  assert.equal(response.status, 200);
  const source = await response.text();
  assert.match(source, /async function/);
  assert.ok(!/\b(?:import|export)\s/.test(source));
  new Function(source);
});

test('mapping reset uses the authenticated exact POST route and passes the snapshot unchanged', async t => {
  const f = await fixture(t), snapshot = { accountId: 'a', conversationId: C, model: 'gemini-neon',
    thinking: 2, geminiConversationId: 'remote-one' };
  assert.equal((await f.post('/api/mapping/reset', snapshot, { 'x-sidecar-token': '' })).status, 401);
  assert.equal((await fetch(f.admin.url + '/api/mapping/reset')).status, 405);
  assert.equal((await f.post('/api/mapping/reset', snapshot)).status, 200);
  assert.deepEqual(f.calls.at(-1), { method: 'resetMapping', body: snapshot });
});

test('mapping sync and catch-up use authenticated exact POST routes and queue only the supplied snapshot', async t => {
  const f = await fixture(t), snapshot = { accountId: 'a', conversationId: C, model: 'gemini-neon',
    thinking: 2, geminiConversationId: 'remote-one' };
  for (const [route, method, body] of [['/api/mapping/sync', 'syncContext', snapshot],
    ['/api/mapping/catch-up', 'syncContext', snapshot], ['/api/mapping/initialize', 'initializeContext', { ...snapshot, confirmed: true }]]) {
    assert.equal((await f.post(route, body, { 'x-sidecar-token': '' })).status, 401);
    assert.equal((await fetch(f.admin.url + route)).status, 405);
    assert.equal((await f.post(route, body)).status, 200);
    assert.deepEqual(f.calls.at(-1), { method, body });
  }
});

test('network check requires the panel token', async t => {
  const f = await fixture(t);
  assert.equal((await f.post('/api/network/check', {}, { 'x-sidecar-token': '' })).status, 401);
  assert.equal((await fetch(f.admin.url + '/api/network/check')).status, 405);
});

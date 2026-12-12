import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http2 from 'node:http2';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createHost, discoverNativeUrl, publicError } from '../src/host.mjs';
import { ContinuationStore } from '../src/continuation.mjs';
import { createGemini } from '../src/gemini.mjs';
import { createRpc, stringField, decodeSummaries, decodeStatus } from '../src/rpc.mjs';
import { lengthDelimited, varintField } from '../vendor/gemini-app2api/native-wire/protobuf.mjs';
const C1='11111111-1111-4111-8111-111111111111', C2='22222222-2222-4222-8222-222222222222';
const A='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const nativeUrl='https://daily-cloudcode-pa.googleapis.com';
const model='gemini-neon';
const emptyProgress = { syncVersion: 0, initializedAt: null, lastSyncedAt: null, lastIncrementalAt: null,
  syncedMessageCount: 0, syncPending: false };
async function fixture(t, options={}) {
  const dataDir=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'bridge-host-'));
  const statuses=new Map([[C1,1],[C2,1]]), routes=[], calls=[], cancelCalls=[];
  const list=[{conversationId:C1,status:1,notFullyIdle:false},{conversationId:C2,status:1,notFullyIdle:false}];
  let accountRows=[{id:A,status:'ready',email:'a@example.test'},{id:B,status:'ready',email:'b@example.test'}];
  const logins=new Map();
  const accounts={list:async()=>accountRows, getAccessToken:async()=> 'SECRET_INTERNAL_TOKEN',
    remove:async id=>{accountRows=accountRows.filter(a=>a.id!==id);return {removed:true,accountId:id};},
    startLogin:async()=>{logins.set('login',{loginId:'login',status:'pending'});return {loginId:'login',status:'pending',authorizationUrl:'https://accounts.google.com/o/oauth2/auth'};},
    loginStatus:async id=>logins.get(id), cancelLogin:async id=>{const v={loginId:id,status:'cancelled'};logins.set(id,v);return v;},
    close:async()=>{}, ...options.accounts};
  const rpc={setEndpoint:async url=>routes.push(url),getStatus:async cid=>statuses.get(cid),list:async()=>list,cancel:async cid=>cancelCalls.push(cid),...options.rpc};
  const gemini={generate:async(...args)=>{calls.push(args);return {model,response:{candidates:[{content:{parts:[{functionCall:{name:'read_file',args:{path:'secret'}}}]}}]}};},...options.gemini};
  const host=await createHost({dataDir,accounts,gemini,rpc,nativeUrl,models:[{id:model}],...options.host});
  t.after(async()=>{await host.close();await fs.rm(dataDir,{recursive:true,force:true});});
  const select=(cid=C1,accountId=A)=>host.select({conversationId:cid,accountId,model,thinking:2});
  const post=(body,route='streamGenerateContent')=>fetch(host.proxyUrl+'/v1internal:'+route,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer NATIVE_SECRET'},body:JSON.stringify(body)});
  const envelope=cid=>({request:{contents:[{role:'user',parts:[{text:'hello'}]}],labels:{cascade_id:cid,last_execution_id:'unreliable'},sessionId:'not-a-conversation'},model:'native'});
  return {host,dataDir,statuses,routes,calls,cancelCalls,list,accounts,rpc,select,post,envelope};
}
test('Windows follows the cmd wrapper to the Antigravity language server', async () => {
  const pids = [];
  const endpoint = await discoverNativeUrl({
    platform: 'win32',
    parentPid: 4321,
    runCommand: async (file, args, options) => {
      assert.equal(path.win32.basename(file).toLowerCase(), 'powershell.exe');
      assert.ok(args.includes('-NoProfile'));
      const pid = Number(args.at(-1).match(/Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId = (\d+)'/)?.[1]);
      pids.push(pid);
      assert.equal(options.windowsHide, true);
      const row = pid === 4321
        ? { Name: 'cmd.exe', ParentProcessId: 1234, CommandLine: 'cmd.exe /c agy-node.cmd' }
        : { Name: 'language_server.exe', ParentProcessId: 12,
          CommandLine: `"C:\\Program Files\\Antigravity\\language_server.exe" "--cloud_code_endpoint=${nativeUrl}"` };
      return { stdout: JSON.stringify(row) + '\r\n' };
    },
  });
  assert.equal(endpoint, nativeUrl);
  assert.deepEqual(pids, [4321, 1234]);
});

test('Windows ignores endpoint arguments on unrelated ancestors and stops on wrapper loops', async () => {
  for (const Name of ['other.exe', 'cmd.exe']) {
    let queries = 0;
    await assert.rejects(discoverNativeUrl({ platform: 'win32', parentPid: 42, runCommand: async () => {
      queries++;
      return { stdout: JSON.stringify({ Name, ParentProcessId: 42, CommandLine: `host --cloud_code_endpoint=${nativeUrl}` }) };
    } }), { code: 'NATIVE_ENDPOINT_UNAVAILABLE' });
    assert.equal(queries, 1);
  }
});

test('discovers the endpoint from a real process on the current operating system', async t => {
  let executable = process.execPath;
  let directory;
  if (process.platform === 'win32') {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-process-'));
    executable = path.join(directory, 'language_server.exe');
    await fs.copyFile(process.execPath, executable);
  }
  const child = spawn(executable, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000)',
    '--', `--cloud_code_endpoint=${nativeUrl}`], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const exit = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
    if (directory) await fs.rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  await once(child.stdout, 'data');
  let queryResult;
  const run = promisify(execFile);
  const discovered = await discoverNativeUrl({ parentPid: child.pid, async runCommand(file, args, options) {
    try {
      const result = await run(file, args, options);
      queryResult = result.stdout.trim();
      return result;
    } catch (error) {
      queryResult = JSON.stringify({ code: error.code, signal: error.signal, killed: error.killed, stderr: error.stderr });
      throw error;
    }
  } }).catch(error => { throw new Error(`${error.code}: fixture process query result ${queryResult}`); });
  assert.equal(discovered, nativeUrl);
});

test('native endpoint discovery retains Unix lookup and rejects missing or foreign endpoints', async () => {
  assert.equal(await discoverNativeUrl({
    platform: 'darwin', parentPid: 42,
    runCommand: async (file, args) => {
      assert.equal(file, 'ps');
      assert.deepEqual(args, ['-p', '42', '-o', 'command=']);
      return { stdout: `language_server --cloud_code_endpoint "${nativeUrl}"` };
    },
  }), nativeUrl);
  for (const stdout of ['', 'host --cloud_code_endpoint=https://example.com',
    `host "--cloud_code_endpoint=${nativeUrl}"suffix`]) {
    await assert.rejects(discoverNativeUrl({ parentPid: 42, platform: 'win32',
      runCommand: async () => ({ stdout: JSON.stringify({ Name: 'language_server.exe', ParentProcessId: 12,
        CommandLine: stdout }) }) }), { code: 'NATIVE_ENDPOINT_UNAVAILABLE' });
  }
  await assert.rejects(discoverNativeUrl({ platform: 'win32', parentPid: '42 OR 1=1',
    runCommand: async () => assert.fail('invalid PID must not be interpolated') }),
  { code: 'NATIVE_ENDPOINT_UNAVAILABLE' });
});

test('starts off, restores native first, and persists global takeover config',async t=>{
  const f=await fixture(t);assert.deepEqual(f.routes,[nativeUrl]);
  let s=await f.host.state({conversationId:C1});assert.equal(s.enabled,false);assert.equal(s.binding,null);
  await assert.rejects(f.host.mode({enabled:true,conversationId:C1}),{code:'BINDING_REQUIRED'});
  s=await f.select();assert.equal(s.binding.accountId,A);assert.equal(s.binding.revision,1);
  assert.equal((await f.host.state({conversationId:C2})).binding.accountId,A);
  const disk=await fs.readFile(path.join(f.dataDir,'host-state.json'),'utf8');assert.ok(!disk.includes('SECRET'));assert.ok(!disk.includes(f.host.proxyUrl));
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(path.join(f.dataDir,'host-state.json'))).mode&0o777,0o600);
  }
});
test('global takeover routes existing and new conversations automatically and blocks switching while any host turn is busy',async t=>{
  const f=await fixture(t);await f.select();await f.host.mode({enabled:true,conversationId:C1});
  const body1=f.envelope(C1),response1=await f.post(body1);assert.equal(response1.status,200);assert.match(await response1.text(),/^data: /);
  const body2=f.envelope(C2),response2=await f.post(body2);assert.equal(response2.status,200);
  assert.deepEqual(f.calls[0][1],body1.request);assert.equal(f.calls[0][0],A);
  assert.deepEqual(f.calls[1][1],body2.request);assert.equal(f.calls[1][0],A);
  f.statuses.set(C1,4);assert.equal((await f.host.state({conversationId:C1})).host.canSwitch,false);
  await assert.rejects(f.select(C1,B),{code:'HOST_BUSY'});
  await assert.rejects(f.host.mode({enabled:false,conversationId:C2}),{code:'HOST_BUSY'});
  f.statuses.set(C1,1);await f.select(C2,B);assert.equal((await f.host.state({conversationId:C1})).binding.accountId,B);
  await f.host.mode({enabled:false,conversationId:C2});assert.equal(f.routes.at(-1),nativeUrl);
});
test('forwards the trusted CID and exposes only safe continuation metadata', async t => {
  const f = await fixture(t, { gemini: { generate: async (...args) => {
    f.calls.push(args);
    return { model, response: { candidates: [{ content: { parts: [{ text: 'ok' }] } }] },
      session: { mode: 'continued', reason: 'matched_history', reusable: true, fullBytes: 10000,
        wireBytes: 750, continuationHandle: 'SECRET', conversationId: 'PRIVATE-REMOTE' } };
  } } });
  await f.select(); await f.host.mode({ enabled: true, conversationId: C1 });
  assert.equal((await f.post(f.envelope(C1))).status, 200);
  assert.equal(f.calls[0][2].conversationId, C1);
  const state = await f.host.state({ conversationId: C1 });
  assert.deepEqual(state.lastReply.session, { mode: 'continued', reason: 'matched_history', reusable: true,
    fullBytes: 10000, wireBytes: 750 });
  assert.ok(!JSON.stringify(state).includes('SECRET'));
  assert.ok(!JSON.stringify(state).includes('PRIVATE-REMOTE'));
});
test('lifecycle changes preserve completed cursors and revoke pending tickets including during an active turn', async t => {
  const revoked = [], pendingRevoked = [], blocked = [], flushed = [];
  const f = await fixture(t, { gemini: { clearContinuations: filter => revoked.push(filter),
    blockContinuations: (filter, reason) => blocked.push({ filter, reason }),
    flushContinuations: async () => flushed.push(true),
    revokePendingContinuations: () => pendingRevoked.push(true) } });
  await f.select(); await f.host.mode({ enabled: true, conversationId: C1 });
  revoked.length = 0;
  f.statuses.set(C1, 2);
  await f.host.setDefault({ accountId: B, model, thinking: 2 });
  assert.equal(revoked.length, 0);
  assert.equal(pendingRevoked.length, 3);
  f.statuses.set(C1, 1);
  await f.post(f.envelope(C1));
  revoked.length = 0;
  await f.host.cancel({ conversationId: C1 });
  assert.deepEqual(revoked, []);
  assert.deepEqual(blocked.at(-1), { filter: { accountId: B, conversationId: C1 }, reason: 'request_failed' });
  await f.host.startLogin({ replaceAccountId: B });
  assert.deepEqual(revoked, []);
  await f.host.cancelLogin({ loginId: 'login' });
  await f.host.remove({ accountId: B });
  assert.deepEqual(revoked.at(-1), { accountId: B });
  const purgesBeforeClose = revoked.length, flushesBeforeClose = flushed.length;
  await f.host.close();
  assert.equal(revoked.length, purgesBeforeClose);
  assert.ok(pendingRevoked.length > 3);
  assert.ok(flushed.length > flushesBeforeClose);
});
test('shutdown prevents an awaiting admission from starting a new provider turn', async t => {
  let pause = false, enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { accounts: { list: async () => {
    if (pause) { enter(); await gate; }
    return [{ id: A, status: 'ready' }];
  } } });
  await f.select(); await f.host.mode({ enabled: true, conversationId: C1 });
  pause = true;
  const request = f.post(f.envelope(C1));
  await entered;
  const closing = f.host.close();
  release();
  const response = await request;
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'HOST_CLOSING');
  await closing;
  assert.equal(f.calls.length, 0);
});
test('unknown status and visible busy summaries fail closed; failed route RPC keeps prior mode',async t=>{
  const f=await fixture(t);await f.select();f.statuses.set(C1,undefined);await assert.rejects(f.select(),{code:'HOST_STATUS_UNKNOWN'});
  f.statuses.set(C1,1);f.list.push({conversationId:C2,status:1,notFullyIdle:true});await assert.rejects(f.host.mode({enabled:true,conversationId:C1}),{code:'HOST_BUSY'});
  f.list.length=0;f.rpc.setEndpoint=async()=>{throw Error('SECRET url');};await assert.rejects(f.host.mode({enabled:true,conversationId:C1}),{code:'HOST_RPC_FAILED'});
  assert.equal((await f.host.state({conversationId:C1})).enabled,false);
});
test('selection rechecks host idle after async account refresh',async t=>{
  const f=await fixture(t);f.accounts.getAccessToken=async()=>{f.statuses.set(C1,2);return 'SECRET';};
  await assert.rejects(f.select(),{code:'HOST_BUSY'});assert.equal((await f.host.state({conversationId:C1})).binding,null);
});
test('missing config or conflicting conversation labels are still rejected strictly',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.host.mode({enabled:true,conversationId:C1}),{code:'BINDING_REQUIRED'});
  await f.select();await f.host.mode({enabled:true,conversationId:C1});
  const body=f.envelope(C1);body.conversationId=C2;let response=await f.post(body);assert.equal(response.status,400);assert.equal(f.calls.length,0);
  delete body.request.labels;response=await f.post(body);assert.equal(response.status,400);
  await f.host.remove({accountId:A});
  response=await f.post(f.envelope(C2));assert.equal(response.status,409);assert.equal((await response.json()).error.code,'BINDING_REQUIRED');
});
test('first provider failure blocks host auto-retries until explicit idle retry and masks secrets',async t=>{
  let count=0;const f=await fixture(t,{gemini:{generate:async()=>{count++;throw Error('SECRET https://tokens.example/?token=SECRET');}}});
  await f.select();await f.host.mode({enabled:true,conversationId:C1});
  let r=await f.post(f.envelope(C1));assert.equal(r.status,502);assert.ok(!(await r.text()).includes('SECRET'));
  r=await f.post(f.envelope(C1));assert.equal(r.status,409);assert.equal(count,1);
  f.statuses.set(C1,2);await assert.rejects(f.host.retry({conversationId:C1}),{code:'HOST_BUSY'});
  f.statuses.set(C1,1);await f.host.retry({conversationId:C1});await f.post(f.envelope(C1));assert.equal(count,2);
});
test('retry rejection retains the original safe failure code without leaking provider data',async t=>{
  let count=0;const f=await fixture(t,{gemini:{generate:async()=>{count++;throw Object.assign(Error('SECRET upstream body'),{
    code:'NATIVE_TURN_TIMEOUT',nativeEvidence:{private:'SECRET'},
  });}}});
  await f.select();await f.host.mode({enabled:true,conversationId:C1});
  const first=await f.post(f.envelope(C1));assert.equal(first.status,502);
  assert.equal((await first.json()).error.code,'NATIVE_TURN_TIMEOUT');
  const retry=await f.post(f.envelope(C1)), body=await retry.json();
  assert.equal(retry.status,409);assert.equal(body.error.code,'BACKEND_RETRY_REQUIRED');
  assert.equal(body.error.causeCode,'NATIVE_TURN_TIMEOUT');
  assert.equal(body.error.recovery,'retry');
  assert.equal((await f.host.state({conversationId:C1})).recovery, body.error.recovery);
  assert.match(body.error.message,/Gemini Bridge/);assert.match(body.error.message,/允许重试/);
  assert.ok(!JSON.stringify(body).includes('SECRET'));assert.equal(count,1);
  assert.equal(publicError({code:'BACKEND_RETRY_REQUIRED',causeCode:'SECRET'}).body.error.causeCode,undefined);
  assert.equal(publicError({code:'NATIVE_TURN_TIMEOUT',causeCode:'ACCOUNT_REAUTH_REQUIRED'}).body.error.causeCode,undefined);
});
test('account replacement locks generation across pending flow; removal waits for all referencing turns and clears bindings/default',async t=>{
  const f=await fixture(t);await f.select();await f.select(C2);await f.host.setDefault({accountId:A,model,thinking:2});
  await f.host.mode({enabled:true,conversationId:C1});f.statuses.set(C2,4);
  await assert.rejects(f.host.remove({accountId:A}),{code:'HOST_BUSY'});await assert.rejects(f.host.startLogin({replaceAccountId:A}),{code:'HOST_BUSY'});
  f.statuses.set(C2,1);await f.host.startLogin({replaceAccountId:A});
  assert.equal((await f.post(f.envelope(C1))).status,409);await assert.rejects(f.select(C2),{code:'ACCOUNT_LOCKED'});
  await f.host.cancelLogin({loginId:'login'});assert.equal((await f.post(f.envelope(C1))).status,200);
  await f.host.remove({accountId:A});const s=await f.host.state({conversationId:C1});assert.equal(s.binding,null);assert.equal(s.defaultBinding,null);
});
test('cancel propagates abort; close cancels only plugin-owned busy CIDs then restores before services close',async t=>{
  let started,aborted=false;const ready=new Promise(r=>started=r);
  const f=await fixture(t,{gemini:{generate:async(a,b,{signal})=>{started();return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>{aborted=true;reject(Error('aborted'));},{once:true}));}}});
  await f.select();await f.select(C2,B);await f.host.mode({enabled:true,conversationId:C1});
  const request=f.post(f.envelope(C1));await ready;f.statuses.set(C1,2);f.statuses.set(C2,2);
  await f.host.close();await request;assert.equal(aborted,true);assert.deepEqual(f.cancelCalls,[C1]);assert.equal(f.routes.at(-1),nativeUrl);
});
test('proxy admits exact metadata methods only, preserves native headers only for Google and never exposes admin',async t=>{
  const forwarded=[];const f=await fixture(t,{host:{fetchImpl:async(url,init)=>{forwarded.push({url,init});return new Response('{}',{status:200,headers:{'content-type':'application/json'}});}}});
  await f.select();await f.host.mode({enabled:true,conversationId:C1});
  assert.equal((await f.post({},'fetchUserInfo')).status,200);assert.equal(forwarded[0].url,nativeUrl+'/v1internal:fetchUserInfo');
  assert.equal(forwarded[0].init.headers.authorization,'Bearer NATIVE_SECRET');assert.equal(forwarded[0].init.redirect,'error');
  assert.equal((await fetch(f.host.proxyUrl+'/api/state',{method:'POST',body:'{}'})).status,404);
  assert.equal((await f.post({},'unknownGenerateContent')).status,404);assert.equal(forwarded.length,1);
});
test('single owner lock rejects a live second host and stale lock recovers',async t=>{
  const f=await fixture(t);await assert.rejects(createHost({dataDir:f.dataDir,accounts:f.accounts,gemini:{},rpc:f.rpc,nativeUrl}),{code:'HOST_ALREADY_RUNNING'});
  await f.host.close();await fs.writeFile(path.join(f.dataDir,'owner.lock'),JSON.stringify({pid:2147483647,nonce:'old'}),{mode:0o600});
  const second=await createHost({dataDir:f.dataDir,accounts:f.accounts,gemini:{},rpc:f.rpc,nativeUrl});await second.close();
});
test('protobuf decodes only top-level status and summaries and RPC uses bounded authenticated loopback grpc',async t=>{
  assert.equal(decodeStatus(Buffer.concat([lengthDelimited(1,Buffer.from('history')),varintField(2,1)])),1);
  const summary=Buffer.concat([varintField(5,1),varintField(21,1)]);
  assert.deepEqual(decodeSummaries(lengthDelimited(1,Buffer.concat([stringField(1,C1),lengthDelimited(2,summary)]))),[{conversationId:C1,status:1,notFullyIdle:true}]);
  const server=http2.createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
  server.on('stream', (stream, headers) => {
    assert.equal(headers['x-codeium-csrf-token'], 'csrf-secret');
    const chunks = [];
    stream.on('data', chunk => chunks.push(chunk));
    stream.on('end', () => {
      if (Buffer.concat(chunks).includes(Buffer.from(C2))) {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '5' });
        stream.end();
        return;
      }
      const bytes = varintField(2,1), frame = Buffer.alloc(5);
      frame.writeUInt32BE(bytes.length,1);
      stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '0' });
      stream.end(Buffer.concat([frame,bytes]));
    });
  });
  const rpc=createRpc({address:'127.0.0.1:'+server.address().port,token:'csrf-secret'});assert.equal(await rpc.getStatus(C1),1);
  await assert.rejects(rpc.getStatus(C2), { code: 'HOST_CONVERSATION_NOT_FOUND' });
  await assert.rejects(rpc.cancel(C2), { code: 'HOST_RPC_FAILED' });
  assert.throws(()=>createRpc({address:'https://example.test',token:'secret'}),{code:'HOST_RPC_CONFIG_INVALID'});
});
test('production factories initialize only after exclusive owner acquired and clean up after failed startup',async t=>{
  const f=await fixture(t);let creates=0;
  const options={dataDir:f.dataDir,nativeUrl,rpc:f.rpc,accounts:async()=>{creates++;return f.accounts;},gemini:()=>({generate:async()=>{}})};
  await assert.rejects(createHost(options),{code:'HOST_ALREADY_RUNNING'});assert.equal(creates,0);
  await f.host.close();const second=await createHost(options);assert.equal(creates,1);await second.close();
});
test('large trajectory status skips opaque history and never interprets its bytes',()=>{
  const history=Buffer.alloc(17*1024*1024,255),header=Buffer.from([10,128,128,192,8]);
  assert.equal(decodeStatus(Buffer.concat([header,history,varintField(2,1)])),1);
});
test('verified adapter downgrade errors remain fixed public codes, without upstream contents',async t=>{
  const f=await fixture(t,{gemini:{generate:async()=>{throw Object.assign(Error('SECRET'),{code:'MODEL_DOWNGRADE_REJECTED'});}}});
  await f.select();await f.host.mode({enabled:true,conversationId:C1});const response=await f.post(f.envelope(C1));
  assert.equal((await response.json()).error.code,'MODEL_DOWNGRADE_REJECTED');
});
test('the first host reply, retry and request log preserve the upstream quota classification', async t => {
  const f = await fixture(t, { gemini: { async generate() {
    throw Object.assign(Error('private upstream details'), { code: 'NATIVE_QUOTA_EXHAUSTED', status: 429 });
  } } });
  await f.select(); await f.host.mode({ enabled: true, conversationId: C1 });
  const first = await f.post(f.envelope(C1));
  assert.equal((await first.json()).error.code, 'NATIVE_QUOTA_EXHAUSTED');
  const next = await f.post(f.envelope(C1));
  assert.equal((await next.json()).error.causeCode, 'NATIVE_QUOTA_EXHAUSTED');
  assert.equal((await f.host.state({ conversationId: C1 })).requestLog.at(-1).code, 'NATIVE_QUOTA_EXHAUSTED');
});
test('provider failure circuit survives switching away and back and toggling OFF/ON',async t=>{
  let calls=0;const f=await fixture(t,{gemini:{generate:async()=>{calls++;throw Error('fail');}}});await f.select();await f.host.mode({enabled:true,conversationId:C1});await f.post(f.envelope(C1));
  await f.select(C1,B);await f.host.mode({enabled:false,conversationId:C1});await f.host.mode({enabled:true,conversationId:C1});await f.select(C1,A);
  assert.equal((await f.post(f.envelope(C1))).status,409);assert.equal(calls,1);
});
test('client disconnect aborts a real active generation without releasing busy host ownership',async t=>{
  let started,aborted;const ready=new Promise(r=>started=r),cancelled=new Promise(r=>aborted=r);
  const f=await fixture(t,{gemini:{generate:async(a,b,{signal})=>{started();return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>{aborted();reject(Error('abort'));},{once:true}));}}});
  await f.select();await f.host.mode({enabled:true,conversationId:C1});f.statuses.set(C1,2);
  const controller=new AbortController();const request=fetch(f.host.proxyUrl+'/v1internal:generateContent',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(f.envelope(C1)),signal:controller.signal}).catch(()=>{});
  await ready;controller.abort();await cancelled;await request;await assert.rejects(f.select(C1,B),{code:'HOST_BUSY'});
});
test('an exact reattachment receives a validated tool reply once from the same generation', async t => {
  let ready, complete, calls = 0;
  const started = new Promise(resolve => { ready = resolve; });
  const f = await fixture(t, { host: { reconnectMs: 500 }, gemini: { async generate(a, b, { signal }) {
    calls++; ready();
    return new Promise((resolve, reject) => {
      complete = resolve;
      signal.addEventListener('abort', () => reject(Error('aborted')), { once: true });
    });
  } } });
  await f.select(); await f.host.mode({ enabled: true, conversationId: C1 });
  f.statuses.set(C1, 2);
  const payload = f.envelope(C1);
  payload.request.labels.request_id = 'synthetic-request-id';
  payload.request.labels.last_step_index = '12';
  payload.requestId = 'transport-attempt-1';
  const controller = new AbortController();
  const records = async () => (await f.host.state({ conversationId: C1 })).requestLog;
  const first = fetch(f.host.proxyUrl + '/v1internal:streamGenerateContent', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: controller.signal,
  }).catch(() => {});
  await started;
  assert.equal((await f.post(payload)).status, 409, 'a live client already owns delivery');
  controller.abort(); await first;
  const entry = async () => (await records()).find(record => record.sequence === 1);
  const deadline = Date.now() + 400;
  while ((await entry()).delivery !== 'detached' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await entry()).delivery, 'detached');
  const wrong = structuredClone(payload);
  wrong.request.contents[0].parts[0].text = 'different';
  assert.equal((await f.post(wrong)).status, 409);
  const otherInvocation = structuredClone(payload);
  otherInvocation.request.labels.request_id = 'another-request';
  assert.equal((await f.post(otherInvocation)).status, 409);
  const sameInvocation = structuredClone(payload);
  sameInvocation.requestId = 'transport-attempt-2';
  sameInvocation.request.labels.last_step_index = '13';
  const reconnected = f.post(sameInvocation);
  while ((await entry()).delivery !== 'reattached' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await entry()).delivery, 'reattached');
  complete({ model, response: { candidates: [{ content: { parts: [{ functionCall: { id: 'tool-once', name: 'read_file' } }] } }] } });
  const reply = await reconnected;
  assert.equal(reply.status, 200);
  assert.equal((await reply.text()).match(/tool-once/g)?.length, 1);
  assert.equal(calls, 1);
  assert.equal((await entry()).delivery, 'written');
});
for (const explicitStop of [false, true]) {
  test(`a detached turn is aborted and never replayed after ${explicitStop ? 'explicit stop' : 'reconnect expiry'}`, async t => {
    let ready, stopped, calls = 0;
    const started = new Promise(resolve => { ready = resolve; });
    const cancelled = new Promise(resolve => { stopped = resolve; });
    const f = await fixture(t, { host: { reconnectMs: explicitStop ? 5000 : 60 }, gemini: { async generate(a, b, { signal }) {
      calls++; ready();
      return new Promise((resolve, reject) => signal.addEventListener('abort', () => {
        stopped(); reject(Error('cancelled'));
      }, { once: true }));
    } } });
    await f.select(); await f.host.mode({ enabled: true, conversationId: C1 });
    const payload = f.envelope(C1);
    payload.request.labels.request_id = 'synthetic-request-id';
    const controller = new AbortController();
    const request = fetch(f.host.proxyUrl + '/v1internal:streamGenerateContent', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: controller.signal,
    }).catch(() => {});
    await started;
    controller.abort(); await request;
    if (explicitStop) await f.host.cancel({ conversationId: C1 });
    await cancelled;
    const response = await f.post(payload);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.code, 'BACKEND_RETRY_REQUIRED');
    assert.equal(calls, 1);
  });
}
test('expired accounts may begin explicit replacement OAuth while selection still requires ready',async t=>{
  const f=await fixture(t,{accounts:{list:async()=>[{id:A,status:'needs_reauth'}]}});
  await assert.rejects(f.select(),{code:'ACCOUNT_REAUTH_REQUIRED'});
  assert.equal((await f.host.startLogin({replaceAccountId:A})).status,'pending');
});
test('stale owner recovery elects exactly one new service under concurrent startups',async t=>{
  const dataDir=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'bridge-owner-race-'));
  t.after(()=>fs.rm(dataDir,{recursive:true,force:true}));
  const rpc={setEndpoint:async()=>{},getStatus:async()=>1,list:async()=>[],cancel:async()=>{}};
  const accounts={list:async()=>[],close:async()=>{}};
  for(let round=0;round<12;round++) {
    await fs.writeFile(path.join(dataDir,'owner.lock'),JSON.stringify({pid:2147483647,nonce:'stale-'+round}),{mode:0o600});
    const results=await Promise.allSettled(Array.from({length:12},()=>createHost({dataDir,accounts,gemini:{},rpc,nativeUrl})));
    const owners=results.filter(r=>r.status==='fulfilled');
    try{assert.equal(owners.length,1,'exactly one service owns shared account storage');}
    finally{await Promise.all(owners.map(r=>r.value.close()));}
  }
});
test('manual cancel aborts Gemini even when host cancellation RPC fails',async t=>{
  let started,aborted=false;const ready=new Promise(r=>started=r);
  const f=await fixture(t,{rpc:{cancel:async()=>{throw Error('rpc failed');}},gemini:{generate:async(a,b,{signal})=>{
    started();return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>{aborted=true;reject(Error('aborted'));},{once:true}));
  }}});
  await f.select();await f.host.mode({enabled:true,conversationId:C1});
  const request=f.post(f.envelope(C1));await ready;
  await assert.rejects(f.host.cancel({conversationId:C1}),{code:'HOST_RPC_FAILED'});
  assert.equal(aborted,true);await request;
});
test('a client that disconnects while waiting in the routing queue never starts generation',async t=>{
  const f=await fixture(t);await f.select();await f.host.mode({enabled:true,conversationId:C1});
  let release,entered;const gate=new Promise(r=>release=r),waiting=new Promise(r=>entered=r);
  f.accounts.getAccessToken=async()=>{entered();await gate;return 'TOKEN';};
  const selection=f.select(C1,A);await waiting;
  const controller=new AbortController();const request=fetch(f.host.proxyUrl+'/v1internal:generateContent',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(f.envelope(C1)),signal:controller.signal,
  }).catch(()=>{});
  await new Promise(r=>setTimeout(r,30));controller.abort();await request;
  await new Promise(r=>setTimeout(r,10));release();await selection;
  await new Promise(r=>setTimeout(r,10));assert.equal(f.calls.length,0);
});
test('closed persisted bindings do not block global routing or account maintenance; current unknown states still block',async t=>{
  const f=await fixture(t);await f.select();await f.select(C2,A);
  f.list.splice(0,f.list.length,{conversationId:C1,status:1,notFullyIdle:false});f.statuses.delete(C2);
  await f.host.mode({enabled:true,conversationId:C1});
  await f.host.startLogin({replaceAccountId:A});await f.host.cancelLogin({loginId:'login'});
  await f.host.remove({accountId:A});assert.equal((await f.host.state({conversationId:C1})).binding,null);
  await f.host.mode({enabled:false,conversationId:C1});
  await f.select(C1,B);f.statuses.delete(C1);
  await assert.rejects(f.host.mode({enabled:true,conversationId:C1}),{code:'HOST_STATUS_UNKNOWN'});
});
test('account switching drops only previously owned conversations explicitly missing from the host', async t => {
  const f = await fixture(t);
  await f.select(); await f.host.mode({ enabled: true, conversationId: C1 });
  assert.equal((await f.post(f.envelope(C2))).status, 200);
  f.list.pop();
  const getStatus = f.rpc.getStatus;
  f.rpc.getStatus = async cid => {
    if (cid === C2) throw Object.assign(new Error(), { code: 'HOST_RPC_TIMEOUT' });
    return getStatus(cid);
  };
  await assert.rejects(f.select(C1, B), { code: 'HOST_STATUS_UNKNOWN' });
  f.rpc.getStatus = async cid => {
    if (cid === C2) throw Object.assign(new Error(), { code: 'HOST_CONVERSATION_NOT_FOUND' });
    return getStatus(cid);
  };
  const switched = await f.select(C1, B);
  assert.equal(switched.binding.accountId, B);
  await assert.rejects(f.select(C2, A), { code: 'HOST_STATUS_UNKNOWN' });
});
test('a scoped retry leaves other conversations and accounts blocked',async t=>{
  let calls=0;const f=await fixture(t,{gemini:{generate:async()=>{calls++;if(calls===1)throw Object.assign(Error('fail'),{code:'MODEL_DOWNGRADE_REJECTED'});return {model,response:{candidates:[{content:{parts:[{text:'ok'}]}}]}};}}});
  await f.select();await f.host.mode({enabled:true,conversationId:C1});
  assert.equal((await f.post(f.envelope(C2))).status,502);
  const panelState=await f.host.state({conversationId:C1});
  assert.equal(panelState.lastError,null);
  assert.deepEqual(panelState.otherFailures,[C2.slice(0,8)]);
  assert.equal(panelState.recovery,null);
  const owner=await f.host.state({conversationId:C2});
  assert.equal(owner.lastError.code,'MODEL_DOWNGRADE_REJECTED');
  assert.equal(owner.recovery,'retry');
  assert.deepEqual(owner.otherFailures,[]);
  const global=await f.host.state();
  assert.equal(global.lastError,null);
  assert.deepEqual(global.otherFailures,[C2.slice(0,8)]);
  assert.equal(panelState.circuitCount,1);
  const retried=await f.host.retry({conversationId:C1});
  assert.equal(retried.lastError,null);assert.equal(retried.circuitCount,1);
  assert.equal((await f.post(f.envelope(C2))).status,409);
  await f.select(C1,B);
  assert.deepEqual((await f.host.state({conversationId:C1})).otherFailures,[]);
  assert.equal((await f.host.state({conversationId:C2})).lastError,null);
  assert.equal((await f.post(f.envelope(C2))).status,200);
  await f.select(C1,A);
  assert.equal((await f.post(f.envelope(C2))).status,409);
  f.statuses.set(C2,2);
  await assert.rejects(f.host.retry({conversationId:C2}),{code:'HOST_BUSY'});
  f.statuses.set(C2,1);
  assert.equal((await f.host.retry({conversationId:C2})).circuitCount,0);
  assert.equal((await f.post(f.envelope(C2))).status,200);
});

test('host can accept a corrected request after a known unsent error without opening the circuit', async t => {
  let attempts = 0;
  const f = await fixture(t, { gemini: { async generate(account, request) {
    if (request.contents[0].parts[0].text === 'oversized') {
      throw Object.assign(Error('too large'), { code: 'PROMPT_TOO_LARGE', status: 413, notSent: true });
    }
    attempts++;
    return { model, response: { candidates: [{ content: { parts: [{ text: 'ok' }] } }] } };
  } } });
  await f.select(); await f.host.mode({ enabled: true, conversationId: C1 });
  const bad = f.envelope(C1);
  bad.request.contents[0].parts[0].text = 'oversized';
  assert.equal((await f.post(bad)).status, 413);
  assert.equal((await f.host.state({ conversationId: C1 })).circuitCount, 0);
  assert.equal((await f.post(f.envelope(C1))).status, 200);
  assert.equal(attempts, 1);
});

function mappingFixture() {
  const store = new ContinuationStore();
  const query = (conversationId = C1, accountId = A, thinking = 2) => ({ accountId, conversationId, model, thinking });
  const seed = (q = query(), remote = 'remote-one') => {
    const ticket = store.begin({ ...q, hostContext: { contents: [{ role: 'user', parts: [{ text: 'synthetic context' }] }] } });
    store.commit(ticket, { handle: { conversationId: remote, bytes: Buffer.from('opaque-secret') },
      assistant: { role: 'model', parts: [{ text: 'accepted' }] } });
  };
  return { store, query, seed, gemini: { getMapping: q => store.getMapping(q),
    requestContextCatchUp: (q, options) => store.markCatchUp(q, options),
    requestContextInitialization: (q, options) => store.markInitialization(q, options),
    clearContinuations: (q, options) => store.invalidate(q, options), revokePendingContinuations: () => store.revokePending() } };
}
test('state mapping requires saved binding and current CID and reports only that exact safe cursor', async t => {
  const m = mappingFixture(), f = await fixture(t, { gemini: m.gemini });
  assert.equal((await f.host.state({ conversationId: C1 })).mapping, null);
  await f.select(); m.seed(); m.seed(m.query(C2), 'remote-two'); m.seed(m.query(C1, B), 'remote-account-b');
  assert.equal((await f.host.state()).mapping, null);
  const { blockedReason, requiresSync, ...projected } = m.store.getMapping(m.query());
  assert.equal(blockedReason, null); assert.equal(requiresSync, false);
  assert.deepEqual((await f.host.state({ conversationId: C1 })).mapping, projected);
  assert.equal((await f.host.state({ conversationId: C2 })).mapping.geminiConversationId, 'remote-two');
  await f.select(C1, B);
  const switchedToB = (await f.host.state({ conversationId: C1 })).mapping;
  assert.equal(switchedToB.geminiConversationId, 'remote-account-b');
  assert.equal(switchedToB.syncPending, false);
  assert.equal(switchedToB.catchUpPending, true);
  await f.select(C1, A);
  const switchedBack = (await f.host.state({ conversationId: C1 })).mapping;
  assert.equal(switchedBack.geminiConversationId, 'remote-one');
  assert.equal(switchedBack.syncPending, false);
  assert.equal(switchedBack.catchUpPending, true);
  await f.host.mode({ enabled: true, conversationId: C1 });
  await f.host.mode({ enabled: false, conversationId: C1 });
  assert.equal((await f.host.state({ conversationId: C1 })).mapping.status, 'mapped');
  assert.ok(!JSON.stringify((await f.host.state({ conversationId: C1 })).mapping).includes('opaque-secret'));
});
test('switching away after quota rejection and back to a known mapping sends only the gap', async t => {
  const turns = [], store = new ContinuationStore();
  const gemini = createGemini({ stageContext: false, getAccessToken: async () => 'fixture', continuationStore: store,
    provider: { async runTurn(accountId, request, callback, options) {
      turns.push({ accountId, options });
      if (turns.length === 2) {
        throw Object.assign(new Error('Fixture quota denial'), { code: 'NATIVE_QUOTA_INSUFFICIENT',
          status: 429, quotaRejectedBeforeOutput: true });
      }
      return { model, resolvedModeCategory: 3, thinkingLevel: 2, attribution: 'Used 4 Neon High model',
        content: JSON.stringify({ role: 'assistant', content: 'accepted answer' }), calls: [],
        nativeEvidence: { wireEnded: true, modelCompleted: true, observedMode: 3, observedThinking: 2,
          upstreamHttpStatus: 200, grpcStatus: 0 },
        continuationHandle: { conversationId: options.continuation?.expectedConvId ?? `remote-${turns.length}`,
          bytes: Buffer.from('fixture') } };
    } } });
  const f = await fixture(t, { gemini });
  await f.select(); await f.host.mode({ enabled: true, conversationId: C1 });
  const payload = f.envelope(C1);
  payload.request.contents[0].parts[0].text = 'ORIGINAL OLD CONTEXT'.repeat(2000);
  const send = async () => {
    const response = await f.post(payload, 'generateContent');
    assert.equal(response.status, 200);
    payload.request.contents.push((await response.json()).response.candidates[0].content,
      { role: 'user', parts: [{ text: `New task ${turns.length}` }] });
    return f.host.state({ conversationId: C1 });
  };
  const first = await send();
  const denied = await f.post(payload, 'generateContent');
  assert.equal((await denied.json()).error.code, 'NATIVE_QUOTA_INSUFFICIENT');
  const afterDenial = await f.host.state({ conversationId: C1 });
  assert.deepEqual(afterDenial.mapping, first.mapping);
  assert.equal(afterDenial.circuitCount, 1);
  const switched = await f.select(C1, B);
  assert.equal(switched.mapping.status, 'unmapped');
  assert.equal(turns.length, 2);
  const fresh = await send();
  assert.equal(fresh.lastReply.session.mode, 'full');
  assert.equal(turns[2].accountId, B);
  assert.equal(turns[2].options.continuation, undefined);
  const existing = await f.select(C1, A);
  assert.equal(existing.mapping.syncPending, false);
  assert.equal(existing.mapping.catchUpPending, true);
  assert.equal(existing.mapping.geminiConversationId, first.mapping.geminiConversationId);
  assert.equal(turns.length, 3);
  assert.equal(existing.circuitCount, 0);
  await f.select(C1, A);
  const synced = await send();
  assert.equal(synced.lastReply.session.mode, 'continued');
  assert.equal(synced.lastReply.session.reason, 'account_catch_up');
  assert.equal(turns[3].options.continuation.expectedConvId, first.mapping.geminiConversationId);
  assert.match(turns[3].options.wireMessages[0].content, /New task 1.*New task 3/);
  assert.doesNotMatch(turns[3].options.wireMessages[0].content, /ORIGINAL OLD CONTEXT/);
  assert.ok(synced.lastReply.session.wireBytes < synced.lastReply.session.fullBytes / 10);
  assert.equal(synced.mapping.syncVersion, 1);
  assert.equal(synced.mapping.catchUpPending, undefined);
  assert.equal(synced.requestLog[0].reason, 'account_catch_up');
  assert.equal((await send()).lastReply.session.mode, 'continued');
  assert.equal(store.getMapping({ accountId: B, conversationId: C1 }).syncVersion, 1);
});
test('a failed account save rolls back the target account catch-up intent', async t => {
  const m = mappingFixture(), f = await fixture(t, { gemini: m.gemini });
  await f.select(); m.seed(); m.seed(m.query(C1, B), 'remote-account-b');
  const hostState = path.join(f.dataDir, 'host-state.json');
  await fs.rename(hostState, `${hostState}.backup`);
  await fs.mkdir(hostState);
  try {
    await assert.rejects(f.select(C1, B), { code: 'HOST_STORAGE_FAILED' });
    assert.equal((await f.host.state({ conversationId: C1 })).binding.accountId, A);
    assert.equal(m.store.getMapping(m.query(C1, B)).catchUpPending, undefined);
  } finally {
    await fs.rmdir(hostState);
    await fs.rename(`${hostState}.backup`, hostState);
  }
});
test('reset rejects stale snapshots and clears only exact mapping without generating', async t => {
  const m = mappingFixture(), f = await fixture(t, { gemini: m.gemini });
  await f.select(); m.seed(); m.seed(m.query(C2), 'remote-two'); m.seed(m.query(C1, B), 'remote-b');
  assert.equal(m.store.getMapping(m.query(C1, A, 1)).geminiConversationId, 'remote-one');
  assert.equal(typeof f.host.resetMapping, 'function');
  const snapshot = { ...m.query(), geminiConversationId: 'remote-one' };
  await assert.rejects(f.host.resetMapping({ ...snapshot, geminiConversationId: 'old-remote' }), { code: 'MAPPING_CHANGED', status: 409 });
  await f.select(C1, B);
  await assert.rejects(f.host.resetMapping(snapshot), { code: 'MAPPING_SELECTION_CHANGED', status: 409 });
  await f.select();
  const state = await f.host.resetMapping(snapshot);
  assert.equal(state.mapping.status, 'unmapped'); assert.equal(f.calls.length, 0);
  for (const q of [m.query(C2), m.query(C1, B)]) assert.equal(m.store.getMapping(q).status, 'mapped');
  assert.equal(m.store.getMapping(m.query(C1, A, 1)).status, 'unmapped');
  await assert.rejects(f.host.resetMapping(snapshot), { code: 'MAPPING_NOT_FOUND', status: 409 });
});
test('reset fails closed on busy or unknown current host and on malformed selection', async t => {
  const m = mappingFixture(), f = await fixture(t, { gemini: m.gemini });
  await f.select(); m.seed(); const snapshot = { ...m.query(), geminiConversationId: 'remote-one' };
  f.statuses.set(C1, 2); await assert.rejects(f.host.resetMapping(snapshot), { code: 'HOST_BUSY' });
  f.statuses.delete(C1); await assert.rejects(f.host.resetMapping(snapshot), { code: 'HOST_STATUS_UNKNOWN' });
  f.statuses.set(C1, 1);
  for (const change of [{ accountId: 'bad' }, { model: 'bad' }, { thinking: 3 }]) {
    await assert.rejects(f.host.resetMapping({ ...snapshot, ...change }), { code: 'INVALID_SELECTION' });
  }
  assert.equal(m.store.getMapping(m.query()).status, 'mapped');
});
test('mapping reset clears only current CID failure and leaves other CID blocked', async t => {
  const m = mappingFixture(), f = await fixture(t, { gemini: { ...m.gemini, generate: async () => { throw Error('failure'); } } });
  await f.select(); await f.host.mode({ enabled: true, conversationId: C1 });
  await f.post(f.envelope(C1)); await f.post(f.envelope(C2)); m.seed();
  const state = await f.host.resetMapping({ ...m.query(), geminiConversationId: 'remote-one' });
  assert.equal(state.circuitCount, 1); assert.equal(state.lastError, null);
  assert.deepEqual(state.otherFailures,[C2.slice(0,8)]);
  assert.equal((await f.post(f.envelope(C2))).status, 409);
  assert.equal((await f.post(f.envelope(C1))).status, 502);
});
test('reset refuses an active CID even if RPC reports idle and a default change revoked its ticket', async t => {
  let entered, release;
  const ready = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const m = mappingFixture(), f = await fixture(t, { gemini: { ...m.gemini, generate: async () => {
    entered(); await gate; return { model, response: { candidates: [] } };
  } } });
  await f.select(); m.seed(); await f.host.mode({ enabled: true, conversationId: C1 });
  const request = f.post(f.envelope(C1)); await ready;
  assert.equal((await f.host.state({ conversationId: C1 })).mapping.status, 'busy');
  try { await assert.rejects(f.host.resetMapping({ ...m.query(), geminiConversationId: 'remote-one' }), { code: 'HOST_BUSY' }); }
  finally { release(); await request; }
});
test('mapping conflict errors expose fixed Chinese messages and public 409 codes', () => {
  for (const code of ['MAPPING_SELECTION_CHANGED', 'MAPPING_CHANGED', 'MAPPING_NOT_FOUND']) {
    const safe = publicError({ code, status: 409, message: 'opaque-secret' });
    assert.equal(safe.status, 409); assert.equal(safe.body.error.code, code);
    assert.match(safe.body.error.message, /[\u4e00-\u9fff]/);
    assert.ok(!JSON.stringify(safe).includes('opaque-secret'));
  }
});

test('host failure never clears completed mappings; the provider owns uncertain cursor blocking', async t => {
  const cleared = [], m = mappingFixture(), f = await fixture(t, { gemini: { ...m.gemini,
    clearContinuations: (...args) => { cleared.push(args); m.gemini.clearContinuations(...args); },
    generate: async () => { throw Error('failure'); } } });
  await f.select(); m.seed(); m.seed(m.query(C1, B), 'remote-b');
  await f.host.mode({ enabled: true, conversationId: C1 });
  assert.equal((await f.post(f.envelope(C1))).status, 502);
  assert.deepEqual(cleared, []);
  assert.equal(m.store.getMapping(m.query()).status, 'mapped');
  assert.equal(m.store.getMapping(m.query(C1, B)).status, 'mapped');
  assert.equal(m.store.getMapping(m.query(C1, A, 1)).geminiConversationId, 'remote-one');
});
test('queued reset checks saved selection after an earlier account change completes', async t => {
  const m = mappingFixture(), f = await fixture(t, { gemini: m.gemini });
  await f.select(); m.seed(); m.seed(m.query(C1, B), 'remote-b');
  let entered, release;
  const ready = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
  f.accounts.getAccessToken = async () => { entered(); await gate; return 'fixture-token'; };
  const selecting = f.select(C1, B); await ready;
  const resetting = f.host.resetMapping({ ...m.query(), geminiConversationId: 'remote-one' });
  const rejected = assert.rejects(resetting, { code: 'MAPPING_SELECTION_CHANGED' });
  release(); await selecting; await rejected;
  assert.equal(m.store.getMapping(m.query()).status, 'mapped');
  assert.equal(m.store.getMapping(m.query(C1, B)).status, 'mapped');
});
test('host mapping preserves the same remote ID after long idle time without expiring it', async t => {
  let now = 0;
  const store = new ContinuationStore({ now: () => now });
  const q = { accountId: A, conversationId: C1, model, thinking: 2 };
  const ticket = store.begin({ ...q, hostContext: { contents: [{ role: 'user', parts: [{ text: 'synthetic' }] }] } });
  store.commit(ticket, { handle: { conversationId: 'idle-remote', bytes: Buffer.from('private') }, assistant: { role: 'model', parts: [{ text: 'ok' }] } });
  const f = await fixture(t, { gemini: { getMapping: query => store.getMapping(query),
    clearContinuations: query => store.invalidate(query) } });
  await f.select(); now = 9;
  assert.equal((await f.host.state({ conversationId: C1 })).mapping.status, 'mapped');
  now = 365 * 24 * 60 * 60 * 1000; const mapping = (await f.host.state({ conversationId: C1 })).mapping;
  assert.equal(mapping.status, 'mapped'); assert.equal(mapping.geminiConversationId, 'idle-remote');
  assert.equal(mapping.expiresAt, null); assert.equal(mapping.turns, 1);
  assert.equal((await f.host.resetMapping({ ...q, geminiConversationId: 'idle-remote' })).mapping.status, 'unmapped');
});

test('real host reset makes the next generation send complete context while another CID continues incrementally', async t => {
  const turns = [], gemini = createGemini({ stageContext: false, getAccessToken: async () => 'fixture', provider: { async runTurn(a, request, delta, options) {
    turns.push({ request, options });
    return { model, resolvedModeCategory: 3, thinkingLevel: 2, attribution: 'Used 4 Neon High model',
      content: JSON.stringify({ role: 'assistant', content: 'accepted answer' }), calls: [],
      nativeEvidence: { wireEnded: true, modelCompleted: true, observedMode: 3, observedThinking: 2,
        upstreamHttpStatus: 200, grpcStatus: 0 },
      continuationHandle: { conversationId: options.continuation?.expectedConvId ?? 'remote-' + turns.length,
        bytes: Buffer.from('synthetic-private-handle') } };
  } } });
  const f = await fixture(t, { gemini });
  await f.select(); await f.host.mode({ enabled: true, conversationId: C1 });
  const send = async body => {
    const response = await f.post(body, 'generateContent'); assert.equal(response.status, 200);
    const result = await response.json();
    body.request.contents.push(result.response.candidates[0].content, { role: 'user', parts: [{ text: 'next task' }] });
  };
  const one = f.envelope(C1), two = f.envelope(C2);
  one.request.systemInstruction = { parts: [{ text: 'COMPLETE SYNTHETIC PROJECT RULES' }] };
  two.request.systemInstruction = structuredClone(one.request.systemInstruction);
  await send(one); await send(two); await send(one);
  assert.equal(turns[2].options.continuation.expectedConvId, 'remote-1');
  const { mapping } = await f.host.state({ conversationId: C1 });
  await f.host.resetMapping(mapping);
  assert.equal(turns.length, 3);
  await send(one);
  assert.equal(turns[3].options.continuation, undefined); assert.equal(turns[3].options.wireMessages, undefined);
  assert.match(turns[3].request.messages[0].content, /COMPLETE SYNTHETIC PROJECT RULES/);
  assert.match(turns[3].request.messages[0].content, /accepted answer/);
  await send(two);
  assert.equal(turns[4].options.continuation.expectedConvId, 'remote-2');
  assert.doesNotMatch(turns[4].options.wireMessages[0].content, /COMPLETE SYNTHETIC PROJECT RULES/);
});

test('reset rejects a current not-fully-idle summary even when top-level status reports idle', async t => {
  const m = mappingFixture(), f = await fixture(t, { gemini: m.gemini });
  await f.select(); m.seed(); f.list.find(summary => summary.conversationId === C1).notFullyIdle = true;
  await assert.rejects(f.host.resetMapping({ ...m.query(), geminiConversationId: 'remote-one' }), { code: 'HOST_BUSY' });
  assert.equal(m.store.getMapping(m.query()).status, 'mapped');
});

test('reset captures the clicked remote ID before async work and rejects a mutated stale snapshot', async t => {
  const m = mappingFixture(), f = await fixture(t, { gemini: m.gemini });
  await f.select(); m.seed();
  const snapshot = { ...m.query(), geminiConversationId: 'stale-remote' };
  const resetting = f.host.resetMapping(snapshot);
  snapshot.geminiConversationId = 'remote-one';
  await assert.rejects(resetting, { code: 'MAPPING_CHANGED' });
  assert.equal(m.store.getMapping(m.query()).status, 'mapped');
});
test('mapping public projection fixes binding scope and omits private provider fields', async t => {
  const expiresAt = '2026-12-11T00:00:00.000Z';
  const f = await fixture(t, { gemini: { getMapping: () => ({ accountId: B, conversationId: C2,
    model: 'private-model', thinking: 4, status: 'mapped', geminiConversationId: 'remote-one',
    turns: 3, expiresAt, bytes: Buffer.from('private-token'), prefixHash: 'private-hash',
    history: 'private-history', prompt: 'private-prompt' }) } });
  await f.select();
  const mapping = (await f.host.state({ conversationId: C1 })).mapping;
  assert.deepEqual(mapping, { accountId: A, conversationId: C1, model, thinking: 2,
    status: 'mapped', geminiConversationId: 'remote-one', turns: 3, expiresAt, ...emptyProgress });
  assert.ok(!JSON.stringify(mapping).includes('private'));
});
test('mapping public projection validates status remote ID turns and ISO expiry', async t => {
  let raw;
  const f = await fixture(t, { gemini: { getMapping: () => raw } });
  await f.select();
  const empty = { accountId: A, conversationId: C1, model, thinking: 2, status: 'unmapped',
    geminiConversationId: null, turns: 0, expiresAt: null, ...emptyProgress };
  for (const value of [null, { status: 'invalid', geminiConversationId: 'private' },
    { status: 'mapped', geminiConversationId: 'x'.repeat(257) },
    { status: 'mapped', geminiConversationId: '' }, { status: 'mapped', geminiConversationId: { private: true } },
    { status: 'unmapped', geminiConversationId: 'old-remote', turns: 10, expiresAt: '2026-12-11T00:00:00.000Z' }]) {
    raw = value; assert.deepEqual((await f.host.state({ conversationId: C1 })).mapping, empty);
  }
  for (const turns of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '3']) {
    raw = { status: 'busy', geminiConversationId: 'remote-one', turns, expiresAt: 'not-a-date' };
    assert.deepEqual((await f.host.state({ conversationId: C1 })).mapping, { ...empty,
      status: 'busy', geminiConversationId: 'remote-one' });
  }
  for (const expiresAt of [4, {}, '2026-02-30T00:00:00.000Z', '2026-12-11', '2026-12-11T00:00:00.000Z private']) {
    raw = { status: 'mapped', geminiConversationId: 'remote-one', turns: 2, expiresAt };
    assert.deepEqual((await f.host.state({ conversationId: C1 })).mapping, { ...empty,
      status: 'mapped', geminiConversationId: 'remote-one', turns: 2 });
  }
});

test('sync queues only exact immutable mapping, idempotently and without generating or losing other scopes', async t => {
  const m = mappingFixture(), f = await fixture(t, { gemini: m.gemini });
  await f.select(); m.seed(); m.seed(m.query(C2), 'remote-two'); m.seed(m.query(C1, B), 'remote-b');
  assert.equal(typeof f.host.syncContext, 'function');
  const snapshot = { ...m.query(), geminiConversationId: 'remote-one' };
  await assert.rejects(f.host.syncContext({ ...snapshot, geminiConversationId: 'stale' }), { code: 'MAPPING_CHANGED' });
  await f.select(C1, B);
  await assert.rejects(f.host.syncContext(snapshot), { code: 'MAPPING_SELECTION_CHANGED' });
  const pendingB = m.store.getMapping(m.query(C1, B));
  assert.equal(pendingB.catchUpPending, true);
  await f.select();
  const before = m.store.getMapping(m.query());
  const first = await f.host.syncContext(snapshot), second = await f.host.syncContext(snapshot);
  assert.equal(first.mapping.syncPending, false);
  assert.equal(first.mapping.catchUpPending, true); assert.deepEqual(first.mapping, second.mapping);
  assert.equal(first.mapping.geminiConversationId, before.geminiConversationId);
  assert.equal(first.mapping.initializedAt, before.initializedAt); assert.equal(first.mapping.syncVersion, 1);
  assert.equal(f.calls.length, 0); assert.equal(m.store.getMapping(m.query(C2)).syncPending, false);
  assert.deepEqual(m.store.getMapping(m.query(C1, B)), pendingB);
  const stale = { ...snapshot, geminiConversationId: 'stale' }, syncing = f.host.syncContext(stale);
  stale.geminiConversationId = 'remote-one';
  await assert.rejects(syncing, { code: 'MAPPING_CHANGED' });
});
test('the sync button preserves the checkpoint and declines uncertain failures', async t => {
  const m = mappingFixture(), f = await fixture(t, { gemini: m.gemini });
  await f.select(); m.seed();
  const snapshot = { ...m.query(), geminiConversationId: 'remote-one' };
  m.store.block(snapshot, 'request_failed');
  await assert.rejects(f.host.syncContext(snapshot), { code: 'CONTEXT_SYNC_REQUIRED' });
  assert.equal(m.store.getMapping(snapshot).geminiConversationId, 'remote-one');
  assert.equal(m.store.getMapping(snapshot).catchUpPending, undefined);
  assert.equal(f.calls.length, 0);
});
test('sync fails closed on malformed, missing, busy, unknown and not-fully-idle mapping snapshots', async t => {
  const m = mappingFixture(), f = await fixture(t, { gemini: m.gemini });
  await f.select(); const snapshot = { ...m.query(), geminiConversationId: 'remote-one' };
  await assert.rejects(f.host.syncContext(snapshot), { code: 'MAPPING_NOT_FOUND' });
  m.seed();
  for (const change of [{ accountId: 'bad' }, { model: 'bad' }, { thinking: 3 }]) {
    await assert.rejects(f.host.syncContext({ ...snapshot, ...change }), { code: 'INVALID_SELECTION' });
  }
  for (const change of [{ conversationId: 'bad' }, { geminiConversationId: '' }]) await assert.rejects(f.host.syncContext({ ...snapshot, ...change }));
  f.statuses.set(C1, 2); await assert.rejects(f.host.syncContext(snapshot), { code: 'HOST_BUSY' });
  f.statuses.delete(C1); await assert.rejects(f.host.syncContext(snapshot), { code: 'HOST_STATUS_UNKNOWN' });
  f.statuses.set(C1, 1); f.list.find(s => s.conversationId === C1).notFullyIdle = true;
  await assert.rejects(f.host.syncContext(snapshot), { code: 'HOST_BUSY' });
  assert.equal(m.store.getMapping(m.query()).syncPending, false);
});
test('queued sync validates the selected binding after awaited account changes', async t => {
  const m = mappingFixture(), f = await fixture(t, { gemini: m.gemini }); await f.select(); m.seed();
  assert.equal(typeof f.host.syncContext, 'function');
  let release, entered; const ready = new Promise(r => { entered = r; }), gate = new Promise(r => { release = r; });
  f.accounts.getAccessToken = async () => { entered(); await gate; return 'fixture'; };
  const selecting = f.select(C1, B); await ready;
  const syncing = f.host.syncContext({ ...m.query(), geminiConversationId: 'remote-one' });
  const rejected = assert.rejects(syncing, { code: 'MAPPING_SELECTION_CHANGED' });
  release(); await selecting; await rejected; assert.equal(m.store.getMapping(m.query()).syncPending, false);
});
test('request state is scoped to the current actual active generation with immutable model and admission time', async t => {
  let release, entered; const ready = new Promise(r => { entered = r; }), gate = new Promise(r => { release = r; });
  let now = Date.parse('2026-12-11T00:00:00.000Z');
  const f = await fixture(t, { host: { now: () => now }, gemini: { generate: async () => {
    entered(); await gate; return { model, response: { candidates: [] } };
  } } });
  await f.select(); await f.host.mode({ enabled: true, conversationId: C1 });
  const idle = { status: 'idle', startedAt: null, model: null };
  assert.deepEqual((await f.host.state({ conversationId: C1 })).request, idle);
  const request = f.post(f.envelope(C1)); await ready; now += 5000;
  try {
    assert.deepEqual((await f.host.state({ conversationId: C1 })).request,
      { status: 'running', startedAt: '2026-12-11T00:00:00.000Z', model });
    assert.deepEqual((await f.host.state({ conversationId: C2 })).request, idle);
    assert.deepEqual((await f.host.state()).request, idle);
    f.statuses.delete(C2);
    assert.deepEqual((await f.host.state({ conversationId: C2 })).request, idle);
    await assert.rejects(f.host.syncContext({ accountId: A, conversationId: C1, model, thinking: 2,
      geminiConversationId: 'remote' }), { code: 'HOST_BUSY' });
  } finally { release(); await request; }
  assert.deepEqual((await f.host.state({ conversationId: C1 })).request, idle);
});
test('mapping statistics are explicitly projected and validated even after expiry', async t => {
  let raw;
  const f = await fixture(t, { gemini: { getMapping: () => raw } }); await f.select();
  const at = '2026-12-11T00:00:00.000Z';
  raw = { status: 'unmapped', syncVersion: 3, initializedAt: at, lastSyncedAt: at,
    lastIncrementalAt: at, syncedMessageCount: 15, syncPending: true, privateStats: 'private-token' };
  const mapping = (await f.host.state({ conversationId: C1 })).mapping;
  assert.equal(mapping.status, 'unmapped'); assert.equal(mapping.syncVersion, 3); assert.equal(mapping.initializedAt, at);
  assert.equal(mapping.lastSyncedAt, at); assert.equal(mapping.lastIncrementalAt, at);
  assert.equal(mapping.syncedMessageCount, 15); assert.equal(mapping.syncPending, false);
  assert.ok(!JSON.stringify(mapping).includes('private'));
  raw = { status: 'mapped', geminiConversationId: 'remote', syncVersion: -1,
    initializedAt: '2026-02-30T00:00:00.000Z', lastSyncedAt: { secret: 'private' },
    lastIncrementalAt: '2026-12-11', syncedMessageCount: 1.5, syncPending: 'true' };
  const invalid = (await f.host.state({ conversationId: C1 })).mapping;
  assert.equal(invalid.syncVersion, 0); assert.equal(invalid.syncedMessageCount, 0); assert.equal(invalid.syncPending, false);
  for (const key of ['initializedAt', 'lastSyncedAt', 'lastIncrementalAt']) assert.equal(invalid[key], null);
});
test('media progress exposes a validated last request ID without granting mapping actions', async t => {
  let raw = { status: 'unmapped', syncVersion: 1, initializedAt: '2026-12-11T00:00:00.000Z',
    lastSyncedAt: '2026-12-11T00:00:00.000Z', syncedMessageCount: 218,
    lastGeminiConversationId: 'verified-media-remote', nonReusableReason: 'media',
    handle: { bytes: 'private-handle' } };
  const f = await fixture(t, { gemini: { getMapping: () => raw } }); await f.select();
  const mapping = (await f.host.state({ conversationId: C1 })).mapping;
  assert.equal(mapping.lastGeminiConversationId, 'verified-media-remote');
  assert.equal(mapping.nonReusableReason, 'media');
  assert.equal(mapping.geminiConversationId, null); assert.equal(mapping.status, 'unmapped');
  assert.equal(mapping.syncedMessageCount, 218); assert.equal(mapping.syncPending, false);
  assert.ok(!JSON.stringify(mapping).includes('private-handle'));
  await assert.rejects(f.host.syncContext({ accountId: A, conversationId: C1, model, thinking: 2,
    geminiConversationId: 'verified-media-remote' }), { code: 'MAPPING_NOT_FOUND' });
  raw = { ...raw, lastGeminiConversationId: 'x'.repeat(257) };
  assert.equal((await f.host.state({ conversationId: C1 })).mapping.lastGeminiConversationId, null);
  raw = { ...raw, nonReusableReason: 'private-reason', lastGeminiConversationId: 'private-id' };
  const unknown = (await f.host.state({ conversationId: C1 })).mapping;
  assert.ok(!JSON.stringify(unknown).includes('private'));
});
test('account reauthorization retains its mapping while explicit account removal purges only that account', async t => {
  const m = mappingFixture(), f = await fixture(t, { gemini: m.gemini });
  await f.select(); m.seed();
  await f.host.resetMapping({ ...m.query(), geminiConversationId: 'remote-one' });
  assert.equal(m.store.getMapping(m.query()).syncVersion, 1);
  m.seed(); m.seed(m.query(C1, B), 'remote-b');
  const retained = m.store.getMapping(m.query());
  await f.host.startLogin({ replaceAccountId: A });
  assert.equal(m.store.getMapping(m.query()).syncVersion, retained.syncVersion);
  assert.equal(m.store.getMapping(m.query()).geminiConversationId, retained.geminiConversationId);
  assert.equal(m.store.getMapping(m.query(C1, B)).syncVersion, 1);
  await f.host.cancelLogin({ loginId: 'login' });
  await f.host.remove({ accountId: A });
  assert.equal(m.store.getMapping(m.query()).syncVersion, 0);
  assert.equal(m.store.getMapping(m.query(C1, B)).syncVersion, 1);
  await f.host.close();
  assert.equal(m.store.getMapping(m.query(C1, B)).syncVersion, 1);
  assert.equal(m.store.getMapping(m.query(C1, B)).geminiConversationId, 'remote-b');
});
test('resynced reply mode and manual sync reason pass the safe session projection', async t => {
  const f = await fixture(t, { gemini: { generate: async () => ({ model, response: { candidates: [] },
    session: { mode: 'resynced', reason: 'manual_sync', reusable: true, fullBytes: 1500, wireBytes: 1700, private: 'secret' } }) } });
  await f.select(); await f.host.mode({ enabled: true, conversationId: C1 }); await f.post(f.envelope(C1));
  assert.deepEqual((await f.host.state({ conversationId: C1 })).lastReply.session,
    { mode: 'resynced', reason: 'manual_sync', reusable: true, fullBytes: 1500, wireBytes: 1700 });
});

test('JSON parser reason survives in safe failure status while blocked retry makes no new generation', async t => {
  let calls = 0;
  const f = await fixture(t, { gemini: { async generate() {
    calls++;
    throw Object.assign(Error('private-reply-content'), { code: 'INVALID_TOOL_JSON',
      nativeEvidence: { toolProtocolReason: 'invalid_escape', upstreamMessage: 'private-reply-content' } });
  } } });
  await f.select(); await f.host.mode({ enabled: true, conversationId: C1 });
  const response = await f.post(f.envelope(C1)); assert.equal(response.status, 502);
  assert.equal((await response.json()).error.toolProtocolReason, 'invalid_escape');
  const state = await f.host.state({ conversationId: C1 });
  assert.equal(state.lastError.toolProtocolReason, 'invalid_escape');
  assert.ok(!JSON.stringify(state).includes('private-reply-content'));
  const retry = await f.post(f.envelope(C1));
  assert.equal(retry.status, 409);
  const blocked = (await retry.json()).error;
  assert.equal(blocked.causeCode, 'INVALID_TOOL_JSON');
  assert.equal(blocked.toolProtocolReason, 'invalid_escape');
  assert.equal(calls, 1);
});

test('allow retry never discards completed session mappings or authorizes a new full request', async t => {
  const removed = [], f = await fixture(t, { gemini: { clearContinuations: (...args) => removed.push(args) } });
  await f.select();
  await f.host.retry({ conversationId: C1 });
  assert.deepEqual(removed, []);
});

test('retry does not report success or clear the circuit when first initialization has no checkpoint', async t => {
  const f = await fixture(t, { gemini: {
    getMapping: () => ({ status: 'blocked', blockedReason: 'request_failed', geminiConversationId: null }),
    async generate() { throw Object.assign(Error('aborted'), { code: 'NATIVE_TURN_ABORTED' }); },
  } });
  await f.select();
  await f.host.mode({ enabled: true, conversationId: C1 });
  await f.post(f.envelope(C1));
  await assert.rejects(f.host.retry({ conversationId: C1 }), { code: 'CONTEXT_SYNC_REQUIRED' });
  assert.equal((await f.host.state({ conversationId: C1 })).lastError.code, 'NATIVE_TURN_ABORTED');
  const response = await f.post(f.envelope(C1));
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.causeCode, 'NATIVE_TURN_ABORTED');
});

test('manual context check is scoped to the saved mapping and logged without advancing progress', async t => {
  const queries = [];
  const f = await fixture(t, { gemini: {
    getMapping: () => ({ status: 'mapped', canCheckContext: true, geminiConversationId: 'receipt-remote', syncVersion: 2 }),
    async checkContext({ onRequestMetrics, signal, ...scope }) {
      queries.push(scope);
      assert.equal(signal.aborted, false);
      onRequestMetrics({ mode: 'context_check', reason: 'receipt_check', providerAttempts: 1, sentPromptBytes: 152 });
    },
  } });
  await f.select();
  const input = { accountId: A, conversationId: C1, model, thinking: 2, geminiConversationId: 'receipt-remote' };
  await assert.rejects(f.host.checkContext({ ...input, geminiConversationId: 'different' }), { code: 'MAPPING_CHANGED' });
  assert.equal(queries.length, 0);
  const state = await f.host.checkContext(input);
  assert.deepEqual(queries, [{ accountId: A, conversationId: C1, model, thinking: 2, connectionMode: 'standard' }]);
  assert.equal(state.mapping.syncVersion, 2);
  assert.equal(state.requestLog[0].mode, 'context_check');
  assert.equal(state.requestLog[0].sentPromptBytes, 152);
});

test('receipt checks report their own failures and leave generation circuits untouched', async t => {
  let shouldTimeout = true, shouldFailGeneration = false, sends = 0;
  const f = await fixture(t, { gemini: {
    getMapping: () => ({ status: 'mapped', canCheckContext: true, geminiConversationId: 'fixture-remote' }),
    async checkContext({ onRequestMetrics }) {
      onRequestMetrics({ mode: 'context_check', reason: 'receipt_check', providerAttempts: 1, sentPromptBytes: 152 });
      if (shouldTimeout) throw Object.assign(new Error('Unconfirmed receipt'), {
        code: 'CONTEXT_CHECK_FAILED', status: 409, causeCode: 'NATIVE_TURN_TIMEOUT',
      });
    },
    async generate() {
      sends++;
      if (shouldFailGeneration) throw Object.assign(new Error('Fixture failure'), { code: 'NATIVE_TURN_ABORTED', status: 499 });
      return { model, response: { candidates: [{ content: { parts: [{ text: 'fixture success' }] } }] } };
    },
  } });
  await f.select(); await f.host.mode({ enabled: true, conversationId: C1 });
  const input = { accountId: A, conversationId: C1, model, thinking: 2, geminiConversationId: 'fixture-remote' };
  await assert.rejects(f.host.checkContext(input), { code: 'CONTEXT_CHECK_FAILED' });
  const state = await f.host.state({ conversationId: C1 });
  assert.equal(state.lastError, null);
  assert.equal(state.circuitCount, 0);
  assert.equal(state.requestLog[0].causeCode, 'NATIVE_TURN_TIMEOUT');
  assert.equal((await f.post(f.envelope(C1))).status, 200);
  shouldFailGeneration = true;
  assert.equal((await f.post(f.envelope(C1))).status, 502);
  await assert.rejects(f.host.checkContext(input), { code: 'CONTEXT_CHECK_FAILED' });
  shouldTimeout = false;
  await f.host.checkContext(input);
  const blocked = await f.post(f.envelope(C1));
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).error.causeCode, 'NATIVE_TURN_ABORTED');
  assert.equal(sends, 2);
});

test('shutdown restores routing and releases ownership even if checkpoint flush fails', async t => {
  let fail = false, closed = 0;
  const f = await fixture(t, { accounts: { async close() { closed++; } },
    gemini: { async flushContinuations() {
      if (fail) throw Object.assign(Error('private-disk-error'), { code: 'CONTINUATION_STORAGE_FAILED' });
    } } });
  await f.select(); await f.host.mode({ enabled: true, conversationId: C1 }); fail = true;
  const result = await f.host.close();
  assert.equal(result.restoreStatus, 'restored');
  assert.equal(result.storageStatus, 'failed');
  assert.equal(f.routes.at(-1), nativeUrl);
  assert.equal(closed, 1);
  await assert.rejects(fs.access(path.join(f.dataDir, 'owner.lock')), { code: 'ENOENT' });
});

test('known blocked mapping remains visible and explicit reset is available with exact scope', async t => {
  let queued = 0, reset = 0, flushes = 0;
  const gemini = { getMapping: () => ({ status: 'blocked', geminiConversationId: 'blocked-remote',
    requiresSync: true, blockedReason: 'request_failed', syncVersion: 1,
    initializedAt: '2026-12-11T00:00:00.000Z', lastSyncedAt: '2026-12-11T00:00:00.000Z' }),
    requestContextCatchUp() { queued++; throw Object.assign(new Error(), { code: 'CONTEXT_SYNC_REQUIRED' }); },
    clearContinuations() { reset++; }, async flushContinuations() { flushes++; } };
  const f = await fixture(t, { gemini }); await f.select();
  const before = (await f.host.state({ conversationId: C1 })).mapping;
  assert.equal(before.status, 'blocked'); assert.equal(before.requiresSync, true);
  const exact = { accountId: A, conversationId: C1, model, thinking: 2, geminiConversationId: 'blocked-remote' };
  await assert.rejects(f.host.syncContext(exact), { code: 'CONTEXT_SYNC_REQUIRED' }); assert.equal(queued, 1);
  await f.host.resetMapping(exact); assert.equal(reset, 1);
  assert.equal(flushes, 1);
});

test('per-request diagnostics expose measured sizes and timing without retaining prompts or other account history', async t => {
  let now = 1000;
  const f = await fixture(t, { host: { now: () => now }, gemini: { async generate(accountId, request, options) {
    options.onRequestMetrics({ mode: 'continued', reason: 'matched_history', fullPromptBytes: 1200000,
      sentPromptBytes: 1433, historyMessages: 235, newMessages: 1, historyImages: 1, newImages: 0,
      uploadedImageBytes: 0, providerAttempts: 1, actualWireBytes: 3900, firstResponseMs: 800,
      responseBytes: 70, modelCompleted: true, wireEnded: true, prompt: 'PRIVATE_PROMPT', handle: 'PRIVATE_HANDLE' });
    now = 3500;
    return { model, response: { candidates: [] },
      session: { mode: 'continued', reason: 'matched_history', reusable: true, fullBytes: 1200000, wireBytes: 1433 } };
  } } });
  await f.select(); await f.host.mode({ enabled: true, conversationId: C1 });
  assert.equal((await f.post(f.envelope(C1))).status, 200);
  const state = await f.host.state({ conversationId: C1 });
  assert.equal(state.requestLog.length, 1);
  const record = state.requestLog[0];
  assert.equal(record.status, 'succeeded'); assert.equal(record.sentPromptBytes, 1433);
  assert.equal(record.mode, 'continued'); assert.equal(record.actualWireBytes, 3900);
  assert.equal(record.totalMs, 2500); assert.equal(record.providerAttempts, 1);
  assert.equal(record.newImages, 0); assert.equal(record.firstResponseMs, 800);
  assert.ok(!JSON.stringify(state.requestLog).includes('PRIVATE'));
  assert.deepEqual((await f.host.state({ conversationId: C2 })).requestLog, []);
  await f.select(C1, B);
  assert.deepEqual((await f.host.state({ conversationId: C1 })).requestLog, []);
});

test('blocked before provider is visible as a no-send request record', async t => {
  const f = await fixture(t, { gemini: { async generate() { throw Object.assign(Error('blocked'), { code: 'CONTEXT_SYNC_REQUIRED' }); } } });
  await f.select(); await f.host.mode({ enabled: true, conversationId: C1 });
  assert.equal((await f.post(f.envelope(C1))).status, 502);
  const entry = (await f.host.state({ conversationId: C1 })).requestLog[0];
  assert.equal(entry.status, 'blocked'); assert.equal(entry.providerAttempts, 0);
  assert.equal(entry.sentPromptBytes, null); assert.equal(entry.code, 'CONTEXT_SYNC_REQUIRED');
});
test('real host queues the same incremental policy as direct send and never sends a snapshot for an existing mapping', async t => {
  let now = 100;
  const turns = [], store = new ContinuationStore({ now: () => now });
  const gemini = createGemini({ stageContext: false, getAccessToken: async () => 'fixture', continuationStore: store,
    provider: { async runTurn(accountId, request, delta, options) {
      turns.push({ request, options });
      return { model, resolvedModeCategory: 3, thinkingLevel: 2, attribution: 'Used 4 Neon High model',
        content: JSON.stringify({ role: 'assistant', content: 'accepted answer' }), calls: [],
        nativeEvidence: { wireEnded: true, modelCompleted: true, observedMode: 3, observedThinking: 2,
          upstreamHttpStatus: 200, grpcStatus: 0 },
        continuationHandle: { conversationId: options.continuation?.expectedConvId ?? 'remote-' + turns.length,
          bytes: Buffer.from('synthetic-private-handle') } };
    } } });
  const f = await fixture(t, { gemini }); await f.select(); await f.host.mode({ enabled: true, conversationId: C1 });
  const body = f.envelope(C1);
  body.request.systemInstruction = { parts: [{ text: 'ORIGINAL COMPLETE RULES' }] };
  body.request.contents[0].parts[0].text = 'Original confirmed message.';
  const send = async () => {
    const response = await f.post(body, 'generateContent'); assert.equal(response.status, 200);
    const result = await response.json();
    body.request.contents.push(result.response.candidates[0].content, { role: 'user', parts: [{ text: 'Latest task ' + turns.length }] });
    return (await f.host.state({ conversationId: C1 })).mapping;
  };
  const first = await send(); assert.equal(first.syncVersion, 1); assert.equal(first.syncedMessageCount, 1);
  now = 200; const incremental = await send();
  assert.equal(incremental.syncVersion, 1); assert.equal(incremental.lastIncrementalAt, new Date(200).toISOString());
  now = 300;
  await f.host.syncContext(incremental); await f.host.syncContext(incremental); assert.equal(turns.length, 2);
  body.request.systemInstruction.parts.push({ text: 'LATEST RULES AT ACTUAL SEND' });
  const synced = await send();
  assert.equal(turns[2].options.continuation.expectedConvId, first.geminiConversationId);
  assert.match(turns[2].options.wireMessages[0].content, /HOST_CONTEXT_DELTA.*LATEST RULES AT ACTUAL SEND/s);
  assert.doesNotMatch(turns[2].options.wireMessages[0].content, /Original confirmed message/);
  assert.equal(synced.syncVersion, 1); assert.equal(synced.initializedAt, new Date(100).toISOString());
  assert.equal(synced.lastIncrementalAt, new Date(300).toISOString()); assert.equal(synced.syncedMessageCount, 5);
  assert.equal(synced.syncPending, false);
  assert.equal((await f.host.state({ conversationId: C1 })).lastReply.session.mode, 'continued');
  now = 400; const continued = await send();
  assert.equal(turns[3].options.continuation.expectedConvId, first.geminiConversationId);
  assert.match(turns[3].options.wireMessages[0].content, /HOST_CONTEXT_DELTA/);
  assert.doesNotMatch(turns[3].options.wireMessages[0].content, /LATEST RULES/);
  assert.equal(continued.syncVersion, 1); assert.equal(continued.syncedMessageCount, 7);
  assert.equal(continued.lastSyncedAt, new Date(400).toISOString());
  await f.host.syncContext(continued);
  body.request.contents[0].parts[0].text = 'Edited confirmed message.';
  const blocked = await f.post(body, 'generateContent');
  assert.equal((await blocked.json()).error.code, 'CONTEXT_SYNC_REQUIRED');
  assert.equal(turns.length, 4);
  const blockedState = await f.host.state({ conversationId: C1 });
  assert.equal(blockedState.mapping.geminiConversationId, continued.geminiConversationId);
  assert.equal(blockedState.mapping.syncedMessageCount, 7);
  body.request.contents[0].parts[0].text = 'Original confirmed message.';
  await assert.rejects(f.host.initializeContext(continued), { code: 'INVALID_REQUEST' });
  await assert.rejects(f.host.initializeContext({ ...continued, geminiConversationId: 'wrong', confirmed: true }), { code: 'MAPPING_CHANGED' });
  const chosen = await f.host.initializeContext({ ...continued, confirmed: true });
  assert.equal(chosen.mapping.initializePending, true);
  assert.equal(chosen.mapping.syncedMessageCount, 7);
  assert.equal(turns.length, 4);
  const reset = await send();
  assert.equal(turns[4].options.continuation, undefined);
  assert.match(turns[4].request.messages[0].content, /Original confirmed message/);
  assert.equal((await f.host.state({ conversationId: C1 })).lastReply.session.reason, 'manual_sync');
  assert.equal(reset.initializePending, undefined);
  assert.equal(reset.geminiConversationId, 'remote-5');
  assert.equal(reset.syncVersion, 2);
  await send();
  assert.equal(turns[5].options.continuation.expectedConvId, reset.geminiConversationId);
});

test('receipt failure has the same recovery in HTTP, state and retry enforcement', async t => {
  let calls = 0;
  const f = await fixture(t, { gemini: {
    getMapping: () => ({ status: 'blocked', blockedReason: 'request_failed', contextCheckKind: 'receipt',
      geminiConversationId: 'remote', canCheckContext: true, syncedMessageCount: 12 }),
    async generate() { calls++; throw Object.assign(Error(), { code: 'INVALID_TOOL_JSON',
      nativeEvidence: { toolProtocolReason: 'invalid_syntax' } }); },
  } });
  await f.select(); await f.host.mode({ enabled: true, conversationId: C1 });
  assert.equal((await f.post(f.envelope(C1))).status, 502);
  const response = await f.post(f.envelope(C1));
  assert.equal(response.status, 409);
  const { error } = await response.json();
  assert.equal(error.causeCode, 'INVALID_TOOL_JSON');
  assert.equal(error.toolProtocolReason, 'invalid_syntax');
  assert.match(error.message, /校验并允许重试/);
  assert.doesNotMatch(error.message, /初始化远端上下文/);
  assert.equal(error.recovery, 'verify');
  for (const input of [{conversationId:C1}, {}]) {
    await assert.rejects(f.host.retry(input), {code:'CONTEXT_SYNC_REQUIRED'});
  }
  const state = await f.host.state({ conversationId: C1 });
  assert.equal(state.recovery, error.recovery);
  assert.equal(state.mapping.syncedMessageCount, 12);
  assert.equal(state.circuitCount, 1);
  assert.equal(calls, 1);
});

test('verified recovery releases only the requested circuit and rejects stale account selection', async t => {
  const restored = new Set();
  const f = await fixture(t, { gemini: {
    getMapping: ({conversationId}) => ({ status: restored.has(conversationId) ? 'mapped' : 'blocked',
      blockedReason:'request_failed', contextCheckKind:'receipt', geminiConversationId:conversationId, canCheckContext:true }),
    async generate() { throw Object.assign(Error(), {code:'INVALID_TOOL_JSON'}); },
    async checkContext({conversationId,recover}) { if (recover) restored.add(conversationId); },
  } });
  await f.select(); await f.host.mode({enabled:true,conversationId:C1});
  for (const id of [C1,C2]) assert.equal((await f.post(f.envelope(id))).status,502);
  const q={accountId:A,conversationId:C1,model,thinking:2,geminiConversationId:C1,recover:true};
  await assert.rejects(f.host.checkContext({...q,accountId:B}),{code:'MAPPING_SELECTION_CHANGED'});
  await assert.rejects(f.host.checkContext({...q,geminiConversationId:C2}),{code:'MAPPING_CHANGED'});
  assert.equal((await f.host.checkContext({...q,recover:false})).circuitCount,2);
  assert.equal((await f.host.checkContext(q)).circuitCount,1);
  assert.equal((await f.post(f.envelope(C2))).status,409);
  assert.deepEqual([...restored],[C1]);
});

test('restart retry rolls back when storage rejects the update', async t => {
  let status='blocked';
  const f=await fixture(t,{gemini:{
    getMapping:()=>({status,blockedReason:'request_failed',canRetry:true,geminiConversationId:'r'}),
    retryContinuations(){status='mapped';return ()=>{status='blocked';};},
    async flushContinuations(){throw Object.assign(Error(),{code:'CONTINUATION_STORAGE_FAILED'});}
  }});
  await f.select();
  await assert.rejects(f.host.retry({conversationId:C1}),{code:'CONTINUATION_STORAGE_FAILED'});
  assert.equal(status,'blocked');
});

test('new conversation reports global blockers and unlocks on the next idle poll', async t => {
  const f = await fixture(t);
  f.list[1].status = 2;
  const blocked = await f.host.state();
  assert.equal(blocked.host.canSwitch, false);
  assert.deepEqual(blocked.host.busySessions, [C2.slice(0, 8)]);
  f.list[1].status = 1;
  f.list[1].notFullyIdle = true;
  assert.equal((await f.host.state()).host.status, 'busy');
  f.list[1].notFullyIdle = false;
  const idle = await f.host.state();
  assert.equal(idle.host.canSwitch, true);
  assert.equal(idle.host.busySessions, undefined);
  assert.deepEqual(f.cancelCalls, []);
});

test('successful replies stay with their conversation and clear only its reminder', async t => {
  const f=await fixture(t);
  await f.select(); await f.host.mode({enabled:true, conversationId:C1});
  assert.equal((await f.post(f.envelope(C1))).status,200);
  assert.equal((await f.host.state({conversationId:C1})).lastReply.conversationId,C1);
  assert.equal((await f.host.state({conversationId:C2})).lastReply,null);
  assert.equal((await f.host.state()).lastReply,null);
});

test('route renewal uses idle checks and fresh traffic, never sends a model request',async t=>{
  let time=1000,tick;
  const f=await fixture(t,{host:{now:()=>time, scheduleRouteCheck:fn=>{tick=fn;return ()=>{};},
    fetchImpl:async()=>Response.json({models:{fixture:{displayName:'Fixture'}}})}});
  await f.select();
  const state=async()=> (await f.host.state()).host.route;
  await f.host.mode({enabled:true});
  assert.equal(await state(),'pending');
  await f.post({},'fetchAvailableModels');
  assert.equal(await state(),'observed');
  time+=121000;
  f.list[0].notFullyIdle=true;
  await tick();
  assert.equal(f.routes.length,2);
  assert.equal(await state(),'stale');
  f.list[0].notFullyIdle=false;
  await tick();
  assert.equal(f.routes.length,3);
  assert.equal(f.routes[2],f.host.proxyUrl);
  assert.equal(await state(),'pending');
  time+=31000;await tick();await tick();
  assert.equal(await state(),'unconfirmed');
  assert.equal(f.routes.length,3);
  await f.host.mode({enabled:true,renew:true});
  await f.post({},'loadCodeAssist');
  assert.equal(await state(),'observed');
  time+=121000;
  f.rpc.setEndpoint=async url=>{f.routes.push(url);throw Error('RPC');};
  await tick();await tick();
  assert.equal(await state(),'failed');
  assert.equal(f.routes.length,5);
  f.rpc.setEndpoint=async url=>f.routes.push(url);
  await f.host.mode({enabled:false});
  await tick();
  assert.equal(await state(),'off');
  assert.equal(f.routes.at(-1),nativeUrl);
  assert.equal(f.calls.length,0);
  assert.deepEqual(f.cancelCalls,[]);
});

test('late traffic is visible but never silently resumes a paused route monitor', async t=>{
  let time=0,tick;
  const f=await fixture(t,{host:{now:()=>time,scheduleRouteCheck:fn=>{tick=fn;return ()=>{};}}});
  await f.select(); await f.host.mode({enabled:true});
  time=31000;
  assert.equal((await f.host.state()).host.route,'unconfirmed');
  assert.equal((await f.post(f.envelope(C1))).status,200);
  const {host}=await f.host.state();
  assert.equal(host.route,'paused');
  assert.equal(host.routeLastSeen,31000);
  time+=130000;await tick();
  assert.equal(f.routes.length,2);
  assert.equal((await f.host.state()).host.route,'unconfirmed');
  await f.host.mode({enabled:true,renew:true});
  assert.equal((await f.host.state()).host.route,'pending');
});

test('automatic and manual renewal reject missing accounts and leave the original route untouched', async t=>{
  let time=0,tick;
  const f=await fixture(t,{host:{now:()=>time,scheduleRouteCheck:fn=>{tick=fn;return ()=>{};}}});
  await f.select();await f.host.mode({enabled:true});
  await f.post(f.envelope(C1));
  await f.host.remove({accountId:A});
  time=130000;await tick();
  assert.equal(f.routes.length,2);
  await assert.rejects(f.host.mode({enabled:true,renew:true}),{code:'BINDING_REQUIRED'});
  assert.equal(f.routes.length,2);
});

test('route monitor skips in-flight work, stops on close, and cannot reactivate when off',async t=>{
  let tick, time=0, finish, entered, stopped=false;
  const ready=new Promise(resolve=>entered=resolve);
  const f=await fixture(t,{host:{now:()=>time,scheduleRouteCheck:fn=>{tick=fn;return ()=>{stopped=true;};}},
    gemini:{async generate(){entered();await new Promise(resolve=>finish=resolve);
      return {model,response:{candidates:[{content:{parts:[{text:'done'}]}}]}};}}});
  await f.select();await f.host.mode({enabled:true});
  const turn=f.post(f.envelope(C1));await ready;time=130000;
  await tick();assert.equal(f.routes.length,2);
  await assert.rejects(f.host.mode({enabled:true,renew:true}),{code:'HOST_BUSY'});
  finish();assert.equal((await turn).status,200);
  await f.host.mode({enabled:false});
  await assert.rejects(f.host.mode({enabled:true,renew:true}),{code:'MODE_DISABLED'});
  await f.host.close();await tick();assert.equal(stopped,true);
  assert.equal(f.routes.at(-1),nativeUrl);
});

test('traffic during the idle check suppresses a redundant switch and concurrent timers coalesce',async t=>{
  let time=0,tick,release,entered,checks=0;
  const ready=new Promise(r=>entered=r);
  const f=await fixture(t,{host:{now:()=>time,scheduleRouteCheck:fn=>{tick=fn;return ()=>{};},fetchImpl:async()=>Response.json({models:{fixture:{displayName:'Fixture'}}})}});
  await f.select();await f.host.mode({enabled:true});await f.post({},'loadCodeAssist');
  f.rpc.list=async()=>{checks++;entered();await new Promise(r=>release=r);return f.list;};
  time=130000;
  const first=tick();await ready;await tick();
  const meta=await f.post({},'fetchAvailableModels');assert.equal(meta.status,200);
  release();await first;
  assert.equal(checks,1);
  assert.equal(f.routes.length,2);
  assert.equal(f.calls.length,0);
});

test('a concurrent close during idle validation never re-enables a retiring proxy',async t=>{
  let tick,time=0,entered,release;
  const ready=new Promise(resolve=>entered=resolve);
  const f=await fixture(t,{host:{now:()=>time,scheduleRouteCheck:fn=>{tick=fn;return ()=>{};}}});
  await f.select();await f.host.mode({enabled:true});
  await f.post(f.envelope(C1));time+=130000;
  f.rpc.list=async()=>{entered();await new Promise(r=>release=r);return f.list;};
  const renewal=tick();await ready;
  const closing=f.host.close();release();await renewal;await closing;
  assert.deepEqual(f.routes,[nativeUrl,f.host.proxyUrl,nativeUrl]);
});

test('unavailable host status stops background reconnect and does not trigger chat, retries or mapping resets',async t=>{
  let time=0,tick,clears=0;
  const f=await fixture(t,{gemini:{clearContinuations(){clears++;}},host:{
    now:()=>time,scheduleRouteCheck:fn=>{tick=fn;return ()=>{};},fetchImpl:async()=>Response.json({models:{fixture:{displayName:'Fixture'}}})}});
  await f.select();await f.host.mode({enabled:true});await f.post({},'fetchAvailableModels');
  time=130000;f.statuses.set(C2,0);
  await tick();f.statuses.set(C2,1);await tick();
  assert.equal((await f.host.state()).host.route,'failed');
  assert.equal(f.routes.length,2);
  assert.equal(clears,0);
  assert.equal(f.calls.length,0);
});

test('preflight waits for actual local traffic, skips native mode and never sends a prompt',async t=>{
  const f=await fixture(t,{host:{fetchImpl:async()=>Response.json({models:{fixture:{displayName:'Fixture'}}})}});
  const start=()=>f.host.preflight({conversationId:C1,invocationNum:0});
  assert.equal(await start(),true);
  await f.select();await f.host.mode({enabled:true});
  f.list[0].status=2;
  f.rpc.setEndpoint=async url=>{
    f.routes.push(url);
    if(url===f.host.proxyUrl)setTimeout(()=>f.post({},'loadCodeAssist'),15);
  };
  assert.equal(await start(),true);
  assert.equal(f.routes.length,3);
  assert.equal(await f.host.preflight({conversationId:C1,invocationNum:1}),true);
  assert.equal(f.routes.length,3);
  f.list[1].status=2;
  assert.equal(await start(),false);
  assert.equal(f.routes.length,3);
  assert.equal(f.calls.length,0);
  assert.equal(f.cancelCalls.length,0);
});

test('preflight cannot run a late route write after its caller leaves', async t=>{
  const f=await fixture(t);
  await f.select();await f.host.mode({enabled:true});
  let live=true;
  let statusReads=0; f.rpc.getStatus=async()=>{statusReads++;return 1;};
  f.rpc.list=async()=>{live=false;return f.list;};
  assert.equal(await f.host.preflight({conversationId:C1,invocationNum:0,live:()=>live}),false);
  assert.equal(statusReads,0);
  assert.equal(f.routes.length,2);
});
test('a preflight setter error pauses further automatic changes until manual renewal',async t=>{
  let tick,time=100;
  const f=await fixture(t,{host:{now:()=>time,scheduleRouteCheck:fn=>{tick=fn;return ()=>{};}}});
  await f.select();await f.host.mode({enabled:true});
  const start=()=>f.host.preflight({conversationId:C1,invocationNum:0});
  const old=f.rpc.setEndpoint;
  f.rpc.setEndpoint=async()=>{throw Error('private endpoint');};
  await assert.rejects(start(),{code:'HOST_RPC_FAILED'});
  f.rpc.setEndpoint=old;
  time+=150000;
  await tick();assert.equal(await start(),false);
  assert.equal(f.routes.length,2);
  await f.host.mode({enabled:true,renew:true});
  assert.equal(f.routes.length,3);
});

test('stale tool preflight waits for fresh traffic, skips other busy sessions and never replays work',async t=>{
  let time=0;
  const f=await fixture(t,{host:{now:()=>time,fetchImpl:async()=>Response.json({models:{fixture:{displayName:'Fixture'}}})}});
  await f.select();await f.host.mode({enabled:true});
  await f.post({},'loadCodeAssist');
  f.rpc.setEndpoint=async url=>{f.routes.push(url);if(url===f.host.proxyUrl)setTimeout(()=>f.post({},'loadCodeAssist'),10);};
  const check=invocationNum=>f.host.preflight({conversationId:C1,invocationNum});
  f.statuses.set(C2,2);
  assert.equal(await check(0),false);
  f.list[0].status=2;
  f.statuses.set(C1,2);
  time=119999;
  assert.equal(await check(1),true);
  time=120000;
  assert.equal(await check(1),false);
  assert.equal(f.routes.length,2);
  f.statuses.set(C2,1);
  assert.equal(await check(1),true);
  assert.equal(f.routes.length,3);
  time=140000;
  assert.equal(await check(2),true);
  assert.equal(f.routes.length,3);
  assert.equal(f.calls.length,0);
  assert.equal(f.cancelCalls.length,0);
});

test('failed mode persistence cannot leave enabled takeover with a disabled hook',async t=>{
  const f=await fixture(t);
  await f.select();
  const file=path.join(f.dataDir,'host-state.json');
  await fs.rename(file,file+'.old');await fs.mkdir(file);
  try{
    await assert.rejects(f.host.mode({enabled:true}),{code:'HOST_STORAGE_FAILED'});
    assert.equal((await f.host.state()).enabled,false);
    assert.equal(f.routes.at(-1),nativeUrl);
  } finally {await fs.rmdir(file);await fs.rename(file+'.old',file);}
});

test('retained mappings survive removal, discard queued full resets and isolate other accounts', async t => {
  const m = mappingFixture();
  m.seed(); m.seed(m.query(C2), 'remote-two'); m.seed(m.query(C1,B), 'remote-b');
  m.store.markInitialization({...m.query(),geminiConversationId:'remote-one'});
  m.store.block(m.query(C2), 'request_failed');
  const before=m.store.getMapping(m.query());
  const f=await fixture(t,{gemini:{...m.gemini,detachAccount:id=>m.store.detachAccount(id)}});
  await f.select();
  await assert.rejects(f.host.remove({accountId:A,keepMappings:'false'}),{code:'INVALID_REQUEST'});
  await f.host.remove({accountId:A,keepMappings:true});
  const state=await f.host.state({conversationId:C1});
  assert.equal(state.binding,null);
  assert.equal(state.mapping,null);
  await assert.rejects(f.select(), {code:'ACCOUNT_NOT_FOUND'});
  const after=m.store.getMapping(m.query());
  assert.equal(after.syncedMessageCount,before.syncedMessageCount);
  assert.equal(after.geminiConversationId,'remote-one');
  assert.equal(after.initializePending,undefined);
  assert.equal(after.catchUpPending,true);
  assert.equal(m.store.getMapping(m.query(C2)).blockedReason,'request_failed');
  assert.equal(m.store.getMapping(m.query(C1,B)).catchUpPending,undefined);
});

test('failed checkpoint flush leaves account, selection and pending operation untouched',async t=>{
  const m=mappingFixture();
  m.seed();
  m.store.markInitialization({...m.query(),geminiConversationId:'remote-one'});
  const before=m.store.getMapping(m.query());
  let fail=true;
  const f=await fixture(t,{gemini:{...m.gemini,detachAccount:id=>m.store.detachAccount(id),
    async flushContinuations(){ if(fail)throw Error('fixture disk failure'); }}});
  await f.select();
  await assert.rejects(f.host.remove({accountId:A,keepMappings:true}),/fixture disk failure/);
  fail=false;
  assert.deepEqual(m.store.getMapping(m.query()),before);
  assert.equal((await f.host.state()).binding.accountId,A);
  assert.equal((await f.accounts.list()).length,2);
});

test('a failed local removal restores the prior binding and both sessions on disk', async t => {
  const m=mappingFixture();
  m.seed(); m.seed(m.query(C2),'another-remote');
  const before=m.store.exportState();
  let disk=before;
  const f=await fixture(t,{accounts:{async remove(){throw Error('cannot remove');}},
    gemini:{...m.gemini,detachAccount:(...args)=>m.store.detachAccount(...args),
      async flushContinuations(){disk=m.store.exportState();}}});
  await f.select();
  for (const keepMappings of [true,false]) {
    await assert.rejects(f.host.remove({accountId:A,keepMappings}),/cannot remove/);
    assert.deepEqual(disk,before);
    const saved=JSON.parse(await fs.readFile(path.join(f.dataDir,'host-state.json'),'utf8'));
    assert.equal(saved.defaultBinding.accountId,A);
    assert.equal((await f.host.state({conversationId:C1})).mapping.geminiConversationId,'remote-one');
  }
});

test('retiring an earlier verified identity merges missing sessions only and purges all on opt-out',async t=>{
  for (const keepMappings of [true,false]) {
    const m=mappingFixture(), old='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    m.seed(m.query(C1,old),'old-overlap');m.seed(m.query(C2,old),'old-only');m.seed();
    const f=await fixture(t,{accounts:{previousIds:async()=>[old]},
      gemini:{...m.gemini,detachAccount:(...args)=>m.store.detachAccount(...args)}});
    await f.host.remove({accountId:A,keepMappings});
    assert.equal(m.store.getMapping(m.query(C1,old)).geminiConversationId,null);
    assert.equal(m.store.getMapping(m.query(C2,old)).geminiConversationId,null);
    assert.equal(m.store.getMapping(m.query()).geminiConversationId,keepMappings?'remote-one':null);
    assert.equal(m.store.getMapping(m.query(C2)).geminiConversationId,keepMappings?'old-only':null);
  }
});

test('tool preflight joins a pending check; a disconnected check never releases a generation', async t => {
  const f = await fixture(t,{host:{fetchImpl:async()=>Response.json({models:{fixture:{displayName:'Fixture'}}})}});
  await f.select();await f.host.mode({enabled:true});
  const check = (live) => f.host.preflight({conversationId:C1,invocationNum:1,live});
  const pending = check();
  await f.post({},'loadCodeAssist');
  assert.equal(await pending,true);
  assert.equal(f.routes.length,2);
  await f.host.mode({enabled:true,renew:true});
  assert.equal(await check(()=>false),false);
  assert.equal(f.calls.length,0);
});

test('Windows per-run IPC details are private and disappear from host state on disable',async t=>{
  const {newPipe}=await import('../src/route-gate.mjs');
  const routePipe=newPipe();
  const f=await fixture(t,{host:{routePipe}});
  const read=async()=>JSON.parse(await fs.readFile(path.join(f.dataDir,'host-state.json'),'utf8'));
  assert.equal((await read()).routePipe,undefined);
  await f.select();
  const enabled=await f.host.mode({enabled:true});
  assert.deepEqual((await read()).routePipe,routePipe);
  assert.equal(JSON.stringify(enabled).includes(routePipe.key),false);
  assert.equal(JSON.stringify(await f.host.state({conversationId:C1})).includes(routePipe.id),false);
  await f.host.mode({enabled:false});
  assert.equal((await read()).routePipe,undefined);
});

test('stale continuation does not proceed when new traffic never arrives',async t=>{
  let time=0,live=true;
  const f=await fixture(t,{host:{now:()=>time,fetchImpl:async()=>Response.json({models:{fixture:{displayName:'Fixture'}}})}});
  await f.select();await f.host.mode({enabled:true});await f.post({},'loadCodeAssist');
  time=140000;
  f.rpc.setEndpoint=async url=>{f.routes.push(url);live=false;};
  assert.equal(await f.host.preflight({conversationId:C1,invocationNum:1,live:()=>live}),false);
  assert.equal((await f.host.state()).host.route,'failed');
  assert.equal(await f.host.preflight({conversationId:C1,invocationNum:2}),false);
  assert.equal(f.routes.length,3);
  assert.equal(f.calls.length,0);
});

test('a departing tool waiter does not invalidate an independent renewal or its observed traffic', async t=>{
  for (const observed of [false,true]) {
    let live=true,entered;
    const f=await fixture(t,{host:{fetchImpl:async()=>{
      live=false;
      return new Response('{}');
    }}});
    await f.select();await f.host.mode({enabled:true});
    const waiting=new Promise(resolve=>{entered=resolve;});
    const result=f.host.preflight({conversationId:C1,invocationNum:1,live:()=>{entered();return live;}});
    await waiting;
    if(observed)await f.post({},'loadCodeAssist');
    live=false;
    assert.equal(await result,false);
    assert.equal((await f.host.state()).host.route,observed?'observed':'pending');
    assert.equal(f.routes.length,2);
  }
});

test('model bootstrap 502 retries once then reports unavailable until the relevant host operation recovers',async t=>{
  let calls=0,failed=true;
  const f=await fixture(t,{host:{fetchImpl:async url=>{
    calls++;
    if(failed && url.endsWith('loadCodeAssist')) return new Response('private failure',{status:502});
    return Response.json({project:'fixture'});
  }}});
  await f.select();await f.host.mode({enabled:true});
  const read=async()=>f.host.state({conversationId:C1});
  const res=await f.post({},'loadCodeAssist');
  assert.equal(res.status,502);assert.equal(calls,2);
  const state=await read();
  assert.equal(state.host.route,'model_error');
  assert.equal(state.host.modelIssue.operation,'loadCodeAssist');
  assert.equal(state.host.modelIssue.reason,'HTTP 502');
  assert.equal(state.host.modelIssue.attempts,2);
  assert.doesNotMatch(JSON.stringify(state),/private failure|NATIVE_SECRET/);
  await f.post({},'fetchUserInfo');
  assert.equal((await read()).host.route,'model_error');
  failed=false;
  await f.post({},'loadCodeAssist');
  assert.equal((await read()).host.route,'observed');
  assert.equal((await read()).host.modelIssue,null);
  assert.equal(f.calls.length,0);
  assert.deepEqual((await read()).requestLog,[]);
  assert.equal((await read()).mapping?.syncVersion??0,0);
});

test('model list failure survives unrelated successes, empty lists and auth errors; valid refresh clears it',async t=>{
  let calls=0,reply=()=>new Response('{}',{status:403});
  const f=await fixture(t,{host:{fetchImpl:async url=>url.endsWith('fetchAvailableModels')?(calls++,reply()):Response.json({project:'test'})}});
  await f.select();await f.host.mode({enabled:true});
  const read=async()=>(await f.host.state()).host;
  assert.equal((await f.post({},'fetchAvailableModels')).status,403);
  assert.equal(calls,1);
  await f.post({},'loadCodeAssist');
  assert.equal((await read()).route,'model_error');
  assert.equal((await read()).modelIssue.reason,'HTTP 403');
  for (const bad of ['<html>login</html>','{"models":{}}','{"models":[]}', '{"error":"private"}']) {
    reply=()=>new Response(bad);
    assert.equal((await f.post({},'fetchAvailableModels')).status,502);
    assert.equal((await read()).route,'model_error');
  }
  reply=()=>Response.json({models:{valid:{displayName:'Fixture'}}});
  assert.equal((await f.post({},'fetchAvailableModels')).status,200);
  assert.equal((await read()).route,'observed');
  assert.equal((await read()).modelIssue,null);
  assert.equal(f.calls.length,0);
});

test('transient model read recovers within the original request; non-model traffic never retries',async t=>{
  let count=0;
  const f=await fixture(t,{host:{fetchImpl:async url=>{
    if(++count!==2)throw Error('private network failure');
    return Response.json({availableModels:[{displayName:'fixture'}]});
  }}});
  await f.select();await f.host.mode({enabled:true});
  assert.equal((await f.post({},'fetchAvailableModels')).status,200);
  assert.equal(count,2);assert.equal((await f.host.state()).host.route,'observed');
  assert.equal((await f.post({},'fetchUserInfo')).status,502);
  assert.equal(count,3);
  assert.equal(f.calls.length,0);
});

test('preflight cannot accept inbound model traffic before validation or accept a late response after reset',async t=>{
  let release,entered;
  const ready=new Promise(resolve=>entered=resolve);
  const f=await fixture(t,{host:{fetchImpl:async()=>{entered();await new Promise(resolve=>release=resolve);return Response.json({project:'old'});}}});
  await f.select();await f.host.mode({enabled:true});
  const prior=f.post({},'loadCodeAssist');await ready;
  assert.equal((await f.host.state()).host.route,'pending');
  await f.host.mode({enabled:true,renew:true});
  release();await prior;
  assert.equal((await f.host.state()).host.route,'pending');
  assert.equal(f.calls.length,0);
});

test('host timeout and stream interruption recover once without touching a completed mapping',async t=>{
  const m=mappingFixture();m.seed();
  const before=m.store.exportState();
  let attempts=0;
  const f=await fixture(t,{gemini:m.gemini,host:{fetchImpl:async()=>{
    attempts++;
    if(attempts<=2)throw new DOMException('private','TimeoutError');
    if(attempts===3)return new Response(new ReadableStream({start(c){c.error(Error('lost'));}}));
    return Response.json({models:[{displayName:'fixture'}]});
  }}});
  await f.select();await f.host.mode({enabled:true});
  const first=await f.post({},'loadCodeAssist');
  assert.equal(first.status,502);
  assert.equal((await f.host.state()).host.modelIssue.reason,'timeout');
  assert.equal((await f.post({},'fetchAvailableModels')).status,200);
  const s=await f.host.state({conversationId:C1});
  assert.equal(s.host.route,'observed');
  assert.equal(s.host.catalogReady,true);
  assert.equal(s.host.modelIssue,null);
  assert.equal(s.requestLog.length,0);
  assert.equal(attempts,4);
  assert.deepEqual(m.store.exportState(),before);
});

test('disable cancels metadata backoff and leaves the next enable clean', async t=>{
  let calls=0,seen;
  const started=new Promise(r=>seen=r);
  const f=await fixture(t,{host:{fetchImpl:async()=>{calls++;seen();return new Response('bad',{status:503});}}});
  await f.select();await f.host.mode({enabled:true});
  const p=f.post({},'loadCodeAssist');
  await started;await f.host.mode({enabled:false});await p;
  assert.equal(calls,1);
  assert.equal((await f.host.state()).host.route,'off');
  await f.host.mode({enabled:true});
  assert.equal((await f.host.state()).host.modelIssue,null);
});

test('model reads do not retry 429 or share model lists between requests',async t=>{
  let calls=0;
  const f=await fixture(t,{host:{fetchImpl:async()=>{
    if(++calls===1)return Response.json({models:{ok:{displayName:'fixture'}}});
    return new Response('{}',{status:429});
  }}});
  await f.select();await f.host.mode({enabled:true});
  await f.post({},'fetchAvailableModels');
  const response=await f.post({},'fetchAvailableModels');
  assert.equal(response.status,429);
  assert.equal(calls,2);
  assert.equal((await f.host.state()).host.modelIssue.reason,'HTTP 429');
});

test('global transport preference survives restart, rejects unknown modes and never resets progress',async t=>{
  const m=mappingFixture(), retired=[];
  const f=await fixture(t,{gemini:{...m.gemini,clearConnections:q=>retired.push(q)}});
  const config={accountId:A,conversationId:C1,model,thinking:2};
  const first=await f.host.select(config);m.seed();
  assert.equal(first.connectionMode,'standard');
  await assert.rejects(f.host.select({...config,connectionMode:'ws'}),{code:'INVALID_SELECTION'});
  const after=await f.host.select({...config,connectionMode:'reuse'});
  assert.equal(after.connectionMode,'reuse');
  assert.equal(after.mapping.geminiConversationId,'remote-one');
  assert.equal(after.mapping.syncVersion,1);
  assert.equal(retired.length,1);
  f.statuses.set(C2,2);
  await assert.rejects(f.host.select({...config,connectionMode:'standard'}),{code:'HOST_BUSY'});
  f.statuses.set(C2,1);
  await f.host.mode({enabled:true});
  await f.post(f.envelope(C2));assert.equal(f.calls[0][2].connectionMode,'reuse');
  await f.host.mode({enabled:false});
  assert.equal(retired.length,2);
  await f.host.close();
  const second=await createHost({dataDir:f.dataDir,accounts:f.accounts,gemini:m.gemini,rpc:f.rpc,nativeUrl,models:[{id:model}]});
  try{
    assert.equal((await second.state()).connectionMode,'reuse');
    assert.equal((await second.select(config)).connectionMode,'reuse');
    assert.equal((await second.state({conversationId:C1})).mapping.syncVersion,1);
  }finally{await second.close();}
});

test('connection mode persistence failure restores the last mode and leaves existing connections alone',async t=>{
  const retired=[];
  const f=await fixture(t,{gemini:{clearConnections:q=>retired.push(q)}});
  await f.select();
  const file=path.join(f.dataDir,'host-state.json');
  await fs.rename(file,file+'.old');await fs.mkdir(file);
  try {
    await assert.rejects(f.host.select({accountId:A,model,thinking:2,connectionMode:'reuse'}),{code:'HOST_STORAGE_FAILED'});
    assert.equal((await f.host.state()).connectionMode,'standard');
    assert.equal(retired.length,0);
  } finally {await fs.rmdir(file);await fs.rename(file+'.old',file);}
});

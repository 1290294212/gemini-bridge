import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http2 from 'node:http2';
import { createHost, publicError } from '../src/host.mjs';
import { createRpc, stringField, decodeSummaries, decodeStatus } from '../src/rpc.mjs';
import { lengthDelimited, varintField } from '../vendor/gemini-app2api/native-wire/protobuf.mjs';
const C1='11111111-1111-4111-8111-111111111111', C2='22222222-2222-4222-8222-222222222222';
const A='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const nativeUrl='https://daily-cloudcode-pa.googleapis.com';
const model='gemini-neon';
async function fixture(t, options={}) {
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'bridge-host-'));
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
test('starts off, restores native first, and persists global takeover config',async t=>{
  const f=await fixture(t);assert.deepEqual(f.routes,[nativeUrl]);
  let s=await f.host.state({conversationId:C1});assert.equal(s.enabled,false);assert.equal(s.binding,null);
  await assert.rejects(f.host.mode({enabled:true,conversationId:C1}),{code:'BINDING_REQUIRED'});
  s=await f.select();assert.equal(s.binding.accountId,A);assert.equal(s.binding.revision,1);
  assert.equal((await f.host.state({conversationId:C2})).binding.accountId,A);
  const disk=await fs.readFile(path.join(f.dataDir,'host-state.json'),'utf8');assert.ok(!disk.includes('SECRET'));assert.ok(!disk.includes(f.host.proxyUrl));
  assert.equal((await fs.stat(path.join(f.dataDir,'host-state.json'))).mode&0o777,0o600);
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
test('lifecycle changes revoke cursors including default changes during an active turn', async t => {
  const revoked = [];
  const f = await fixture(t, { gemini: { clearContinuations: filter => revoked.push(filter) } });
  await f.select(); await f.host.mode({ enabled: true, conversationId: C1 });
  revoked.length = 0;
  f.statuses.set(C1, 2);
  await f.host.setDefault({ accountId: B, model, thinking: 2 });
  assert.ok(revoked.some(filter => filter === undefined));
  f.statuses.set(C1, 1);
  await f.post(f.envelope(C1));
  revoked.length = 0;
  await f.host.cancel({ conversationId: C1 });
  assert.deepEqual(revoked.at(-1), { conversationId: C1 });
  await f.host.startLogin({ replaceAccountId: B });
  assert.deepEqual(revoked.at(-1), { accountId: B });
  await f.host.cancelLogin({ loginId: 'login' });
  await f.host.remove({ accountId: B });
  assert.deepEqual(revoked.at(-1), { accountId: B });
  await f.host.close();
  assert.equal(revoked.at(-1), undefined);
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
  server.on('stream',(stream,headers)=>{assert.equal(headers['x-codeium-csrf-token'],'csrf-secret');stream.resume();stream.on('end',()=>{const bytes=varintField(2,1),frame=Buffer.alloc(5);frame.writeUInt32BE(bytes.length,1);stream.respond({':status':200,'content-type':'application/grpc','grpc-status':'0'});stream.end(Buffer.concat([frame,bytes]));});});
  const rpc=createRpc({address:'127.0.0.1:'+server.address().port,token:'csrf-secret'});assert.equal(await rpc.getStatus(C1),1);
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
test('provider failure circuit survives selection and OFF/ON until explicit retry',async t=>{
  let calls=0;const f=await fixture(t,{gemini:{generate:async()=>{calls++;throw Error('fail');}}});await f.select();await f.host.mode({enabled:true,conversationId:C1});await f.post(f.envelope(C1));
  await f.select(C1,B);await f.host.mode({enabled:false,conversationId:C1});await f.host.mode({enabled:true,conversationId:C1});
  assert.equal((await f.post(f.envelope(C1))).status,409);assert.equal(calls,1);
});
test('client disconnect aborts a real active generation without releasing busy host ownership',async t=>{
  let started,aborted;const ready=new Promise(r=>started=r),cancelled=new Promise(r=>aborted=r);
  const f=await fixture(t,{gemini:{generate:async(a,b,{signal})=>{started();return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>{aborted();reject(Error('abort'));},{once:true}));}}});
  await f.select();await f.host.mode({enabled:true,conversationId:C1});f.statuses.set(C1,2);
  const controller=new AbortController();const request=fetch(f.host.proxyUrl+'/v1internal:generateContent',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(f.envelope(C1)),signal:controller.signal}).catch(()=>{});
  await ready;controller.abort();await cancelled;await request;await assert.rejects(f.select(C1,B),{code:'HOST_BUSY'});
});
test('expired accounts may begin explicit replacement OAuth while selection still requires ready',async t=>{
  const f=await fixture(t,{accounts:{list:async()=>[{id:A,status:'needs_reauth'}]}});
  await assert.rejects(f.select(),{code:'ACCOUNT_REAUTH_REQUIRED'});
  assert.equal((await f.host.startLogin({replaceAccountId:A})).status,'pending');
});
test('stale owner recovery elects exactly one new service under concurrent startups',async t=>{
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'bridge-owner-race-'));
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
test('cross-conversation failure circuit is visible from another panel session and cleared globally when idle',async t=>{
  let calls=0;const f=await fixture(t,{gemini:{generate:async()=>{calls++;if(calls===1)throw Object.assign(Error('fail'),{code:'MODEL_DOWNGRADE_REJECTED'});return {model,response:{candidates:[{content:{parts:[{text:'ok'}]}}]}};}}});
  await f.select();await f.host.mode({enabled:true,conversationId:C1});
  assert.equal((await f.post(f.envelope(C2))).status,502);
  const panelState=await f.host.state({conversationId:C1});
  assert.equal(panelState.lastError.code,'MODEL_DOWNGRADE_REJECTED');
  assert.equal(panelState.lastError.conversationId,C2);
  assert.equal(panelState.circuitCount,1);
  f.statuses.set(C2,2);
  await assert.rejects(f.host.retry({conversationId:C1}),{code:'HOST_BUSY'});
  f.statuses.set(C2,1);
  const retried=await f.host.retry({conversationId:C1});
  assert.equal(retried.lastError,null);assert.equal(retried.circuitCount,0);
  assert.equal((await f.post(f.envelope(C2))).status,200);
});

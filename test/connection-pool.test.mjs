import test from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import {once} from 'node:events';
import {ConnectionPool} from '../src/connection-pool.mjs';
import {openDirectTurn} from '../vendor/gemini-app2api/src/gateway/native-transport.mjs';

const scope={accountId:'account-a',conversationId:'chat-a'};
async function fixture(t,options={}) {
  let dials=0,requests=0;
  const server=http2.createServer();
  const peers=new Set();
  server.on('session',s=>{peers.add(s);s.on('error',()=>{});s.once('close',()=>peers.delete(s));});
  server.on('stream',(s,h)=>{
    requests++;
    s.on('error',()=>{});
    s.resume();
    if(options.hold)return;
    s.respond({':status':200,'content-type':'application/grpc','grpc-status':'0'});
    s.end();
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const pool=new ConnectionPool(options);
  const dial=()=>{dials++;return http2.connect('http://127.0.0.1:'+server.address().port);};
  const acquire=(q=scope,route='r1')=>pool.acquire(q,route,dial);
  const run=async (q=scope,route='r1')=>{
    let lease;
    const turn=openDirectTurn('synthetic',{messages:[{role:'user',content:'fixture'}],timeoutMs:2000},
      {connect:()=>{lease=acquire(q,route);return lease.session;},release:(session,ok)=>lease.release(ok)});
    try{for await (const event of turn.events)assert.equal(event.type,'end');}
    finally{turn.cancel();}
    return lease;
  };
  t.after(()=>{pool.close();for(const peer of peers)peer.destroy();server.close();});
  return {pool,run,acquire,server,peers,get dials(){return dials;},get requests(){return requests;}};
}

test('one healthy channel serves independent sequential streams with no listener growth',async t=>{
  const f=await fixture(t);
  const first=await f.run();assert.equal(first.reused,false);
  for(let i=0;i<15;i++)assert.equal((await f.run()).reused,true);
  assert.equal(f.requests,16);assert.equal(f.dials,1);
  assert.equal(first.session.listenerCount('error'),1);
  assert.equal(first.session.listenerCount('goaway'),1);
  assert.equal((await f.run({...scope,conversationId:'b'})).reused,false);
  assert.equal((await f.run({...scope,accountId:'b'})).reused,false);
  assert.equal((await f.run(scope,'r2')).reused,false);
  assert.equal(first.session.destroyed,true);
  assert.equal(f.dials,4);
});

test('a busy connection is never shared and retirement cannot close another active request',async t=>{
  const f=await fixture(t);
  const a=f.acquire(),b=f.acquire();
  assert.notEqual(a.session,b.session);
  await Promise.all([once(a.session,'connect'),once(b.session,'connect')]);
  f.pool.clear(scope);
  assert.equal(a.session.destroyed,false);
  a.release(true);b.release(true);a.release(true);
  assert.ok(a.session.destroyed && b.session.destroyed);
  assert.equal((await f.run()).reused,false);
});

test('eviction, timed expiry, failure and GOAWAY never cause request replay',async t=>{
  let now=0;
  const f=await fixture(t,{now:()=>now});
  const first=await f.run();
  for(let i=1;i<=8;i++)await f.run({...scope,conversationId:String(i)});
  assert.equal(first.session.destroyed,true);
  now=90001;
  assert.equal((await f.run({...scope,conversationId:'8'})).reused,false);
  const bad=f.acquire({...scope,conversationId:'8'});bad.release(false);
  assert.equal(bad.session.destroyed,true);
  const next=await f.run();
  next.session.emit('goaway',0);
  assert.equal((await f.run()).reused,false);
  assert.equal(f.requests,12);
});
test('real cancellation discards the leased channel and does not resend',async t=>{
  const f=await fixture(t,{hold:true});let lease;
  const arrived=once(f.server,'stream');
  const controller=new AbortController();
  const turn=openDirectTurn('synthetic',{messages:[{role:'user',content:'fixture'}],signal:controller.signal,timeoutMs:2000},
    {connect:()=>{lease=f.acquire();return lease.session;},release:(session,ok)=>lease.release(ok)});
  await arrived;controller.abort();
  await assert.rejects(turn.events.next());
  assert.equal(lease.session.destroyed,true);
  assert.equal(f.requests,1);
});

test('real native codec carries the same remote mapping across standard, pooled and rotated routes',async t=>{
  const {createGemini}=await import('../src/gemini.mjs');
  const {createOutbound}=await import('../src/outbound.mjs');
  const {lengthDelimited:m,varintField:v}=await import('../vendor/gemini-app2api/native-wire/protobuf.mjs');
  const {frameGrpcMessage}=await import('../vendor/gemini-app2api/native-wire/robin-current.mjs');
  const server=http2.createServer(), peers=new Set();
  let requests=0,connections=0;
  server.on('session',s=>{connections++;peers.add(s);s.on('error',()=>{});s.once('close',()=>peers.delete(s));});
  server.on('stream',s=>{
    s.on('error',()=>{});s.resume();requests++;
    const handle=m(1014,m(1,Buffer.concat([m(1,Buffer.from('fixture-remote')),m(2,Buffer.from('fixture-cursor'))])));
    const frame=m(1003,m(1,Buffer.concat([m(1,m(2,m(1,Buffer.from('FINAL\nfixture response')))),v(41,3),v(42,2),
      v(9,1),m(30,Buffer.from('Used 4 Neon High model'))])));
    s.respond({':status':200,'content-type':'application/grpc','grpc-status':'0'});
    s.end(Buffer.concat([frameGrpcMessage(handle),frameGrpcMessage(frame)]));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const routes=createOutbound({env:{},lookup:async()=>null,dial:()=>http2.connect('http://127.0.0.1:'+server.address().port)});
  const g=createGemini({stageContext:false,splitProtocol:true,routes,getAccessToken:async()=>{if(requests===4)routes.refresh();return 'synthetic';}});
  t.after(()=>{g.closeConnections?.();for(const peer of peers)peer.destroy();server.close();});
  const contents=[],metrics=[];
  for(const mode of ['standard','standard','reuse','reuse','reuse','standard']){
    contents.push({role:'user',parts:[{text:'next '+requests}]});
    const result=await g.generate(scope.accountId,{contents},{conversationId:scope.conversationId,connectionMode:mode,
      onRequestMetrics:r=>{if(r.connection)metrics.push(r.connection);}});
    contents.push(result.response.candidates[0].content);
    assert.equal(g.getMapping(scope).geminiConversationId,'fixture-remote');
    assert.equal(g.getMapping(scope).syncVersion,1);
  }
  assert.equal(requests,6);
  assert.equal(connections,5);
  assert.deepEqual(metrics,['standard','standard','new','reused','new','standard']);
});

test('shutdown retires leased connections and refuses to create replacements',async t=>{
  const f=await fixture(t);
  const first=await f.run();
  const lease=f.acquire();
  assert.equal(lease.session,first.session);
  f.pool.close();
  assert.equal(lease.session.destroyed,false);
  lease.release(true);
  assert.equal(lease.session.destroyed,true);
  assert.throws(()=>f.acquire(),/POOL_CLOSED/);
  assert.equal(f.dials,1);
});

test('idle server disconnect results in one new connection for the next stream',async t=>{
  const f=await fixture(t);
  const first=await f.run();
  const closed=once(first.session,'close');
  for(const peer of f.peers)peer.destroy();
  await closed;
  assert.equal((await f.run()).reused,false);
  assert.equal(f.dials,2);assert.equal(f.requests,2);
});

test('a peer disconnect on a reused stream never resends or recycles the connection',async t=>{
  const options={hold:false};
  const f=await fixture(t,options);
  const first=await f.run();
  options.hold=true;
  const arrived=once(f.server,'stream');
  const failed=assert.rejects(f.run());
  await arrived;
  for (const peer of f.peers) peer.destroy();
  await failed;
  assert.equal(f.dials,1);
  assert.equal(f.requests,2);
  options.hold=false;
  const next=await f.run();
  assert.equal(next.reused,false);
  assert.notEqual(next.session,first.session);
  assert.equal(f.requests,3);
});

test('a readable end before any response headers fails even when the peer sends no reset code',async()=>{
  const {EventEmitter}=await import('node:events');
  const stream=Object.assign(new EventEmitter(),{rstCode:0,end(){},close(){}});
  const session=Object.assign(new EventEmitter(),{request:()=>stream});
  const releases=[];
  const turn=openDirectTurn('synthetic',{messages:[{role:'user',content:'fixture'}],timeoutMs:2000},
    {connect:()=>session,release:(_session,ok)=>releases.push(ok)});
  try {
    const result=turn.events.next();
    stream.emit('end');
    await assert.rejects(result,{code:'NATIVE_STREAM_CLOSED_EARLY'});
    assert.equal(turn.getSafeStatus().ended,false);
  } finally {turn.cancel();}
  assert.deepEqual(releases,[false]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createOutbound } from '../src/outbound.mjs';
import { resolveOutboundProxy } from '../vendor/gemini-app2api/src/gateway/outbound-proxy.mjs';

const api='https://robinfrontend-pa.googleapis.com';
const host='https://daily-cloudcode-pa.googleapis.com';
const github='https://api.github.com';
const proxy='http://127.0.0.1:8181';
function sample(options={}) {
  const sent=[];
  const capture=(url,init,{env})=>{
    const route=resolveOutboundProxy(url,env)?.href||'direct';
    sent.push(route);
    return route;
  };
  return {sent,net:createOutbound({env:{},platform:'win32',send:capture,dial:capture,...options})};
}
test('HTTP and HTTP/2 follow the same per-origin route without modifying process configuration',async()=>{
  const origins=[];
  const {net}=sample({lookup:async origin=>{origins.push(origin);return origin===github?'direct://':proxy;}});
  assert.equal(await net.fetch(api+'/test?a=redacted'),proxy+'/');
  assert.equal((await net.connector(api))(api),proxy+'/');
  assert.equal(await net.fetch(github+'/releases'),'direct');
  assert.equal((await net.connector(github))(github),'direct');
  assert.deepEqual(origins,[api,github]);
  assert.deepEqual(await net.describe([api,github]),['system','direct']);
  const connect=await net.connector(api);
  assert.throws(()=>connect(github),/ORIGIN/);
});
test('explicit proxy, wildcard bypass, localhost and inherited TUN/system routing stay distinct',async()=>{
  let reads=0;
  const env={HTTPS_PROXY:proxy,NO_PROXY:'*.googleapis.com,github.com:443'};
  const {net}=sample({env,lookup:async()=>{reads++;return null;}});
  assert.equal(await net.fetch(api),'direct');
  assert.equal(await net.fetch(github),'direct');
  assert.equal(await net.fetch('https://localhost:3000'),'direct');
  assert.equal(await net.fetch('https://[::1]'),'direct');
  assert.equal(await net.fetch('https://127.0.0.1:8543'),'direct');
  assert.equal(await net.fetch('https://notgithub.com'),proxy+'/');
  assert.equal(reads,0);
  const direct=sample({platform:'linux',lookup:async()=>null});
  assert.equal(await direct.net.fetch(host),'direct');
  assert.deepEqual(await direct.net.describe([host]),['direct']);
});
test('settings refresh coalesces, cancellation and proxy errors do not replay bodies',async()=>{
  let reads=0;
  const {net,sent}=sample({lookup:async()=>{reads++;return reads===1?proxy:'direct://';}});
  await Promise.all([net.fetch(api),net.fetch(api+'/second'),net.connector(api)]);
  assert.equal(reads,1);
  net.refresh();
  assert.equal(await net.fetch(api),'direct');
  assert.equal(reads,2);
  await assert.rejects(net.fetch(api,{signal:AbortSignal.abort()}),{name:'AbortError'});
  assert.equal(sent.length,3);
  let attempts=0;
  const bad=sample({lookup:async()=>proxy,send:async()=>{attempts++;throw Error('offline');}});
  await assert.rejects(bad.net.fetch(host,{method:'POST',body:'fixture'}),/offline/);
  assert.equal(attempts,1);
});
test('Windows resolves per target and Linux respects manual, disabled and excluded desktop settings',async()=>{
  const calls=[];
  const win=sample({run:async(file,args,options)=>{
    calls.push({file,args,options});
    return {stdout:proxy};
  }});
  assert.equal(await win.net.fetch(api+'/private?do-not-forward'),proxy+'/');
  assert.ok(calls[0].file.endsWith('powershell.exe'));
  assert.equal(calls[0].options.windowsHide,true);
  assert.doesNotMatch(calls[0].args.join(' '),/private|do-not-forward/);
  for(const mode of ['none','manual']){
    const {net}=sample({platform:'linux',run:async (file,args)=>{
      if(!file.endsWith('/gsettings'))throw Error('missing');
      return {stdout:({mode:"'"+mode+"'",'ignore-hosts':"['*.github.com']",host:"'127.0.0.1'",port:'8181','use-same-proxy':'false'})[args.at(-1)]};
    }});
    assert.equal(await net.fetch(api),mode==='manual'?proxy+'/':'direct');
    assert.equal(await net.fetch(github),'direct');
  }
});

test('proxied HTTPS supplies a client name for GitHub without overriding native headers',async()=>{
  const seen=[];
  const net=createOutbound({env:{HTTPS_PROXY:proxy},send:async (url,init)=>seen.push(new Headers(init.headers).get('user-agent'))});
  await net.fetch(github,{headers:{accept:'application/json'}});
  await net.fetch(host,{headers:{'User-Agent':'fixture-host'}});
  assert.match(seen[0],/Gemini-Bridge/i);
  assert.equal(seen[1],'fixture-host');
});

test('unsupported proxy configurations do not silently send a direct request; bypass still applies',async()=>{
  for(const kind of ['SOCKSEnable','ProxyAutoConfigEnable']){
    const {net,sent}=sample({platform:'darwin',run:async()=>({stdout:kind+' : 1\nExceptionsList : <array> {\n 0 : api.github.com\n}'})});
    await assert.rejects(net.fetch(api),{code:'PROXY_UNSUPPORTED'});
    assert.equal(sent.length,0);
    assert.equal(await net.fetch(github),'direct');
  }
});
test('one cancellation is immediate without dropping a shared lookup',async()=>{
  let done;
  const {net,sent}=sample({lookup:()=>new Promise(resolve=>{done=resolve;})});
  const c=new AbortController();
  const pending=net.fetch(api,{signal:c.signal});
  const other=net.fetch(api);
  await Promise.resolve();
  c.abort();
  const outcome=await Promise.race([pending.catch(e=>e.name),new Promise(r=>setImmediate(()=>r('blocked')))]);
  done(proxy);
  assert.equal(await other,proxy+'/');
  assert.equal(outcome,'AbortError');
  assert.deepEqual(sent,[proxy+'/']);
});

test('one Windows lookup resolves multiple services separately and never includes requests or queries',async()=>{
  let launches=0;
  const {net}=sample({run:async(file,args)=>{
    launches++;
    assert.doesNotMatch(args.join(' '),/private|fixture-token/);
    return {stdout:proxy+'\r\ndirect://\r\n'};
  }});
  assert.deepEqual(await net.describe([api+'/private?fixture-token',github]),['system','direct']);
  assert.equal(launches,1);
});

test('a broken resolver cannot override an explicit proxy or send around a known unsupported proxy',async()=>{
  const {net,sent}=sample({env:{https_proxy:'socks5://localhost:1234'},lookup:async()=>null});
  assert.deepEqual(await net.describe([api]),['unsupported']);
  await assert.rejects(net.fetch(api),{code:'PROXY_UNSUPPORTED'});
  assert.equal(sent.length,0);
});

test('Windows fallback command is absolute even without SystemRoot',async()=>{
  let executable;
  const {net}=sample({run:async file=>{executable=file;return {stdout:'direct://'};}});
  assert.equal(await net.fetch(api),'direct');
  assert.equal(executable,'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
});

test('a timed-out OS resolver never implicitly sends a request directly',async()=>{
  const {net,sent}=sample({run:async()=>{throw Object.assign(Error('timeout'),{killed:true});}});
  await assert.rejects(net.fetch(host),{code:'PROXY_RESOLUTION_FAILED'});
  assert.equal(sent.length,0);
  assert.deepEqual(await net.describe([host]),['unknown']);
});

test('refresh during a pending connection lookup cannot pair stale settings with a new route key',async()=>{
  let resolveOld, lookups=0;
  const {net}=sample({lookup:()=>++lookups===1?new Promise(resolve=>{resolveOld=resolve;}):'direct://'});
  const pending=net.connector(api);
  await Promise.resolve();
  net.refresh();
  resolveOld(proxy);
  const latest=await pending;
  assert.equal(latest(api),'direct');
  assert.equal(lookups,2);
  assert.equal(latest.routeKey,(await net.connector(api)).routeKey);
});

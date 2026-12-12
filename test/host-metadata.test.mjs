import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveOutboundProxy } from '../vendor/gemini-app2api/src/gateway/outbound-proxy.mjs';
import {createOutbound} from '../src/outbound.mjs';

const url='https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist';
const config = (host='127.0.0.1',port=8123,except='*.local') => `<dictionary> {
  ExceptionsList : <array> {
    0 : ${except}
  }
  HTTPSEnable : 1
  HTTPSProxy : ${host}
  HTTPSPort : ${port}
}`;
test('macOS host requests follow the enabled local HTTPS proxy and respect explicit overrides',async()=>{
  const lookup=async (env={},settings=config(),platform='darwin')=>{
    let reads=0;
    const handler=createOutbound({env,platform,run:async()=>{reads++;return {stdout:settings};},
      send:async (url,init,{env})=>resolveOutboundProxy(url,env)?.origin??'direct'}).fetch;
    const via=await handler(url,{});
    return [via,reads];
  };
  assert.deepEqual(await lookup(),['http://127.0.0.1:8123',1]);
  assert.deepEqual(await lookup({},config('::1',8989)),['http://[::1]:8989',1]);
  assert.deepEqual(await lookup({HTTPS_PROXY:'http://localhost:1234'}),['http://localhost:1234',0]);
  assert.deepEqual(await lookup({NO_PROXY:'googleapis.com'}),['direct',0]);
  assert.deepEqual(await lookup({},config('proxy.example.test')),['http://proxy.example.test:8123',1]);
  for(const settings of [config('127.0.0.1',65536),config().replace('Enable : 1','Enable : 0'),
    config('127.0.0.1',8899,'*.googleapis.com')]) {
    assert.deepEqual(await lookup({},settings),['direct',1]);
  }
});

test('local proxy changes are picked up without restart; concurrent settings reads coalesce',async()=>{
  let reads=0,time=0;
  const handler=createOutbound({env:{},platform:'darwin',now:()=>time,
    run:async()=>({stdout:config('127.0.0.1',8000 + ++reads)}),
    send:async(url,init,{env})=>resolveOutboundProxy(url,env)?.port}).fetch;
  assert.deepEqual(await Promise.all([handler(url,{}),handler(url,{})]),['8001','8001']);
  time=12000;
  assert.equal(await handler(url,{}),'8002');
  assert.equal(reads,2);
});

test('unsupported system proxy is actionable and not retried as a transient network failure',async()=>{
  const {readMetadata}=await import('../src/host-metadata.mjs');
  let calls=0;
  const result=await readMetadata({url,route:'loadCodeAssist',body:{},headers:{},signal:new AbortController().signal,
    fetchImpl:async()=>{calls++;throw Object.assign(Error('synthetic'),{code:'PROXY_UNSUPPORTED'});}});
  assert.equal(calls,1);
  assert.equal(result.reason,'unsupported_proxy');
});

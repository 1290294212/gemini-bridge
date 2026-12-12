import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { listenForChecks, checkRoute, newPipe, supportedPlatform } from '../src/route-gate.mjs';

const cid='11111111-1111-4111-8111-111111111111';
const data={hookEventName:'PreInvocation',conversationId:cid,invocationNum:0,lastUserInput:'do-not-forward'};
const entry=fileURLToPath(new URL('../src/pre-invocation.mjs',import.meta.url));
function invoke(home, body=data) {
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[entry],{env:{...process.env,HOME:home,USERPROFILE:home}});
    let out='';
    child.stdout.on('data',b=>out+=b);
    child.on('error',reject);
    child.on('close',code=>{
      if(code) return reject(Error('hook exited '+code));
      try {resolve(JSON.parse(out));} catch(err){reject(err);}
    });
    child.stdin.end(typeof body==='string'?body:JSON.stringify(body));
  });
}
test('private preflight socket forwards only routing fields and closes on disconnect',{skip:process.platform==='win32'},async t=>{
  const dir=await fs.mkdtemp('/tmp/bridge-gate-');
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'check.sock');
  let received;
  const close=await listenForChecks({async preflight(value){received=value;return value.invocationNum===0;}},dir);
  try {
    assert.equal(await checkRoute(data,file),true);
    assert.equal(received.conversationId,cid);
    assert.deepEqual(Object.keys(received).sort(),['conversationId','invocationNum','live']);
    assert.equal(await checkRoute({...data,invocationNum:1},file),false);
  } finally {await close();}
  assert.equal(await checkRoute(data,file),false);
});
test('native App hook passes disabled mode, stops an unavailable configured route and never exposes prompt contents',{skip:!supportedPlatform(process.platform)},async t=>{
  const home=await fs.mkdtemp(path.join(process.platform==='win32'?os.tmpdir():'/tmp','bridge-hook-'));
  t.after(()=>fs.rm(home,{force:true,recursive:true}));
  const base=path.join(home,'.gemini','antigravity');
  const n='gemini-bridge-for-antigravity';
  const dir=path.join(base,'sidecar_data',n,'bridge','data',n);
  await fs.mkdir(dir,{recursive:true});
  const routePipe=process.platform==='win32'?newPipe():null;
  const save=restoreStatus=>fs.writeFile(path.join(dir,'host-state.json'),JSON.stringify({restoreStatus,routePipe}));
  assert.deepEqual(await invoke(home),{});
  await save('restored');
  assert.deepEqual(await invoke(home,'broken'),{});
  assert.deepEqual(await invoke(home),{});
  await save('routed');
  const stopped=await invoke(home);
  assert.equal(stopped.terminationBehavior,'terminate');
  assert.doesNotMatch(JSON.stringify(stopped),/do-not-forward/);
  assert.deepEqual(await invoke(home,{...data,transcriptPath:path.join(home,'.gemini','antigravity-cli','file')}),{});
  const close=await listenForChecks({preflight:async({conversationId})=>conversationId===cid},path.join(base,'.gemini-bridge-route'),routePipe);
  try {
    assert.deepEqual(await invoke(home),{});
    assert.equal((await invoke(home,{...data,conversationId:'other'})).terminationBehavior,'terminate');
  } finally {await close();}
});

test('only the App data directory registers the preflight listener',{skip:!supportedPlatform(process.platform)},async t=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'bridge-home-'));
  t.after(()=>fs.rm(home,{force:true,recursive:true}));
  const script=`import {isAppData,appData} from './src/route-gate.mjs';
    import fs from 'node:fs/promises';import assert from 'node:assert/strict';
    await fs.mkdir(appData,{recursive:true});
    assert.equal(await isAppData(appData),true);
    assert.equal(await isAppData(process.env.USERPROFILE),false);`;
  const child=spawn(process.execPath,['--input-type=module','-e',script],{env:{...process.env,HOME:home,USERPROFILE:home},cwd:fileURLToPath(new URL('../',import.meta.url))});
  assert.equal(await new Promise(resolve=>child.once('close',resolve)),0);
});

test('Windows App paths allow mixed separators and drive case, not CLI or unrelated profiles',async()=>{
  const { belongsToApp }=await import('../src/route-gate.mjs');
  const root='C:\\Users\\小 林\\.gemini\\antigravity';
  assert.equal(supportedPlatform('win32'),true);
  assert.equal(supportedPlatform('linux'),false);
  assert.equal(belongsToApp('c:/users/小 林/.gemini/Antigravity/brain/a',root,'win32'),true);
  assert.equal(belongsToApp(path.win32.toNamespacedPath(root+'/brain/a'),root,'win32'),true);
  const share='\\\\server\\profiles\\home\\.gemini\\antigravity';
  assert.equal(belongsToApp(path.win32.toNamespacedPath(share+'/brain/a'),share,'win32'),true);
  assert.equal(belongsToApp(root+'-cli/brain/a',root,'win32'),false);
  assert.equal(belongsToApp(root+'/../antigravity-cli/a',root,'win32'),false);
  assert.equal(belongsToApp('D:/Users/小 林/.gemini/antigravity/brain/a',root,'win32'),false);
});

test('Windows local pipe is per run, only accepts the configured instance and rejects malformed descriptors',async t=>{
  const { pipeAddress }=await import('../src/route-gate.mjs');
  const a=newPipe(), b=newPipe();
  assert.notEqual(pipeAddress(a),pipeAddress(b));
  assert.ok(pipeAddress(a).startsWith('\\\\.\\pipe\\gemini-bridge-'));
  assert.throws(()=>pipeAddress({...a,id:'invalid/name'}));
  assert.throws(()=>pipeAddress(null));
  const dir=await fs.mkdtemp(path.join(process.platform==='win32'?os.tmpdir():'/tmp','pipe-sim-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  // On macOS/Linux use a local socket to exercise the same Windows wire protocol.
  const target=process.platform==='win32'?pipeAddress(a):path.join(dir,'check.sock');
  let hits=0;
  const close=await listenForChecks({preflight:async({conversationId,invocationNum})=>{
    hits++;
    return conversationId===cid && invocationNum===0;
  }},dir,a);
  try {
    assert.equal(await checkRoute(data,target,a),true);
    assert.equal(await checkRoute({...data,invocationNum:1},target,a),false);
    assert.equal(await checkRoute(data,target,b),false);
    assert.equal(await checkRoute(data,target),false);
    assert.equal(hits,2);
  } finally {await close();}
  assert.equal(await checkRoute(data,target,a),false);
});

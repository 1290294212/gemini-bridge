import { appData, belongsToApp, checkRoute, pipeAddress, supportedPlatform } from './route-gate.mjs';
import path from 'node:path';
import fs from 'node:fs/promises';

async function run() {
  if (!supportedPlatform(process.platform)) return true;
  const file=path.join(appData,'host-state.json');
  let state;
  try { state=JSON.parse(await fs.readFile(file,'utf8')); }
  catch (error) { return error.code==='ENOENT'; }
  if (state.restoreStatus==='restored') return true;
  let input='';
  for await (const chunk of process.stdin.setEncoding('utf8')) input+=chunk;
  const data=JSON.parse(input);
  if (data.hookEventName!=='PreInvocation') return true;
  if (data.transcriptPath && !belongsToApp(data.transcriptPath)) return true;
  if (process.platform === 'win32') return checkRoute(data, pipeAddress(state.routePipe), state.routePipe);
  return checkRoute(data);
}
const ok=await run().catch(()=>false);
process.stdout.write(JSON.stringify(ok?{}:{
  terminationBehavior:'terminate',
  injectSteps:[{errorMessage:{userMessage:'Gemini Bridge 未确认接管，本轮已暂停。请在面板重新连接或关闭接管后再发送。'}}],
}));

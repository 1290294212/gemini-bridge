// Local IPC only. No prompts, account data or HTTP management API.
import net from 'node:net';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const appHome = path.join(os.homedir(), '.gemini', 'antigravity');
const name = 'gemini-bridge-for-antigravity';
export const appData = path.join(appHome, 'sidecar_data', name, 'bridge', 'data', name);
export const gateDir = path.join(appHome, '.gemini-bridge-route');
export const gatePath = path.join(gateDir, 'check.sock');
export const supportedPlatform = platform => platform === 'darwin' || platform === 'win32';

export function belongsToApp(filename, root = appHome, platform = process.platform) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  if (typeof filename !== 'string' || !paths.isAbsolute(filename)) return false;
  const relative = platform === 'win32'
    ? paths.relative(paths.toNamespacedPath(root), paths.toNamespacedPath(filename))
    : paths.relative(root, filename);
  return !paths.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + paths.sep);
}

export async function isAppData(directory) {
  if (!supportedPlatform(process.platform)) return false;
  const expected = await fs.realpath(appData).catch(() => null);
  if (!expected) return false;
  const resolved = await fs.realpath(directory);
  return belongsToApp(resolved, expected) && belongsToApp(expected, resolved);
}

// Windows pipes share a machine-wide namespace. Keep the per-run key in
// private host state only, and bind both request and reply to this invocation.
export function newPipe() {
  return { id: randomBytes(16).toString('hex'), key: randomBytes(32).toString('hex') };
}
export function pipeAddress(pipe) {
  if (typeof pipe?.id !== 'string' || !/^[a-f0-9]{32}$/.test(pipe.id)
    || typeof pipe.key !== 'string' || !/^[a-f0-9]{64}$/.test(pipe.key)) throw Error('INVALID_ROUTE_PIPE');
  return '\\\\.\\pipe\\gemini-bridge-' + pipe.id;
}
function proof(pipe, type, {conversationId, invocationNum, nonce}) {
  return createHmac('sha256', Buffer.from(pipe.key, 'hex'))
    .update(JSON.stringify([pipe.id, type, conversationId, invocationNum, nonce])).digest('hex');
}
function matches(expected, actual) {
  return typeof actual === 'string' && /^[a-f0-9]{64}$/.test(actual)
    && timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'));
}

async function prepareSocket(directory) {
  const filename = path.join(directory, 'check.sock');
  if (Buffer.byteLength(filename) >= 104) throw Error('ROUTE_PATH_TOO_LONG');
  await fs.mkdir(directory, {recursive:true, mode:0o700});
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error('INVALID_ROUTE_DIRECTORY');
  // The Sidecar already owns the single-instance lock.
  const previous = await fs.lstat(filename).catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (previous) {
    if (!previous.isSocket()) throw Error('INVALID_ROUTE_PATH');
    await fs.unlink(filename);
  }
  return filename;
}

export async function listenForChecks(host, directory = gateDir, pipe = null) {
  const filename = process.platform === 'win32' ? pipeAddress(pipe) : await prepareSocket(directory);
  const server = net.createServer(socket => {
    socket.setTimeout(16000,()=>socket.destroy());
    socket.on('error',()=>socket.destroy());
    let buf = '', done = false;
    socket.on('data',async chunk=>{
      if (done) return;
      buf += chunk;
      if (buf.length > 256) return socket.destroy();
      if (!buf.endsWith('\n')) return;
      done=true;
      try {
        const request = JSON.parse(buf);
        if (pipe && (!/^[a-f0-9]{32}$/.test(request.nonce) ||
          !matches(proof(pipe, 'check', request), request.signature))) return socket.end('stop');
        const {conversationId,invocationNum}=request;
        const ok=await host.preflight({conversationId,invocationNum,live:()=>!socket.destroyed});
        socket.end(ok ? (pipe ? proof(pipe, 'ok', request) : 'ok') : 'stop');
      } catch { socket.end('stop'); }
    });
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(filename,resolve);});
  return () => new Promise(resolve=>server.close(resolve));
}

export function checkRoute(input, filename=gatePath, pipe=null) {
  const request = {conversationId:input.conversationId,invocationNum:input.invocationNum??0};
  if (pipe) {
    request.nonce = randomBytes(16).toString('hex');
    request.signature = proof(pipe, 'check', request);
  }
  return new Promise(resolve=>{
    const socket=net.createConnection(filename);
    let response='', complete=false;
    socket.setTimeout(16500,()=>socket.destroy());
    socket.once('connect',()=>socket.write(JSON.stringify(request)+'\n'));
    socket.on('data',data=>{response+=data;if(response.length>64)socket.destroy();});
    socket.once('end',()=>{complete=true;});
    socket.on('error',()=>socket.destroy());
    socket.once('close',error=>resolve(!error && complete &&
      (pipe ? matches(proof(pipe, 'ok', request),response) : response==='ok')));
  });
}

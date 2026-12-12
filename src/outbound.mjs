// One per-process policy for public HTTPS and HTTP/2 destinations.
// Local RPC, callback listeners and the preflight socket never enter this layer.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { isIP } from 'node:net';
import { connectHttp2, fetchWithProxy } from '../vendor/gemini-app2api/src/gateway/outbound-proxy.mjs';

const exec = promisify(execFile);
const limits = { windowsHide:true, timeout:1800, maxBuffer:64*1024, encoding:'utf8' };
const direct = { mode:'direct', env:{} };
const unbracket = s => s.replace(/^\[|\]$/g, '');
function local(host) {
  const h = unbracket(host).toLowerCase().replace(/\.$/,'');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' ||
    (isIP(h) === 4 && h.startsWith('127.'));
}

function bypass(url, entries) {
  const host = unbracket(url.hostname).toLowerCase().replace(/\.$/,'');
  for (const raw of entries) {
    let rule = raw.trim().toLowerCase();
    if (!rule) continue;
    if (rule === '*' || (rule === '<local>' && !host.includes('.'))) return true;
    const match = rule.match(/^(\[[^\]]+\]|[^:]+):(\d+)$/);
    if (match) {
      if (match[2] !== (url.port || '443')) continue;
      rule = match[1];
    }
    rule = unbracket(rule).replace(/^\./,'').replace(/\.$/,'');
    if (rule.startsWith('*.')) rule = rule.slice(2);
    if (host === rule || host.endsWith('.'+rule)) return true;
    if (rule.includes('*')) {
      const [prefix,...parts] = rule.split('*');
      if (!host.startsWith(prefix)) continue;
      let remaining = host.slice(prefix.length);
      if (parts.every((part,i) => {
        if (i === parts.length-1) return remaining.endsWith(part);
        const at = remaining.indexOf(part);
        if (at < 0) return false;
        remaining = remaining.slice(at+part.length);
        return true;
      })) return true;
    }
  }
  return false;
}

function httpProxy(host, port) {
  if (!host || !/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) return null;
  const bare = unbracket(host);
  if (!isIP(bare) && !/^[a-z0-9._-]+$/i.test(bare)) return null;
  return 'http://' + (isIP(bare) === 6 ? '[' + bare + ']' : bare) + ':' + port;
}

function macProxy(text,url) {
  const rules = text.match(/ExceptionsList\s*:\s*<array>\s*\{([^}]*)\}/)?.[1] ?? '';
  if (bypass(url,[...rules.matchAll(/^\s*\d+\s*:\s*(\S+)/gm)].map(m=>m[1]))) return null;
  if (/^\s*ProxyAuto(?:Config|Discovery)Enable\s*:\s*1\s*$/m.test(text)) return 'unsupported';
  if (!/^\s*HTTPSEnable\s*:\s*1\s*$/m.test(text)) {
    return /^\s*SOCKSEnable\s*:\s*1\s*$/m.test(text) ? 'unsupported' : null;
  }
  return httpProxy(text.match(/^\s*HTTPSProxy\s*:\s*(\S+)/m)?.[1],
    text.match(/^\s*HTTPSPort\s*:\s*(\d+)/m)?.[1]);
}

// An opening panel checks several origins at once. Share a single OS query
// per batch, while keeping distinct results for split routing on Windows.
function batchLookup(resolveBatch) {
  let batch;
  return origin => new Promise((resolve,reject) => {
    if (!batch) {
      batch = [];
      queueMicrotask(async () => {
        const items = batch;
        batch = undefined;
        try {
          const values = await resolveBatch(items.map(item => item.origin));
          if (values.length !== items.length) throw Error('PROXY_LOOKUP_FAILED');
          items.forEach((item,i) => item.resolve(values[i]));
        } catch (error) { for (const item of items) item.reject(error); }
      });
    }
    batch.push({origin,resolve,reject});
  });
}

function desktopLookup(platform, env, run) {
  // Pass only the target origin to OS resolvers. No headers, paths, or query strings.
  const command = async (file,args) => (await run(file,args,limits)).stdout.trim();
  if (platform === 'darwin') return batchLookup(async origins => {
    const text = await command('/usr/sbin/scutil',['--proxy']);
    return origins.map(origin => macProxy(text,new URL(origin)));
  });
  if (platform === 'win32') {
    const ps = path.win32.join(env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    return batchLookup(async origins => {
      const encoded = origins.map(origin => "'" + Buffer.from(origin).toString('base64') + "'").join(',');
      const script = "$ErrorActionPreference='Stop';$resolver=[Net.WebRequest]::GetSystemWebProxy();" +
        "foreach($item in @(" + encoded + ")){" +
        "$u=[uri]([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($item)));" +
        "$p=$resolver.GetProxy($u);if(!$p -or $p -eq $u){'direct://'}else{$p.GetLeftPart([UriPartial]::Authority)}}";
      const results = await command(ps,['-NoLogo','-NoProfile','-NonInteractive','-Command',script]);
      return results.split(/\r?\n/);
    });
  }
  if (platform === 'linux') return async origin => {
    try {
      const routes = await command('/usr/bin/proxy',[origin]);
      if (routes) return routes.split(/\s+/)[0];
    } catch (error) {
      if (error.killed || error.code === 'ETIMEDOUT') throw error;
    }
    const get = async (group,key) => (await command('/usr/bin/gsettings',
      ['get','org.gnome.system.proxy'+group,key])).replace(/^'|'$/g,'');
    let mode;
    try { mode = await get('','mode'); }
    catch (error) {
      if (error.code === 'ENOENT' || error.code === 1) return null;
      throw error;
    }
    if (mode !== 'manual') return mode === 'auto' ? 'unsupported' : null;
    const rules = await get('','ignore-hosts');
    if (bypass(new URL(origin), [...rules.matchAll(/'([^']+)'/g)].map(m=>m[1]))) return null;
    const group = await get('','use-same-proxy').catch(()=>'false') === 'true' ? '.http' : '.https';
    const [host,port] = await Promise.all([get(group,'host'),get(group,'port')]);
    return httpProxy(host,port);
  };
  return async()=>null;
}

function selected(raw, mode) {
  if (!raw || raw === 'direct://') return direct;
  let proxy;
  try { proxy = new URL(raw); } catch { return {mode:'unsupported'}; }
  if (!['http:','https:'].includes(proxy.protocol) || proxy.search || proxy.hash || proxy.pathname !== '/') {
    return {mode:'unsupported'};
  }
  return {mode,env:{HTTPS_PROXY:proxy.href}};
}

export function createOutbound({ env = process.env, platform = process.platform, now = Date.now,
  run = exec, lookup = desktopLookup(platform,env,run), send = fetchWithProxy, dial = connectHttp2 } = {}) {
  const cached = new Map();
  let generation = 0;
  async function resolve(input) {
    const url = new URL(input);
    if (url.protocol !== 'https:' || local(url.hostname)) return direct;
    if (bypass(url, (env.NO_PROXY ?? env.no_proxy ?? '').split(/[\s,;]+/))) return direct;
    const explicit = env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || env.HTTP_PROXY || env.http_proxy;
    if (explicit) return selected(explicit.trim(),'environment');
    const time = now(), entry = cached.get(url.origin);
    if (entry && time >= entry.time && time-entry.time < 5000) return entry.pending;
    const pending = Promise.resolve().then(()=>lookup(url.origin))
      .then(value=>selected(value,'system'),()=>({mode:'unknown'}));
    cached.set(url.origin,{time,pending});
    return pending;
  }
  async function options(url,signal) {
    signal?.throwIfAborted();
    const pending = resolve(url);
    let cancel;
    const cancelled = signal && new Promise((_,reject)=>{
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort',cancel,{once:true});
    });
    const route = await (cancelled ? Promise.race([pending,cancelled])
      .finally(()=>signal.removeEventListener('abort',cancel)) : pending);
    signal?.throwIfAborted();
    if (route.mode === 'unknown') throw Object.assign(Error('PROXY_RESOLUTION_FAILED'),{code:'PROXY_RESOLUTION_FAILED'});
    if (!route.env) throw Object.assign(Error('PROXY_UNSUPPORTED'),{code:'PROXY_UNSUPPORTED'});
    return {env:route.env};
  }
  return Object.freeze({
    refresh(){cached.clear(); generation++;},
    describe: urls => Promise.all(urls.map(async url=>(await resolve(url)).mode)),
    async fetch(url,init={}) {
      const settings = await options(url,init.signal);
      const headers = new Headers(init.headers);
      if (!headers.has('user-agent')) headers.set('user-agent','Gemini-Bridge-for-Antigravity');
      return send(url,{...init,headers:Object.fromEntries(headers)},settings);
    },
    async connector(url,signal) {
      const origin = new URL(url).origin;
      let snapshot, settings;
      do {
        snapshot = generation;
        settings = await options(origin,signal);
      } while (snapshot !== generation);
      const connect = (target,opts={})=>{
        signal?.throwIfAborted();
        if (new URL(target).origin !== origin) throw Error('OUTBOUND_ORIGIN_MISMATCH');
        return dial(target,opts,settings);
      };
      // Standard connections never inspect local addresses. Never expose these in diagnostics.
      return Object.defineProperty(connect, 'routeKey', { get() {
        try {
          const addresses = Object.entries(networkInterfaces()).flatMap(([name,items]) =>
            items.filter(item => !item.internal).map(item => name + '/' + item.address)).sort();
          return createHash('sha256').update(JSON.stringify([origin, snapshot, settings.env, addresses])).digest('hex');
        } catch { return undefined; }
      }});
    },
  });
}
export const outbound = createOutbound();

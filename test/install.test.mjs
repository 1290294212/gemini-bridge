import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions, installPlugin, isAntigravityProcess } from '../scripts/install.mjs';

const name = 'gemini-bridge-for-antigravity';
const root = fileURLToPath(new URL('../', import.meta.url));

test('macOS running guard ignores orphan plugin helpers but blocks the main app and language server', () => {
  const bundle = '/Applications/Antigravity.app/Contents/';
  const app = bundle + 'MacOS/Antigravity';
  assert.equal(isAntigravityProcess(app, app, 'darwin'), true);
  assert.equal(isAntigravityProcess(bundle + 'Resources/bin/language_server --example', app, 'darwin'), true);
  assert.equal(isAntigravityProcess(bundle + 'Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper', app, 'darwin'), false);
});

test('prerelease and numeric version ordering distinguish install operations', () => {
  assert.equal(compareVersions('1.3.4-rc.2', '1.3.4-rc.10'), -1);
  assert.equal(compareVersions('1.3.4', '1.3.4-rc.10'), 1);
  assert.equal(compareVersions('1.3.4', '1.3.4'), 0);
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
});

test('installer stages complete packages, distinguishes existing versions and preserves prior files', async t => {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'bridge-installer-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const configDir = path.join(dir, 'config');
  const packageDir = path.join(dir, 'source');
  await fs.mkdir(packageDir);
  for (const entry of ['plugin.json', 'hooks.json','sidecars','src','vendor','panel','assets','README.md','LICENSE',
    'THIRD_PARTY_NOTICES.md','install.command','install.sh','install.cmd','scripts']) {
    await fs.cp(path.join(root, entry), path.join(packageDir, entry), { recursive: true });
  }
  const manifestFile = path.join(packageDir, 'plugin.json');
  const manifest = JSON.parse(await fs.readFile(manifestFile));
  const data = path.join(dir, 'sidecar_data');
  await fs.writeFile(data, 'existing context');
  let checks = 0;
  const install = async (version, operation) => {
    await fs.writeFile(manifestFile, JSON.stringify({ ...manifest, version }));
    const before = checks;
    const result = await installPlugin({ packageDir, configDir, ensureAppClosed: async () => { checks++; },
      confirm(plan) { assert.equal(plan.operation, operation); return true; } });
    assert.equal(checks - before, 2);
    assert.ok(JSON.parse(await fs.readFile(path.join(result.destination, 'hooks.json')))['gemini-bridge-route'].PreInvocation);
    assert.equal(JSON.parse(await fs.readFile(path.join(result.destination, 'plugin.json'))).version, version);
    if (result.installed) {
      assert.equal(JSON.parse(await fs.readFile(path.join(result.backup, 'plugin.json'))).version, result.installed);
    }
    return result;
  };
  await install('1.3.3', '首次安装');
  await install('1.3.4', '升级');
  await install('1.3.4', '重装');
  const last = await install('1.3.3', '降级');
  const entry='src/pre-invocation.mjs';
  await fs.rm(path.join(packageDir,entry));
  await assert.rejects(installPlugin({packageDir,configDir,ensureAppClosed:async()=>{},confirm:()=>true}),{code:'ENOENT'});
  await fs.copyFile(path.join(root,entry),path.join(packageDir,entry));
  await fs.rm(path.join(packageDir, 'vendor/gemini-app2api/src/gateway/outbound-proxy.mjs'));
  await assert.rejects(installPlugin({ packageDir, configDir, ensureAppClosed: async () => {}, confirm: () => true }),
    { code: 'ERR_MODULE_NOT_FOUND' });
  assert.equal(JSON.parse(await fs.readFile(path.join(last.destination, 'plugin.json'))).version, '1.3.3');
  assert.equal(await fs.readFile(data, 'utf8'), 'existing context');
});

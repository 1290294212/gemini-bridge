import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { pluginName } from '../src/plugin-info.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const execute = promisify(execFile);
const runtimeEntries = ['plugin.json', 'hooks.json', 'sidecars', 'src', 'vendor', 'panel', 'assets', 'README.md', 'LICENSE',
  'THIRD_PARTY_NOTICES.md', 'install.command', 'install.sh', 'install.cmd', 'scripts/install.mjs'];
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function compareVersions(left, right) {
  const a = semver.exec(left), b = semver.exec(right);
  if (!a || !b) throw Error('无法比较插件版本。');
  for (let i = 1; i <= 3; i++) {
    if (a[i] !== b[i]) return BigInt(a[i]) > BigInt(b[i]) ? 1 : -1;
  }
  if (a[4] === b[4]) return 0;
  if (!a[4] || !b[4]) return a[4] ? -1 : 1;
  const before = a[4].split('.'), after = b[4].split('.');
  for (let i = 0; i < Math.min(before.length, after.length); i++) {
    if (before[i] === after[i]) continue;
    const numericBefore = /^\d+$/.test(before[i]), numericAfter = /^\d+$/.test(after[i]);
    if (numericBefore && numericAfter) return BigInt(before[i]) > BigInt(after[i]) ? 1 : -1;
    if (numericBefore !== numericAfter) return numericBefore ? -1 : 1;
    return before[i] > after[i] ? 1 : -1;
  }
  return Math.sign(before.length - after.length);
}

async function readManifest(directory) {
  const manifest = JSON.parse(await fs.readFile(path.join(directory, 'plugin.json'), 'utf8'));
  if (manifest.name !== pluginName || !semver.test(manifest.version)) throw Error('插件清单或版本不匹配。');
  return manifest;
}

async function installationPlan(packageDir, destination) {
  const incoming = await readManifest(packageDir);
  const target = await fs.realpath(destination).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return destination;
  });
  if (path.relative(await fs.realpath(packageDir), target) === '') throw Error('请从解压目录运行安装助手。');
  let installed = null;
  try {
    const stat = await fs.lstat(destination);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('目标不是普通插件目录。');
    installed = await readManifest(destination);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (await fs.lstat(destination).catch(e => { if (e.code !== 'ENOENT') throw e; })) {
      throw Error('已有插件目录缺少清单，请先确认其内容。');
    }
  }
  const diff = installed ? compareVersions(incoming.version, installed.version) : 0;
  return { incoming: incoming.version, installed: installed?.version ?? null,
    operation: !installed ? '首次安装' : diff > 0 ? '升级' : diff < 0 ? '降级' : '重装' };
}

async function assertPackageTree(filename) {
  const stat = await fs.lstat(filename);
  if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw Error('安装包包含不支持的文件类型。');
  if (stat.isDirectory()) {
    for (const name of await fs.readdir(filename)) await assertPackageTree(path.join(filename, name));
  }
}

export async function installPlugin({ packageDir = source, configDir, ensureAppClosed, confirm }) {
  const pluginsDir = path.join(configDir, 'plugins');
  const destination = path.join(pluginsDir, pluginName);
  const plan = await installationPlan(packageDir, destination);
  if (!await confirm(plan, destination)) return { ...plan, cancelled: true };
  await ensureAppClosed();
  await fs.mkdir(pluginsDir, { recursive: true });
  const lock = path.join(configDir, '.gemini-bridge-install.lock');
  const lease = await fs.open(lock, 'wx').catch(error => {
    if (error.code === 'EEXIST') throw Error(`已有安装锁 ${lock}。请先确认其他安装助手已退出。`);
    throw error;
  });
  let staging, backup;
  let backupSaved = false;
  try {
    // Stage outside the watched plugins directory and on the same volume.
    staging = await fs.mkdtemp(path.join(configDir, '.gemini-bridge-install-'));
    const staged = path.join(staging, 'plugin');
    backup = path.join(staging, 'previous');
    for (const entry of runtimeEntries) {
      const filename = path.join(packageDir, entry);
      await assertPackageTree(filename);
      await fs.cp(filename, path.join(staged, entry), { recursive: true, force: false, errorOnExist: true });
    }
    for (const entry of ['src/main.mjs', 'src/pre-invocation.mjs', 'sidecars/bridge/sidecar.json', 'panel/index.html']) {
      if (!(await fs.stat(path.join(staged, entry))).isFile()) throw Error('安装包文件不完整。');
    }
    // Import only. main.mjs does not start the Sidecar when imported.
    await import(pathToFileURL(path.join(staged, 'src/main.mjs')).href);
    await ensureAppClosed();
    const current = await installationPlan(packageDir, destination);
    if (current.installed !== plan.installed) throw Error('安装目标在准备期间发生变化，请重新运行。');
    if (plan.installed) {
      await fs.rename(destination, backup);
      backupSaved = true;
    }
    try { await fs.rename(staged, destination); }
    catch (error) {
      if (backupSaved) {
        try { await fs.rename(backup, destination); backupSaved = false; }
        catch { throw Error(`自动回退失败，旧版备份位于 ${backup}`); }
      }
      throw error;
    }
    return { ...plan, destination, backup: backupSaved ? backup : null };
  } finally {
    if (staging && !backupSaved) await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    await lease.close().catch(() => {});
    await fs.unlink(lock).catch(() => {});
  }
}

async function findApp(override) {
  const home = os.homedir(), env = process.env;
  const candidates = process.platform === 'darwin'
    ? [path.join('/Applications', 'Antigravity.app'), path.join(home, 'Applications', 'Antigravity.app')]
    : process.platform === 'win32'
      ? [process.execPath, ...[env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs'), env.ProgramFiles, env['ProgramFiles(x86)']]
        .filter(Boolean).map(dir => path.join(dir, 'Antigravity', 'Antigravity.exe'))]
      : ['/opt/Antigravity/antigravity', '/opt/antigravity/antigravity', '/usr/bin/antigravity', '/usr/local/bin/antigravity'];
  for (const candidate of override ? [override] : candidates) {
    if (process.platform === 'win32' && path.basename(candidate).toLowerCase() !== 'antigravity.exe') continue;
    const executable = process.platform === 'darwin' && candidate.endsWith('.app')
      ? path.join(candidate, 'Contents', 'MacOS', 'Antigravity') : candidate;
    if (await fs.stat(executable).then(s => s.isFile(), () => false)) return await fs.realpath(executable);
  }
  throw Error('未找到 Antigravity App。请重新运行安装助手，并用 --app 指定已安装的 App 或可执行文件。');
}

export function isAntigravityProcess(command, app, platform = process.platform) {
  if (command === app || command.startsWith(`${app} `) || command.startsWith(`"${app}"`)) return true;
  if (platform === 'darwin') {
    return /^\/(?:(?!\.app\/Contents\/).)+\.app\/Contents\/(?:MacOS\/Antigravity|Resources\/bin\/language_server)(?:\s|$)/.test(command);
  }
  return /^\/.*\/(?:antigravity|Antigravity)(?:\s|$)/.test(command);
}

async function ensureAppClosed(app) {
  const options = { timeout: 6000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 };
  if (process.platform === 'win32') {
    // The launcher itself can be the Electron executable in Node mode.
    const { stdout } = await execute('tasklist.exe', ['/FI', 'IMAGENAME eq Antigravity.exe', '/FO', 'CSV', '/NH'], options);
    for (const row of stdout.split(/\r?\n/)) {
      const match = /^"Antigravity\.exe","(\d+)"/i.exec(row.trim());
      if (match && Number(match[1]) !== process.pid) throw Error('请从托盘完全退出 Antigravity，再运行安装助手。');
    }
    return;
  }
  const { stdout } = await execute('ps', ['-axww', '-o', 'pid=', '-o', 'command='], options);
  for (const row of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(row);
    if (!match || Number(match[1]) === process.pid) continue;
    if (isAntigravityProcess(match[2], app)) {
      throw Error('请完全退出 Antigravity，再运行安装助手。');
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  const index = args.indexOf('--app');
  if (index >= 0 && (!args[index + 1] || args[index + 1].startsWith('--'))) throw Error('--app 需要实际的 App 路径。');
  const app = await findApp(index < 0 ? undefined : path.resolve(args[index + 1] ?? ''));
  const configDir = path.join(os.homedir(), '.gemini', 'config');
  const assumeYes = args.includes('--yes');
  const allowDowngrade = args.includes('--allow-downgrade');
  console.log(`检测到 ${process.platform} 上的 Antigravity\n${app}`);
  const result = await installPlugin({ configDir, ensureAppClosed: () => ensureAppClosed(app), async confirm(plan, destination) {
    console.log(`${plan.operation}  ${plan.installed ?? '未安装'} → ${plan.incoming}\n${destination}`);
    if (args.includes('--dry-run')) return false;
    if (plan.operation === '降级' && !allowDowngrade && assumeYes) throw Error('降级须显式传入 --allow-downgrade。');
    if (assumeYes) return true;
    const input = createInterface({ input: process.stdin, output: process.stdout });
    try { return /^y(?:es)?$/i.test((await input.question('确认继续 [y/N] ')).trim()); }
    finally { input.close(); }
  } });
  if (result.cancelled) return;
  console.log(`已${result.operation} ${pluginName} v${result.incoming}。`);
  if (result.backup) console.log(`原插件备份：${result.backup}`);
  console.log('请启动 Antigravity，在「插件 → 已安装」中启用插件和 Sidecar。');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}

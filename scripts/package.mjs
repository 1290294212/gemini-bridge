// Reproducible allowlist: source and runtime archives never inherit local state.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distributionName = 'gemini-bridge-for-antigravity';
const runtimeRoots = ['plugin.json', 'hooks.json', 'sidecars', 'src', 'vendor', 'panel', 'assets', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md'];
const installers = ['install.command', 'install.sh', 'install.cmd', 'scripts/install.mjs'];
const sourceExtras = ['test', 'scripts/package.mjs', 'scripts/vendor.mjs', 'scripts/runtime-overrides.json', 'package.json',
  '.gitignore', '.gitattributes', 'CHANGELOG.md', 'docs/VALIDATION.md', 'docs/STYLE_HANDOFF.md'];
const sensitive = /(?:\b(?:ya29\.[A-Za-z0-9_-]{20,}|1\/\/[0-9A-Za-z_-]{30,})|\b(?:access_token|refresh_token|accessToken|refreshToken)\s*[:=]\s*['"][A-Za-z0-9_-]{8,}['"]|\/Users\/[^/\s"']+\/(?:Documents\/Codex|\.gemini\/)|\/var\/folders\/)/;

async function filesUnder(root, name, { optional = false } = {}) {
  const filename = path.join(root, name);
  let stat;
  try { stat = await fs.lstat(filename); }
  catch (error) { if (optional && error.code === 'ENOENT') return []; throw error; }
  if (stat.isSymbolicLink()) throw new Error('Symlinks are not distributable: ' + name);
  if (stat.isFile()) return [name];
  if (!stat.isDirectory()) throw new Error('Unsupported package entry: ' + name);
  const out = [];
  for (const item of (await fs.readdir(filename)).sort()) {
    if (/^(?:node_modules|private|state|\.git|\.DS_Store|coverage)$/.test(item)) continue;
    out.push(...await filesUnder(root, path.posix.join(name, item)));
  }
  return out;
}

export async function packagePlugin({ root = defaultRoot, outputDir } = {}) {
  if (!outputDir) throw new Error('Explicit outputDir required');
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'plugin.json'), 'utf8'));
  if (manifest.name !== distributionName || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(manifest.version)) {
    throw new Error('Unexpected plugin identity/version');
  }
  const runtimeFiles = (await Promise.all([...runtimeRoots, ...installers].map(name => filesUnder(root, name)))).flat().sort();
  for (const file of runtimeFiles) {
    const buffer = await fs.readFile(path.join(root, file));
    if (/\.(?:mjs|js|cjs|json|md|html|css)$/.test(file) && sensitive.test(buffer.toString('utf8'))) {
      throw new Error('Sensitive runtime content: ' + file);
    }
  }
  const extra = (await Promise.all(sourceExtras.map(name => filesUnder(root, name, { optional: true })))).flat();
  const sourceFiles = [...new Set([...runtimeFiles, ...extra])].sort();
  for (const file of extra) {
    if (sensitive.test(await fs.readFile(path.join(root, file), 'utf8'))) {
      throw new Error('Sensitive source content: ' + file);
    }
  }
  await fs.mkdir(outputDir, { recursive: true });
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), distributionName + '-package-'));
  const runtime = path.resolve(outputDir, `${distributionName}-${manifest.version}.zip`);
  const source = path.resolve(outputDir, `${distributionName}-${manifest.version}-source.zip`);
  try {
    const target = path.join(staging, distributionName);
    for (const file of sourceFiles) {
      const destination = path.join(target, file);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.copyFile(path.join(root, file), destination);
      await fs.chmod(destination, ['install.command', 'install.sh'].includes(file) ? 0o755 : 0o644);
      await fs.utimes(destination, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    }
    for (const [archive, files] of [[runtime, runtimeFiles], [source, sourceFiles]]) {
      await fs.rm(archive, { force: true });
      // Windows ships bsdtar, which selects ZIP output from the extension.
      const windows = process.platform === 'win32';
      execFileSync(windows ? 'tar.exe' : 'zip',
        windows ? ['-a', '-cf', archive, '-T', '-'] : ['-q', '-X', archive, '-@'], {
        cwd: staging, input: files.map(file => distributionName + '/' + file).join('\n') + '\n',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    }
    const checksums = path.resolve(outputDir, `${distributionName}-${manifest.version}-SHA256SUMS.txt`);
    const hashes = await Promise.all([runtime, source].map(async filename =>
      crypto.createHash('sha256').update(await fs.readFile(filename)).digest('hex') + '  ' + path.basename(filename)));
    await fs.writeFile(checksums, hashes.join('\n') + '\n');
    return { version: manifest.version, runtime, source, checksums, runtimeFiles: runtimeFiles.length, sourceFiles: sourceFiles.length };
  } finally { await fs.rm(staging, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outputDir = process.argv[2];
  console.log(JSON.stringify(await packagePlugin({ outputDir }), null, 2));
}

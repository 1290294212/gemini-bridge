import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { packagePlugin } from '../scripts/package.mjs';

function archiveEntries(filename) {
  const windows = process.platform === 'win32';
  return execFileSync(windows ? 'tar.exe' : 'unzip',
    windows ? ['-tf', filename] : ['-Z1', filename], { encoding: 'utf8' }).trim().split(/\r?\n/);
}

test('independent archives contain runtime closure and licenses, without developer state or credentials', async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-package-'));
  try {
    const root = path.join(temporary, 'source'), outputDir = path.join(temporary, 'output');
    for (const directory of ['src', 'panel', 'assets', 'sidecars/bridge', 'vendor/upstream', 'test', 'scripts']) {
      await fs.mkdir(path.join(root, directory), { recursive: true });
    }
    const files = {
      'hooks.json': '{}',
      'plugin.json': '{"name":"gemini-bridge-for-antigravity","displayName":"Gemini Bridge for Antigravity","version":"1.0.2","logo":"assets/gemini.svg"}',
      'src/main.mjs': 'export const ready = true;\n',
      'sidecars/bridge/sidecar.json': '{"command":"node","args":["../../src/main.mjs"]}',
      'panel/index.html': '<!doctype html><title>Gemini Bridge for Antigravity</title>',
      'assets/gemini.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M8 0 16 8 8 16 0 8Z"/></svg>',
      'vendor/upstream/LICENSE': 'MIT\n', 'LICENSE': 'Apache-2.0\n',
      'THIRD_PARTY_NOTICES.md': 'Pinned upstream notices\n',
      'README.md': 'Install from a directory.\n',
      'test/example.test.mjs': 'import "node:test";\n',
      'scripts/package.mjs': 'export const build = true;\n',
      'scripts/install.mjs': 'export const install = true;\n',
      'install.command': '#!/bin/sh\n',
      'install.sh': '#!/bin/sh\n',
      'install.cmd': '@echo off\r\n',
    };
    for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(root, name), text);
    await fs.mkdir(path.join(root, 'private'));
    await fs.writeFile(path.join(root, 'private/oauth-tokens.json'), '{"access_token":"DO_NOT_PACKAGE_ME"}');
    const result = await packagePlugin({ root, outputDir });
    assert.equal(result.version, '1.0.2');
    assert.equal(path.basename(result.runtime), 'gemini-bridge-for-antigravity-1.0.2.zip');
    const names = archiveEntries(result.runtime);
    const prefix = 'gemini-bridge-for-antigravity/';
    assert.ok(names.includes(prefix + 'src/main.mjs'));
    assert.ok(names.includes(prefix + 'hooks.json'));
    assert.ok(names.includes(prefix + 'assets/gemini.svg'));
    assert.ok(names.includes(prefix + 'vendor/upstream/LICENSE'));
    assert.ok(names.includes(prefix + 'LICENSE'));
    assert.ok(names.includes(prefix + 'THIRD_PARTY_NOTICES.md'));
    for (const name of ['install.command', 'install.sh', 'install.cmd', 'scripts/install.mjs']) {
      assert.ok(names.includes(prefix + name));
    }
    assert.ok(!names.some(name => name.includes('/test/') || name.includes('/scripts/package.mjs') || name.includes('/private/')));
    const sourceNames = archiveEntries(result.source);
    assert.ok(sourceNames.includes(prefix + 'test/example.test.mjs'));
    assert.ok(sourceNames.includes(prefix + 'assets/gemini.svg'));
    assert.ok(!sourceNames.some(name => /private|oauth-tokens/.test(name)));
    assert.match(await fs.readFile(result.checksums, 'utf8'), /^[a-f0-9]{64}  gemini-bridge-for-antigravity-/);
    await fs.writeFile(path.join(root, 'scripts/package.mjs'),
      'const ' + ['refresh', 'token'].join('_') + ' = "should-never-ship";');
    await assert.rejects(packagePlugin({ root, outputDir }), /Sensitive source content/);
    await fs.writeFile(path.join(root, 'scripts/package.mjs'), 'export const build = true;\n');
    await fs.writeFile(path.join(root, 'src/leaked.mjs'),
      'export const ' + ['access', 'token'].join('_') + ' = "not-public";');
    await assert.rejects(packagePlugin({ root, outputDir }), /Sensitive runtime content/);
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
});

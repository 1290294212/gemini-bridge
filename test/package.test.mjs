import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { packagePlugin } from '../scripts/package.mjs';

test('independent archives contain runtime closure and licenses, without developer state or credentials', async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-package-'));
  try {
    const root = path.join(temporary, 'source'), outputDir = path.join(temporary, 'output');
    for (const directory of ['src', 'panel', 'sidecars/bridge', 'vendor/upstream', 'test', 'scripts']) {
      await fs.mkdir(path.join(root, directory), { recursive: true });
    }
    const files = {
      'plugin.json': '{"name":"gemini-bridge","version":"0.1.0-beta.1"}',
      'src/main.mjs': 'export const ready = true;\n',
      'sidecars/bridge/sidecar.json': '{"command":"node","args":["../../src/main.mjs"]}',
      'panel/index.html': '<!doctype html><title>Gemini Bridge</title>',
      'vendor/upstream/LICENSE': 'MIT\n', 'LICENSE': 'Apache-2.0\n',
      'THIRD_PARTY_NOTICES.md': 'Pinned upstream notices\n',
      'README.md': 'Install from a directory.\n',
      'test/example.test.mjs': 'import "node:test";\n',
      'scripts/package.mjs': 'export const build = true;\n',
    };
    for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(root, name), text);
    await fs.mkdir(path.join(root, 'private'));
    await fs.writeFile(path.join(root, 'private/oauth-tokens.json'), '{"access_token":"DO_NOT_PACKAGE_ME"}');
    const result = await packagePlugin({ root, outputDir });
    assert.equal(result.version, '0.1.0-beta.1');
    const names = execFileSync('unzip', ['-Z1', result.runtime], { encoding: 'utf8' }).trim().split('\n');
    assert.ok(names.includes('gemini-bridge/src/main.mjs'));
    assert.ok(names.includes('gemini-bridge/vendor/upstream/LICENSE'));
    assert.ok(names.includes('gemini-bridge/LICENSE'));
    assert.ok(names.includes('gemini-bridge/THIRD_PARTY_NOTICES.md'));
    assert.ok(!names.some(name => name.includes('/test/') || name.includes('/scripts/') || name.includes('/private/')));
    const sourceNames = execFileSync('unzip', ['-Z1', result.source], { encoding: 'utf8' }).trim().split('\n');
    assert.ok(sourceNames.includes('gemini-bridge/test/example.test.mjs'));
    assert.ok(!sourceNames.some(name => /private|oauth-tokens/.test(name)));
    assert.match(await fs.readFile(result.checksums, 'utf8'), /^[a-f0-9]{64}  gemini-bridge-/);
    await fs.writeFile(path.join(root, 'scripts/package.mjs'),
      'const ' + ['refresh', 'token'].join('_') + ' = "should-never-ship";');
    await assert.rejects(packagePlugin({ root, outputDir }), /Sensitive source content/);
    await fs.writeFile(path.join(root, 'scripts/package.mjs'), 'export const build = true;\n');
    await fs.writeFile(path.join(root, 'src/leaked.mjs'),
      'export const ' + ['access', 'token'].join('_') + ' = "not-public";');
    await assert.rejects(packagePlugin({ root, outputDir }), /Sensitive runtime content/);
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const { createVault } = await import('../src/vault.mjs').catch(() => ({}));
const ID = '12345678-1234-4234-8234-123456789abc';
async function fixture(t) {
  assert.equal(typeof createVault, 'function', 'private file vault must exist');
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'bridge-vault-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, vault: await createVault({ dataDir: path.join(root, 'private') }) };
}

test('vault persists account records privately across instances and removes them', async t => {
  const { root, vault } = await fixture(t);
  const mockToken = 'fixture-secret';
  const record = { id: ID, tokens: { accessToken: mockToken } };
  await vault.write(ID, record);
  assert.deepEqual(await vault.load(), [record]);
  const another = await createVault({ dataDir: path.join(root, 'private') });
  assert.deepEqual(await another.load(), [record]);
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(path.join(root, 'private'))).mode & 0o777, 0o700);
    assert.equal((await fs.stat(path.join(root, 'private', 'accounts'))).mode & 0o777, 0o700);
    assert.equal((await fs.stat(path.join(root, 'private', 'accounts', `${ID}.json`))).mode & 0o777, 0o600);
  }
  assert.equal(vault.storageProtection.encrypted, false);
  assert.equal(vault.storageProtection.keychain, false);
  await vault.remove(ID);
  assert.deepEqual(await another.load(), []);
});

test('vault rejects traversal and symlink targets without changing the target', async t => {
  const { root, vault } = await fixture(t);
  await assert.rejects(vault.write('../escape', {}), { code: 'INVALID_ACCOUNT_ID' });
  const target = path.join(root, 'unrelated.json');
  await fs.writeFile(target, '{"unchanged":true}');
  await fs.symlink(target, path.join(root, 'private', 'accounts', `${ID}.json`));
  await assert.rejects(vault.write(ID, { id: ID }), { code: 'UNSAFE_CREDENTIAL_PATH' });
  await assert.rejects(vault.load(), { code: 'UNSAFE_CREDENTIAL_PATH' });
  await assert.rejects(vault.remove(ID), { code: 'UNSAFE_CREDENTIAL_PATH' });
  assert.equal(await fs.readFile(target, 'utf8'), '{"unchanged":true}');
});

test('vault rejects symlink data directories and oversized or malformed records', async t => {
  const { root, vault } = await fixture(t);
  await fs.symlink(path.join(root, 'private'), path.join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(createVault({ dataDir: path.join(root, 'alias') }), { code: 'UNSAFE_CREDENTIAL_PATH' });
  await assert.rejects(vault.write(ID, { oversized: 'x'.repeat(1024 * 1024) }), { code: 'CREDENTIAL_STORE_INVALID' });
  await fs.writeFile(path.join(root, 'private', 'accounts', `${ID}.json`), 'not json');
  await assert.rejects(vault.load(), { code: 'CREDENTIAL_STORE_INVALID' });
});

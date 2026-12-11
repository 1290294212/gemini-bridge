/** Permission-protected local storage. This is deliberately NOT advertised as encryption. */
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_BYTES = 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fault = code => Object.assign(new Error(code), { code, status: 500 });
const unsafe = () => { throw fault('UNSAFE_CREDENTIAL_PATH'); };
const protection = Object.freeze({
  kind: 'file-permissions', encrypted: false, keychain: false,
  fileMode: '0600', directoryMode: '0700', permissionsEnforced: process.platform !== 'win32',
  description: process.platform === 'win32'
    ? 'Plain local credential files; access relies on the data directory Windows ACL. This plugin does not manage Windows ACLs.'
    : 'Plain local credential files protected by operating system file permissions. This plugin does not encrypt credentials or use Keychain.',
});

async function guardDirectories(directory) {
  const resolved = path.resolve(directory);
  let cursor = path.parse(resolved).root;
  for (const part of resolved.slice(cursor.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    const stat = await fs.lstat(cursor);
    if (stat.isSymbolicLink() || !stat.isDirectory()) unsafe();
  }
}
async function privateDirectory(directory) {
  // Check existing ancestors before mkdir so a symlink cannot redirect the creation.
  let ancestor = directory;
  while (true) {
    try { await fs.lstat(ancestor); break; }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      ancestor = parent;
    }
  }
  await guardDirectories(ancestor);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await guardDirectories(directory);
  await fs.chmod(directory, 0o700);
}
async function guardFile(filename, { missing = false } = {}) {
  try {
    const stat = await fs.lstat(filename);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) unsafe();
    return stat;
  } catch (error) {
    if (missing && error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function createVault({ dataDir }) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw fault('INVALID_DATA_DIRECTORY');
  const root = path.resolve(dataDir), directory = path.join(root, 'accounts');
  await privateDirectory(root);
  await privateDirectory(directory);
  const filenameFor = id => {
    if (typeof id !== 'string' || !UUID.test(id)) throw fault('INVALID_ACCOUNT_ID');
    return path.join(directory, `${id}.json`);
  };
  const guard = () => guardDirectories(directory);

  async function write(id, record) {
    const filename = filenameFor(id);
    let bytes;
    try { bytes = Buffer.from(JSON.stringify(record)); }
    catch { throw fault('CREDENTIAL_STORE_INVALID'); }
    if (bytes.length > MAX_BYTES) throw fault('CREDENTIAL_STORE_INVALID');
    await guard();
    await guardFile(filename, { missing: true });
    const temporary = path.join(directory, `.${id}.${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close(); handle = null;
      await guard();
      await guardFile(filename, { missing: true });
      await fs.rename(temporary, filename);
    } finally {
      await handle?.close().catch(() => {});
      await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
  async function load() {
    await guard();
    const names = (await fs.readdir(directory)).filter(name => name.endsWith('.json')).sort();
    const records = [];
    for (const name of names) {
      const id = name.slice(0, -5), filename = filenameFor(id);
      const stat = await guardFile(filename);
      if (stat.size > MAX_BYTES) throw fault('CREDENTIAL_STORE_INVALID');
      let handle;
      try {
        handle = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        const opened = await handle.stat();
        if (!opened.isFile() || opened.nlink !== 1 || opened.size > MAX_BYTES) unsafe();
        await handle.chmod(0o600);
        const raw = await handle.readFile('utf8');
        if (Buffer.byteLength(raw) > MAX_BYTES) throw fault('CREDENTIAL_STORE_INVALID');
        let record;
        try { record = JSON.parse(raw); } catch { throw fault('CREDENTIAL_STORE_INVALID'); }
        if (!record || typeof record !== 'object' || Array.isArray(record) || record.id !== id) throw fault('CREDENTIAL_STORE_INVALID');
        records.push(record);
      } finally { await handle?.close(); }
    }
    return records;
  }
  async function remove(id) {
    const filename = filenameFor(id);
    await guard();
    if (await guardFile(filename, { missing: true })) await fs.unlink(filename);
  }
  return { write, load, remove, storageProtection: protection };
}

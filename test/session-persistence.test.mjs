import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const { createPersistentContinuationStore } = await import('../src/session-persistence.mjs').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND') return {};
  throw error;
});
const request = (accountId = 'account-one', conversationId = 'host-one') => ({
  accountId, conversationId, model: 'gemini-neon', thinking: 1,
  hostContext: {
    systemInstruction: { parts: [{ text: 'private source rules never saved' }] },
    tools: [], contents: [{ role: 'user', parts: [{ text: 'private source prompt never saved' }] }],
  },
});
const assistant = { role: 'model', parts: [{ text: 'private assistant text never saved' }] };
const handle = id => ({ conversationId: id, bytes: Buffer.from(`opaque-${id}`) });
const next = base => ({
  ...structuredClone(base),
  hostContext: { ...structuredClone(base.hostContext), contents: [
    ...structuredClone(base.hostContext.contents), structuredClone(assistant),
    { role: 'user', parts: [{ text: 'Continue.' }] },
  ] },
});
const commit = (store, base, id = 'remote-one') => {
  const ticket = store.begin(base);
  assert.equal(store.commit(ticket, { handle: handle(id), assistant }), true);
  return ticket;
};
async function fixture(t, storeOptions = {}) {
  assert.equal(typeof createPersistentContinuationStore, 'function', 'persistent continuation factory must exist');
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'bridge-sessions-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const dataDir = path.join(root, 'private');
  const store = await createPersistentContinuationStore({ dataDir, storeOptions });
  const directory = path.join(dataDir, 'sessions', 'accounts');
  return { root, dataDir, directory, store };
}
const filenames = async directory => (await fs.readdir(directory)).filter(name => name.endsWith('.json'));
const reopen = dataDir => createPersistentContinuationStore({ dataDir });

test('queued account catch-up survives restart without storing any of the missing messages', async t => {
  const { dataDir, directory, store } = await fixture(t);
  const base = request(), latest = next(base);
  commit(store, base);
  latest.hostContext.contents.push(
    { role: 'model', parts: [{ text: 'Catch-up-only private reply.' }] },
    { role: 'user', parts: [{ text: 'Pick up the next task.' }] },
  );
  store.markCatchUp({ ...base, geminiConversationId: 'remote-one' });
  await store.flush();
  const [file] = await filenames(directory);
  assert.doesNotMatch(await fs.readFile(path.join(directory, file), 'utf8'), /Catch-up-only|private source/);
  const restored = await reopen(dataDir);
  const ticket = restored.begin(latest);
  assert.equal(ticket.reason, 'account_catch_up');
  assert.deepEqual(ticket.deltaContext.contents, latest.hostContext.contents.slice(2));
});

test('legacy queued full sync is consumed as an incremental intent after upgrade', async t => {
  const { dataDir, directory, store } = await fixture(t);
  const base = request();
  commit(store, base);
  await store.flush();
  const [name] = await filenames(directory);
  const filename = path.join(directory, name);
  const legacy = JSON.parse(await fs.readFile(filename, 'utf8'));
  legacy.checkpoint.syncPending = true;
  await fs.writeFile(filename, JSON.stringify(legacy));
  const restored = await reopen(dataDir);
  const progress = restored.getMapping(base);
  assert.equal(progress.syncPending, false);
  assert.equal(progress.catchUpPending, true);
  const latest = next(base);
  const ticket = restored.begin(latest);
  assert.equal(ticket.mode, 'continued');
  assert.deepEqual(ticket.deltaContext.contents, latest.hostContext.contents.slice(-1));
  assert.equal(ticket.continuation.expectedConvId, 'remote-one');
});

test('explicit initialization survives restart and restores the previous checkpoint when preflight aborts', async t => {
  const { dataDir, store } = await fixture(t);
  const base = request(), scope = { ...base, geminiConversationId: 'remote-one' };
  commit(store, base);
  store.markInitialization(scope);
  await store.flush();
  const restored = await reopen(dataDir);
  const before = restored.getMapping(base);
  assert.equal(before.initializePending, true);
  const ticket = restored.begin(next(base));
  assert.equal(ticket.mode, 'full');
  assert.equal(ticket.reason, 'manual_sync');
  assert.equal(ticket.continuation, undefined);
  restored.abort(ticket, { notSent: true });
  assert.deepEqual(restored.getMapping(base), before);
});

test('private session checkpoints restore the same remote conversation and omit source content', async t => {
  const { dataDir, directory, store } = await fixture(t);
  const base = request();
  commit(store, base);
  await store.flush();
  const names = await filenames(directory);
  assert.equal(names.length, 1);
  const filename = path.join(directory, names[0]);
  assert.match(names[0], /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.json$/);
  const raw = await fs.readFile(filename, 'utf8');
  assert.ok(!raw.includes('private source'));
  assert.ok(!raw.includes('private assistant'));
  const restored = await reopen(dataDir);
  const ticket = restored.begin(next(base));
  assert.equal(ticket.mode, 'continued');
  assert.equal(ticket.continuation.expectedConvId, 'remote-one');
  assert.deepEqual(ticket.continuation.bytes, handle('remote-one').bytes);
  if (process.platform !== 'win32') {
    for (const dir of [path.join(dataDir, 'sessions'), directory]) {
      assert.equal((await fs.stat(dir)).mode & 0o777, 0o700);
    }
    assert.equal((await fs.stat(filename)).mode & 0o777, 0o600);
  }
});

test('pending checkpoint restart blocks automatic replay and supports an explicit reset', async t => {
  const { dataDir, store } = await fixture(t);
  const base = request();
  store.begin(base);
  await store.flush();
  const restored = await reopen(dataDir);
  const mapping = restored.getMapping(base);
  assert.equal(mapping.status, 'blocked');
  assert.equal(mapping.requiresSync, true);
  assert.throws(() => restored.begin(base), { code: 'CONTEXT_SYNC_REQUIRED' });
  assert.throws(() => restored.markCatchUp({ ...base, geminiConversationId: null }), { code: 'CONTEXT_SYNC_REQUIRED' });
  restored.invalidate(base);
  assert.equal(restored.begin(base).mode, 'full');
});

test('explicit reset removes only its account and host scope from disk', async t => {
  const { dataDir, directory, store } = await fixture(t);
  const first = request(), other = request('account-two');
  commit(store, first, 'remote-one');
  commit(store, other, 'remote-two');
  await store.flush();
  assert.equal((await filenames(directory)).length, 2);
  store.invalidate(first, { forgetProgress: true });
  await store.flush();
  assert.equal((await filenames(directory)).length, 1);
  const restored = await reopen(dataDir);
  assert.equal(restored.getMapping(first).status, 'unmapped');
  assert.equal(restored.begin(next(other)).continuation.expectedConvId, 'remote-two');
});

test('unchanged checkpoints are not rewritten across flushes or reopening', async t => {
  const { dataDir, store } = await fixture(t);
  commit(store, request());
  const rename = fs.rename.bind(fs);
  let writes = 0;
  t.mock.method(fs, 'rename', async (...args) => { writes++; return rename(...args); });
  await store.flush();
  assert.equal(writes, 1);
  await store.flush();
  await (await reopen(dataDir)).flush();
  assert.equal(writes, 1);
});

test('flush captures pending state at call time and serializes the following committed state', async t => {
  const { dataDir, directory, store } = await fixture(t);
  const base = request(), ticket = store.begin(base);
  const rename = fs.rename.bind(fs);
  let signal;
  const firstWritten = new Promise(resolve => { signal = resolve; });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  let writes = 0;
  t.mock.method(fs, 'rename', async (...args) => {
    await rename(...args);
    writes++;
    if (writes === 1) { signal(); await gate; }
  });
  const pendingFlush = store.flush();
  assert.equal(store.commit(ticket, { handle: handle('remote-one'), assistant }), true);
  const committedFlush = store.flush();
  await firstWritten;
  assert.equal((await filenames(directory)).length, 1);
  assert.equal((await reopen(dataDir)).getMapping(base).status, 'blocked');
  assert.equal(writes, 1, 'commit flush must wait for pending flush');
  release();
  await Promise.all([pendingFlush, committedFlush]);
  assert.equal(writes, 2);
  assert.equal((await reopen(dataDir)).begin(next(base)).continuation.expectedConvId, 'remote-one');
});

test('a failed flush is reported without raw details and the next flush retries', async t => {
  const { dataDir, store } = await fixture(t);
  const base = request();
  commit(store, base);
  const rename = fs.rename.bind(fs);
  let attempts = 0;
  t.mock.method(fs, 'rename', async (...args) => {
    if (++attempts === 1) throw Object.assign(new Error('sensitive raw storage path'), { code: 'EIO' });
    return rename(...args);
  });
  await assert.rejects(store.flush(), {
    code: 'CONTINUATION_STORAGE_FAILED', message: 'CONTINUATION_STORAGE_FAILED',
  });
  await store.flush();
  assert.equal(attempts, 2);
  assert.equal((await reopen(dataDir)).begin(next(base)).continuation.expectedConvId, 'remote-one');
});

test('malformed checkpoint files, mismatched scopes, and invalid private schemas fail closed', async t => {
  for (const scenario of ['json', 'scope', 'schema', 'outer']) {
    await t.test(scenario, async t => {
      const { dataDir, directory, store } = await fixture(t);
      commit(store, request());
      await store.flush();
      const filename = path.join(directory, (await filenames(directory))[0]);
      const record = JSON.parse(await fs.readFile(filename, 'utf8'));
      if (scenario === 'scope') record.checkpoint.conversationId = 'another-host';
      if (scenario === 'schema') record.checkpoint = {
        accountId: record.checkpoint.accountId, conversationId: record.checkpoint.conversationId,
      };
      if (scenario === 'outer') record.history = 'unapproved raw history';
      await fs.writeFile(filename, scenario === 'json' ? 'not json' : JSON.stringify(record));
      await assert.rejects(reopen(dataDir), {
        code: 'CONTINUATION_STORAGE_INVALID', message: 'CONTINUATION_STORAGE_INVALID',
      });
    });
  }
});

test('symlink checkpoint files and session directories fail closed without changing their targets', async t => {
  for (const scenario of ['file', 'directory']) {
    await t.test(scenario, async t => {
      const { root, dataDir, directory, store } = await fixture(t);
      commit(store, request());
      await store.flush();
      if (scenario === 'file') {
        const filename = path.join(directory, (await filenames(directory))[0]);
        const target = path.join(root, 'unrelated.json');
        const original = await fs.readFile(filename, 'utf8');
        await fs.writeFile(target, original);
        await fs.unlink(filename);
        await fs.symlink(target, filename);
        await assert.rejects(reopen(dataDir), error => error.code?.startsWith('CONTINUATION_STORAGE_'));
        assert.equal(await fs.readFile(target, 'utf8'), original);
      } else {
        const target = path.join(root, 'relocated-sessions');
        await fs.rename(path.join(dataDir, 'sessions'), target);
        await fs.symlink(target, path.join(dataDir, 'sessions'), process.platform === 'win32' ? 'junction' : 'dir');
        await assert.rejects(reopen(dataDir), error => error.code?.startsWith('CONTINUATION_STORAGE_'));
        assert.equal((await filenames(path.join(target, 'accounts'))).length, 1);
      }
    });
  }
});

test('existing storage enforces the 256 checkpoint and per-file byte limits', async t => {
  for (const scenario of ['count', 'size']) {
    await t.test(scenario, async t => {
      const { dataDir, directory } = await fixture(t);
      if (scenario === 'count') {
        await Promise.all(Array.from({ length: 257 }, async () => {
          const id = randomUUID();
          await fs.writeFile(path.join(directory, `${id}.json`), JSON.stringify({ id, checkpoint: {} }));
        }));
      } else {
        const id = randomUUID();
        await fs.writeFile(path.join(directory, `${id}.json`), 'x'.repeat(1024 * 1024 + 1));
      }
      await assert.rejects(reopen(dataDir), {
        code: 'CONTINUATION_STORAGE_INVALID', message: 'CONTINUATION_STORAGE_INVALID',
      });
    });
  }
});

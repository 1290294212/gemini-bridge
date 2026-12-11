import { createHash } from 'node:crypto';
import path from 'node:path';
import { ContinuationStore } from './continuation.mjs';
import { createVault } from './vault.mjs';

const MAX_RECORDS = 256;
const fault = code => Object.assign(new Error(code), { code, status: 500 });
const invalid = () => { throw fault('CONTINUATION_STORAGE_INVALID'); };
const storageFault = error => fault([
  'CREDENTIAL_STORE_INVALID', 'INVALID_ACCOUNT_ID', 'UNSAFE_CREDENTIAL_PATH',
  'CONTINUATION_STORAGE_INVALID',
].includes(error?.code) ? 'CONTINUATION_STORAGE_INVALID' : 'CONTINUATION_STORAGE_FAILED');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function recordId(checkpoint) {
  if (!object(checkpoint)
    || typeof checkpoint.accountId !== 'string' || !checkpoint.accountId.length
    || typeof checkpoint.conversationId !== 'string' || !checkpoint.conversationId.length) invalid();
  const bytes = createHash('sha256').update(JSON.stringify([
    checkpoint.accountId, checkpoint.conversationId,
  ])).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function checkpointRecords(snapshot) {
  if (!object(snapshot) || snapshot.version !== 2 || !Array.isArray(snapshot.records)
    || snapshot.records.length > MAX_RECORDS) invalid();
  const records = new Map();
  for (const checkpoint of snapshot.records) {
    const id = recordId(checkpoint);
    if (records.has(id)) invalid();
    // Serialize now so later in-memory changes cannot alter queued writes.
    records.set(id, JSON.stringify({ id, checkpoint }));
  }
  return records;
}

/** Private, explicit checkpoints; the store owns validation of checkpoint contents. */
export async function createPersistentContinuationStore({ dataDir, storeOptions = {} }) {
  let vault, stored;
  try {
    if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) invalid();
    vault = await createVault({ dataDir: path.join(dataDir, 'sessions') });
    stored = await vault.load();
  } catch (error) { throw storageFault(error); }

  let store, committed;
  try {
    if (stored.length > MAX_RECORDS) invalid();
    for (const record of stored) {
      if (!object(record) || Object.keys(record).length !== 2
        || !Object.hasOwn(record, 'id') || !Object.hasOwn(record, 'checkpoint')
        || record.id !== recordId(record.checkpoint)) invalid();
    }
    const snapshot = { version: 2, records: stored.map(record => record.checkpoint) };
    committed = checkpointRecords(snapshot);
    store = new ContinuationStore({ ...storeOptions, snapshot });
  } catch { throw fault('CONTINUATION_STORAGE_INVALID'); }

  let writes = Promise.resolve();
  store.flush = async function flush() {
    let captured;
    try { captured = checkpointRecords(store.exportState()); }
    catch (error) { throw storageFault(error); }
    // A previous failure is delivered to its own caller; a later flush retries.
    const current = writes.catch(() => {}).then(async () => {
      try {
        for (const [id, raw] of captured) {
          if (committed.get(id) === raw) continue;
          await vault.write(id, JSON.parse(raw));
          committed.set(id, raw);
        }
        for (const id of committed.keys()) {
          if (captured.has(id)) continue;
          await vault.remove(id);
          committed.delete(id);
        }
      } catch (error) { throw storageFault(error); }
    });
    writes = current;
    return current;
  };
  return store;
}

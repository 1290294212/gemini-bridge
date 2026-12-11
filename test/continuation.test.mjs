import test from 'node:test';
import assert from 'node:assert/strict';

const { ContinuationStore } = await import('../src/continuation.mjs').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND') return {};
  throw error;
});
const input = (conversationId = 'host-one', accountId = 'account-one') => ({
  conversationId, accountId, model: 'gemini-neon', thinking: 1,
  hostContext: {
    systemInstruction: { parts: [{ text: 'Keep all project rules.' }] },
    tools: [], labels: { cascade_id: conversationId, last_execution_id: 'first-execution' },
    contents: [{ role: 'user', parts: [{ text: 'Remember first value.' }] }],
  },
});
const assistant = { role: 'model', parts: [{ text: 'Remembered.' }] };
const handle = (id = 'remote-one') => ({ conversationId: id, bytes: Buffer.from('opaque-private-session') });
const next = (base, answer = assistant) => ({
  ...structuredClone(base),
  hostContext: { ...structuredClone(base.hostContext), contents: [
    ...structuredClone(base.hostContext.contents), structuredClone(answer),
    { role: 'user', parts: [{ text: 'Continue.' }] },
  ] },
});
function seed(store, base = input(), answer = assistant) {
  const ticket = store.begin(base);
  assert.equal(ticket.mode, 'full');
  store.commit(ticket, { handle: handle(), assistant: answer });
  return next(base, answer);
}

test('exports a bounded continuation store', () => {
  assert.equal(typeof ContinuationStore, 'function');
});
test('only a verified accepted assistant prefix enables incremental replay', () => {
  const store = new ContinuationStore(), request = seed(store), ticket = store.begin(request);
  assert.equal(ticket.mode, 'continued');
  assert.equal(ticket.continuation.expectedConvId, 'remote-one');
  assert.deepEqual(ticket.deltaContext.contents, request.hostContext.contents.slice(-1));
  assert.equal(ticket.deltaContext.contents.length, 1);
  assert.ok(!JSON.stringify(ticket.deltaContext).includes('Remember first value.'));
});
test('exact tool IDs, arguments and actual tool outcomes survive the delta', () => {
  const store = new ContinuationStore(), base = input();
  const call = { role: 'model', parts: [
    { text: 'Inspecting.' },
    { functionCall: { id: 'exact-ID/7', name: 'read_file', args: { AbsolutePath: '/synthetic/item' } } },
  ] };
  const request = seed(store, base, call);
  request.hostContext.contents.at(-1).parts = [{ functionResponse: {
    id: 'exact-ID/7', name: 'read_file', response: { text: 'actual host observation' },
  } }];
  const ticket = store.begin(request);
  assert.equal(ticket.mode, 'continued');
  assert.deepEqual(ticket.deltaContext.contents[0], request.hostContext.contents.at(-1));
  ticket.deltaContext.contents[0].parts[0].functionResponse.response.text = 'mutated by caller';
  assert.equal(request.hostContext.contents.at(-1).parts[0].functionResponse.response.text, 'actual host observation');
});
test('official host tool-result roles and its exact validator annotation preserve continuation', () => {
  const store = new ContinuationStore(), base = input();
  const call = { role: 'model', parts: [{
    functionCall: { id: 'call-7', name: 'read_file', args: { Path: '/synthetic/item' } },
  }] };
  const request = seed(store, base, call);
  request.hostContext.contents[1].parts[0].thoughtSignature = 'c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=';
  request.hostContext.contents[2] = { role: 'model', parts: [{ functionResponse: {
    id: 'call-7', name: 'read_file', response: { output: 'actual synthetic observation' },
  } }] };
  const ticket = store.begin(request);
  assert.equal(ticket.mode, 'continued');
  assert.deepEqual(ticket.deltaContext.contents, request.hostContext.contents.slice(2));
});
test('unknown thought signatures and unlinked model tool results never continue', () => {
  for (const invalid of ['signature', 'call-id', 'extra-text']) {
    const store = new ContinuationStore(), base = input();
    const call = { role: 'model', parts: [{ functionCall: { id: 'call-7', name: 'read_file', args: {} } }] };
    const request = seed(store, base, call);
    request.hostContext.contents[2] = { role: 'model', parts: [{ functionResponse: {
      id: 'call-7', name: 'read_file', response: { output: 'real' },
    } }] };
    if (invalid === 'signature') request.hostContext.contents[1].parts[0].thoughtSignature = 'unrecognized-signature';
    if (invalid === 'call-id') request.hostContext.contents[2].parts[0].functionResponse.id = 'unlinked-call';
    if (invalid === 'extra-text') request.hostContext.contents[2].parts.push({ text: 'unaccepted assistant output' });
    assert.equal(store.begin(request).mode, 'full', invalid);
  }
});
test('tool outcomes cannot repeat across user and model role representations', () => {
  const store = new ContinuationStore(), base = input();
  const call = { role: 'model', parts: [{ functionCall: { id: 'call-7', name: 'read_file', args: {} } }] };
  const request = seed(store, base, call);
  const parts = [{ functionResponse: { id: 'call-7', name: 'read_file', response: { output: 'actual' } } }];
  request.hostContext.contents.splice(2, 1, { role: 'user', parts }, { role: 'model', parts: structuredClone(parts) });
  assert.equal(store.begin(request).mode, 'full');
});
test('execution bookkeeping changes are sent losslessly without breaking continuity', () => {
  const store = new ContinuationStore(), request = seed(store);
  request.hostContext.labels.last_execution_id = 'second-execution';
  const ticket = store.begin(request);
  assert.equal(ticket.mode, 'continued');
  assert.deepEqual(ticket.deltaContext.context.labels, request.hostContext.labels);
});
test('official host request IDs and step counters update without replaying stable project context', () => {
  const store = new ContinuationStore(), request = seed(store);
  request.hostContext.labels.request_id = 'second-request';
  request.hostContext.labels.last_step_index = '15';
  const ticket = store.begin(request);
  assert.equal(ticket.mode, 'continued');
  assert.deepEqual(ticket.deltaContext.context.labels, request.hostContext.labels);
  assert.ok(!Object.hasOwn(ticket.deltaContext.context, 'systemInstruction'));
});
for (const [name, change] of [
  ['system rules', request => { request.hostContext.systemInstruction.parts[0].text += ' changed'; }],
  ['tool schema', request => { request.hostContext.tools.push({ changed: true }); }],
  ['unknown metadata', request => { request.hostContext.unknownContext = 'new'; }],
  ['unknown label', request => { request.hostContext.labels.unknown = 'new'; }],
  ['edited user history', request => { request.hostContext.contents[0].parts[0].text = 'edited'; }],
  ['changed accepted answer', request => { request.hostContext.contents[1].parts[0].text = 'rewritten'; }],
  ['undo', request => { request.hostContext.contents.splice(1); }],
]) test(`uses full context after ${name} changes`, () => {
  const store = new ContinuationStore(), request = seed(store);
  change(request);
  assert.equal(store.begin(request).mode, 'full');
});
test('accounts, host conversations, models and thinking levels are isolated', () => {
  for (const field of ['accountId', 'conversationId', 'model', 'thinking']) {
    const store = new ContinuationStore(), request = seed(store);
    request[field] = field === 'thinking' ? 2 : 'another-' + field;
    assert.equal(store.begin(request).mode, 'full', field);
  }
});
test('a second in-flight request for one key is rejected', () => {
  const store = new ContinuationStore(), request = seed(store);
  store.begin(request);
  assert.throws(() => store.begin(request), { code: 'CONTINUATION_BUSY' });
});
test('failure, cancellation and global clearing invalidate pending commits', () => {
  for (const invalidate of [
    (store, ticket) => store.abort(ticket),
    store => store.invalidate({ accountId: 'account-one' }),
    store => store.invalidate({ conversationId: 'host-one' }),
    store => store.clear(),
  ]) {
    const store = new ContinuationStore(), request = input(), ticket = store.begin(request);
    invalidate(store, ticket);
    assert.equal(store.commit(ticket, { handle: handle(), assistant }), false);
    assert.equal(store.begin(next(request)).mode, 'full');
  }
});
test('only valid handles commit, buffers are copied and remote ID changes are rejected', () => {
  const store = new ContinuationStore(), base = input(), ticket = store.begin(base), h = handle();
  assert.equal(store.commit(ticket, { handle: h, assistant }), true);
  h.bytes.fill(0);
  const continued = store.begin(next(base));
  assert.equal(continued.continuation.bytes.toString(), 'opaque-private-session');
  assert.equal(store.commit(continued, { handle: handle('wrong-remote'), assistant }), false);
  assert.equal(store.begin(next(next(base))).mode, 'full');
});
test('expiry, finite turn count and LRU capacity bound cursor reuse', () => {
  let now = 0;
  const store = new ContinuationStore({ now: () => now, idleTtlMs: 10, maxAgeMs: 30, maxTurns: 2, maxEntries: 2 });
  const request = seed(store);
  now = 11;
  assert.equal(store.begin(request).mode, 'full');
  store.clear(); now = 0;
  const a = seed(store);
  const t = store.begin(a);
  store.commit(t, { handle: handle(), assistant });
  assert.equal(store.begin(next(a)).mode, 'full');
  store.clear();
  seed(store, input('a')); seed(store, input('b')); seed(store, input('c'));
  assert.equal(store.begin(next(input('a'))).mode, 'full');
});
test('media bypass does not reuse or retain a continuation', () => {
  const store = new ContinuationStore(), base = input(), request = seed(store, base);
  request.hostContext.contents.at(-1).parts.push({ inlineData: { mimeType: 'image/png', attachment: 1 } });
  const ticket = store.begin(request);
  assert.equal(ticket.mode, 'full');
  assert.equal(store.commit(ticket, { handle: handle(), assistant }), false);
  assert.equal(store.begin(next(request)).mode, 'full');
});

test('mapping lookup is exact, safe, read only and hides expired or exhausted cursors', () => {
  let now = 0;
  const store = new ContinuationStore({ now: () => now, idleTtlMs: 10, maxAgeMs: 15, maxTurns: 2 });
  const base = input(), query = { accountId: base.accountId, conversationId: base.conversationId,
    model: base.model, thinking: base.thinking };
  assert.equal(typeof store.getMapping, 'function');
  assert.deepEqual(store.getMapping(query), { ...query, status: 'unmapped', geminiConversationId: null, turns: 0, expiresAt: null, ...emptyProgress });
  const request = seed(store, base);
  const mapped = { ...query, status: 'mapped', geminiConversationId: 'remote-one', turns: 1,
    expiresAt: new Date(10).toISOString(), ...emptyProgress, syncVersion: 1,
    initializedAt: new Date(0).toISOString(), lastSyncedAt: new Date(0).toISOString(), syncedMessageCount: 1 };
  assert.deepEqual(store.getMapping(query), mapped);
  now = 9; assert.deepEqual(store.getMapping(query), mapped);
  now = 10; assert.equal(store.getMapping(query).status, 'unmapped');
  assert.equal(store.getMapping(query).geminiConversationId, null);
  assert.equal(store.begin(request).mode, 'full');
  store.clear(); now = 0;
  const nextRequest = seed(store, base), ticket = store.begin(nextRequest);
  assert.equal(store.getMapping(query).status, 'busy');
  assert.equal(store.getMapping(query).geminiConversationId, 'remote-one');
  assert.ok(!JSON.stringify(store.getMapping(query)).includes('opaque'));
  store.commit(ticket, { handle: handle(), assistant });
  assert.equal(store.getMapping(query).status, 'unmapped');
});
test('precise invalidation preserves other model/thinking cursors and pending revocation preserves completed mappings', () => {
  const store = new ContinuationStore(), base = input(), alternate = { ...input(), thinking: 2 };
  const request = seed(store, base), other = seed(store, alternate);
  store.invalidate({ accountId: base.accountId, conversationId: base.conversationId, model: base.model, thinking: 1 });
  assert.equal(store.begin(request).mode, 'full');
  const pending = store.begin(other);
  assert.equal(pending.mode, 'continued');
  const completed = input('completed'); seed(store, completed);
  assert.equal(typeof store.revokePending, 'function');
  store.revokePending();
  assert.equal(store.commit(pending, { handle: handle(), assistant }), false);
  assert.equal(store.begin(next(completed)).mode, 'continued');
  const fresh = input('new'); store.begin(fresh);
  assert.deepEqual(store.getMapping(fresh), { accountId: fresh.accountId, conversationId: fresh.conversationId,
    model: fresh.model, thinking: fresh.thinking, status: 'busy', geminiConversationId: null, turns: 0, expiresAt: null, ...emptyProgress });
});

const emptyProgress = { syncVersion: 0, initializedAt: null, lastSyncedAt: null,
  lastIncrementalAt: null, syncedMessageCount: 0, syncPending: false };
const progress = mapping => Object.fromEntries(Object.keys(emptyProgress).map(key => [key, mapping[key]]));
test('manual sync queues idempotently without changing progress and replaces the exact accepted prefix', () => {
  let now = 100;
  const store = new ContinuationStore({ now: () => now }), base = input(), request = seed(store, base);
  const query = { ...base, geminiConversationId: 'remote-one' };
  const initial = { ...emptyProgress, syncVersion: 1, initializedAt: new Date(100).toISOString(),
    lastSyncedAt: new Date(100).toISOString(), syncedMessageCount: 1 };
  assert.deepEqual(progress(store.getMapping(base)), initial);
  store.markPending(query); store.markPending(query);
  assert.deepEqual(progress(store.getMapping(base)), { ...initial, syncPending: true });
  request.hostContext.systemInstruction.parts[0].text = 'LATEST complete project rules';
  now = 200;
  const ticket = store.begin(request);
  assert.equal(ticket.mode, 'resynced'); assert.equal(ticket.reason, 'manual_sync');
  assert.equal(ticket.continuation.expectedConvId, 'remote-one');
  assert.equal(ticket.continuation.bytes.toString(), 'opaque-private-session');
  assert.equal(store.commit(ticket, { handle: handle(), assistant }), true);
  assert.deepEqual(progress(store.getMapping(base)), { ...initial, syncVersion: 2, initializedAt: new Date(200).toISOString(),
    lastSyncedAt: new Date(200).toISOString(), syncedMessageCount: 3 });
  now = 300;
  const delta = store.begin(next(request)); assert.equal(delta.mode, 'continued');
  assert.deepEqual(delta.deltaContext.contents, next(request).hostContext.contents.slice(-1));
  store.commit(delta, { handle: handle(), assistant });
  assert.deepEqual(progress(store.getMapping(base)), { ...initial, syncVersion: 2, initializedAt: new Date(200).toISOString(),
    lastSyncedAt: new Date(300).toISOString(), lastIncrementalAt: new Date(300).toISOString(), syncedMessageCount: 5 });
});
test('sync snapshots reject stale remote IDs, busy keys and expired cursors without affecting other scopes', () => {
  let now = 0;
  const store = new ContinuationStore({ now: () => now, idleTtlMs: 10 }), request = seed(store);
  const other = { ...input(), thinking: 2 }; seed(store, other);
  assert.throws(() => store.markPending({ ...input(), geminiConversationId: 'stale' }), { code: 'MAPPING_CHANGED' });
  store.markPending({ ...input(), geminiConversationId: 'remote-one' });
  assert.equal(store.getMapping(other).syncPending, false);
  const ticket = store.begin(request);
  assert.throws(() => store.markPending({ ...input(), geminiConversationId: 'remote-one' }), { code: 'CONTINUATION_BUSY' });
  store.abort(ticket);
  assert.equal(store.getMapping(input()).syncPending, false);
  now = 10;
  assert.throws(() => store.markPending({ ...other, geminiConversationId: 'remote-one' }), { code: 'MAPPING_NOT_FOUND' });
  assert.equal(store.begin(next(other)).reason, 'expired');
});
test('expiry, failure, cancellation and invalidation retain only last successful safe progress', () => {
  for (const invalidate of [(s, t) => s.abort(t), s => s.invalidate(input()), s => s.revokePending()]) {
    let now = 0;
    const store = new ContinuationStore({ now: () => now, idleTtlMs: 10 }), request = seed(store);
    const before = progress(store.getMapping(input()));
    store.markPending({ ...input(), geminiConversationId: 'remote-one' });
    const ticket = store.begin(request); now = 1; invalidate(store, ticket);
    assert.equal(store.commit(ticket, { handle: handle(), assistant }), false);
    assert.equal(store.getMapping(input()).status, 'unmapped');
    assert.deepEqual(progress(store.getMapping(input())), before);
    const fresh = store.begin(request); now = 2; store.commit(fresh, { handle: handle('new-remote'), assistant });
    assert.equal(store.getMapping(input()).syncVersion, 2);
    assert.equal(store.getMapping(input()).initializedAt, new Date(2).toISOString());
    now = 12;
    assert.equal(store.getMapping(input()).status, 'unmapped');
    assert.equal(store.getMapping(input()).lastSyncedAt, new Date(2).toISOString());
    assert.equal(store.getMapping(input()).syncPending, false);
    assert.ok(!JSON.stringify(store.getMapping(input())).includes('opaque'));
  }
});
test('manual sync never reuses expired handles or image contexts, and stale commits cannot restore progress', () => {
  for (const kind of ['expired', 'media', 'wrong-remote']) {
    let now = 0;
    const store = new ContinuationStore({ now: () => now, idleTtlMs: 10 }), request = seed(store);
    store.markPending({ ...input(), geminiConversationId: 'remote-one' });
    if (kind === 'expired') now = 10;
    if (kind === 'media') request.hostContext.contents.at(-1).parts.push({ fileData: { mimeType: 'image/png', attachment: 1 } });
    const ticket = store.begin(request);
    if (kind === 'wrong-remote') {
      assert.equal(store.commit(ticket, { handle: handle('wrong-remote'), assistant }), false);
      assert.equal(store.getMapping(input()).syncVersion, 1);
    } else {
      assert.equal(ticket.mode, 'full'); assert.equal(ticket.reason, kind);
      assert.equal(ticket.continuation, undefined);
      store.abort(ticket);
    }
  }
});
test('safe progress survives cursor invalidation with its own bounded RAM capacity', () => {
  const store = new ContinuationStore({ maxEntries: 2 });
  for (const id of ['a', 'b', 'c']) { seed(store, input(id)); store.invalidate(input(id)); }
  assert.deepEqual(progress(store.getMapping(input('a'))), emptyProgress);
  for (const id of ['b', 'c']) assert.equal(store.getMapping(input(id)).syncVersion, 1);
  store.clear();
  assert.deepEqual(progress(store.getMapping(input('b'))), emptyProgress);
});

test('manual sync refuses edited, missing or branched accepted host history', () => {
  for (const change of [r => { r.hostContext.contents[0].parts[0].text = 'edited'; },
    r => { r.hostContext.contents[1].parts[0].text = 'changed answer'; },
    r => { r.hostContext.contents.splice(1); }]) {
    const store = new ContinuationStore(), request = seed(store);
    store.markPending({ ...input(), geminiConversationId: 'remote-one' });
    change(request);
    const ticket = store.begin(request);
    assert.equal(ticket.mode, 'full'); assert.equal(ticket.reason, 'history_changed');
    assert.equal(ticket.continuation, undefined);
  }
});
test('explicit progress purge removes only chosen scope and prevents revoked late commits', () => {
  const store = new ContinuationStore(), request = seed(store); seed(store, input('other'));
  const ticket = store.begin(request);
  store.invalidate(input(), { forgetProgress: true });
  assert.deepEqual(progress(store.getMapping(input())), emptyProgress);
  assert.equal(store.getMapping(input('other')).syncVersion, 1);
  assert.equal(store.commit(ticket, { handle: handle(), assistant }), false);
  store.invalidate({}, { forgetProgress: true });
  assert.deepEqual(progress(store.getMapping(input('other'))), emptyProgress);
});

test('bounded progress eviction preserves every still-live cursor version', () => {
  const store = new ContinuationStore({ maxEntries: 2 }), live = seed(store, input('live'));
  seed(store, input('retired')); store.invalidate(input('retired'));
  seed(store, input('new'));
  assert.equal(store.getMapping(input('live')).status, 'mapped');
  assert.equal(store.getMapping(input('live')).syncVersion, 1);
  assert.equal(store.getMapping(input('retired')).syncVersion, 0);
  const ticket = store.begin(live); store.commit(ticket, { handle: handle(), assistant });
  assert.equal(store.getMapping(input('live')).syncVersion, 1);
});
test('default RAM progress history is bounded to at most 64 safe scoped records', () => {
  const store = new ContinuationStore();
  for (let i = 0; i < 66; i++) { seed(store, input(String(i))); store.invalidate(input(String(i))); }
  assert.deepEqual(progress(store.getMapping(input('0'))), emptyProgress);
  assert.deepEqual(progress(store.getMapping(input('1'))), emptyProgress);
  for (let i = 2; i < 66; i++) assert.equal(store.getMapping(input(String(i))).syncVersion, 1);
});

test('manual resync preserves the original remote conversation maximum age', () => {
  let now = 0;
  const store = new ContinuationStore({ now: () => now, idleTtlMs: 100, maxAgeMs: 10 });
  const request = seed(store);
  now = 5; store.markPending({ ...input(), geminiConversationId: 'remote-one' });
  const ticket = store.begin(request); assert.equal(ticket.mode, 'resynced');
  assert.equal(store.commit(ticket, { handle: handle(), assistant }), true);
  assert.equal(store.getMapping(input()).turns, 2);
  assert.equal(store.getMapping(input()).expiresAt, new Date(10).toISOString());
  now = 10;
  assert.equal(store.getMapping(input()).status, 'unmapped');
  const fresh = store.begin(next(request));
  assert.equal(fresh.mode, 'full'); assert.equal(fresh.reason, 'expired');
  assert.equal(fresh.continuation, undefined);
});
test('manual resync consumes a remote turn and cannot extend its maximum turn count', () => {
  const store = new ContinuationStore({ maxTurns: 2 }), request = seed(store);
  store.markPending({ ...input(), geminiConversationId: 'remote-one' });
  const ticket = store.begin(request); assert.equal(ticket.mode, 'resynced');
  assert.equal(store.commit(ticket, { handle: handle(), assistant }), true);
  assert.equal(store.getMapping(input()).status, 'unmapped');
  assert.equal(store.getMapping(input()).syncVersion, 2);
  const fresh = store.begin(next(request));
  assert.equal(fresh.mode, 'full'); assert.equal(fresh.reason, 'expired');
  assert.equal(fresh.continuation, undefined);
});
test('queueing manual sync never refreshes an idle cursor lifetime', () => {
  let now = 0;
  const store = new ContinuationStore({ now: () => now, idleTtlMs: 10 }), request = seed(store);
  now = 9; store.markPending({ ...input(), geminiConversationId: 'remote-one' });
  assert.equal(store.getMapping(input()).expiresAt, new Date(10).toISOString());
  now = 10;
  assert.equal(store.getMapping(input()).status, 'unmapped');
  const fresh = store.begin(request);
  assert.equal(fresh.mode, 'full'); assert.equal(fresh.reason, 'expired');
});

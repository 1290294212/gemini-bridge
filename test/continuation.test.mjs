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

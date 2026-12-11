import test from 'node:test';
import assert from 'node:assert/strict';
import { ContinuationStore } from '../src/continuation.mjs';

const input = (conversationId = 'host-one', accountId = 'account-one') => ({
  conversationId, accountId, model: 'gemini-neon', thinking: 1,
  hostContext: {
    systemInstruction: { parts: [{ text: 'Keep private project rules.' }] },
    tools: [], labels: { cascade_id: conversationId, last_execution_id: 'first-execution' },
    contents: [{ role: 'user', parts: [{ text: 'Remember private first value.' }] }],
  },
});
const assistant = { role: 'model', parts: [{ text: 'Remembered privately.' }] };
const handle = (id = 'remote-one') => ({ conversationId: id, bytes: Buffer.from('opaque-private-session') });
const next = (base, answer = assistant) => ({ ...structuredClone(base), hostContext: {
  ...structuredClone(base.hostContext), contents: [...structuredClone(base.hostContext.contents),
    structuredClone(answer), { role: 'user', parts: [{ text: 'Continue.' }] }],
} });
function seed(store, base = input(), answer = assistant) {
  const ticket = store.begin(base);
  assert.equal(ticket.mode, 'full');
  assert.equal(store.commit(ticket, { handle: handle(), assistant: answer }), true);
  return next(base, answer);
}
const progress = value => Object.fromEntries(['syncVersion', 'initializedAt', 'lastSyncedAt',
  'lastIncrementalAt', 'syncedMessageCount'].map(key => [key, value[key]]));
const blocked = (store, request, reason) => {
  const mapping = store.getMapping(request);
  assert.equal(mapping.status, 'blocked'); assert.equal(mapping.requiresSync, true);
  if (reason) assert.equal(mapping.blockedReason, reason);
  return mapping;
};

test('verified assistant prefix continues with only the new host contents', () => {
  const store = new ContinuationStore(), request = seed(store), ticket = store.begin(request);
  assert.equal(ticket.mode, 'continued'); assert.equal(ticket.continuation.expectedConvId, 'remote-one');
  assert.deepEqual(ticket.deltaContext.contents, request.hostContext.contents.slice(-1));
  assert.ok(!JSON.stringify(ticket.deltaContext).includes('private first'));
});
test('account catch-up validates completed tools and preserves the known waterline across snapshot restore', () => {
  const store = new ContinuationStore();
  const request = seed(store);
  const functionCall = { id: 'tool-from-b', name: 'read_file', args: { Path: 'sample.txt' } };
  request.hostContext.contents.push(
    { role: 'model', parts: [{ functionCall }, { text: 'Read completed.' }] },
    { role: 'model', parts: [{ functionResponse: { id: functionCall.id, name: functionCall.name, response: { output: 'actual data' } } }] },
    { role: 'model', parts: [{ text: 'Completed by B.' }] },
    { role: 'user', parts: [{ text: 'Resume current task.' }] },
  );
  const before = progress(store.getMapping(request));
  store.markCatchUp({ ...request, geminiConversationId: 'remote-one' });
  for (const changed of ['none', 'direct-send', 'old-history', 'wrong-id', 'unfinished-tool', 'duplicate-result', 'uncertain']) {
    const snapshot = store.exportState();
    if (changed === 'direct-send') delete snapshot.records[0].catchUpPending;
    if (changed === 'uncertain') Object.assign(snapshot.records[0], { status: 'blocked', blockedReason: 'request_failed' });
    const restored = new ContinuationStore({ snapshot });
    const incoming = structuredClone(request);
    if (changed === 'old-history') incoming.hostContext.contents[0].parts[0].text = 'edited';
    if (changed === 'wrong-id') incoming.hostContext.contents[4].parts[0].functionResponse.id = 'other';
    if (changed === 'unfinished-tool') incoming.hostContext.contents.splice(4, 1);
    if (changed === 'duplicate-result') incoming.hostContext.contents.push(structuredClone(incoming.hostContext.contents[4]));
    if (!['none', 'direct-send'].includes(changed)) {
      assert.throws(() => restored.begin(incoming), { code: 'CONTEXT_SYNC_REQUIRED' }, changed);
      assert.deepEqual(progress(restored.getMapping(incoming)), before);
      continue;
    }
    const ticket = restored.begin(incoming);
    assert.equal(ticket.reason, 'account_catch_up');
    assert.equal(ticket.continuation.expectedConvId, 'remote-one');
    assert.deepEqual(ticket.deltaContext.contents, incoming.hostContext.contents.slice(2));
    assert.equal(restored.commit(ticket, { handle: handle(), assistant }), true);
    assert.equal(restored.getMapping(incoming).syncVersion, 1);
    assert.equal(restored.getMapping(incoming).catchUpPending, undefined);
  }
});
test('model and thinking changes reuse the same account+CID mapping', () => {
  const store = new ContinuationStore(), request = seed(store);
  request.model = 'different-model'; request.thinking = 0;
  assert.equal(store.getMapping(request).geminiConversationId, 'remote-one');
  assert.equal(store.begin(request).mode, 'continued');
});
test('account and host conversation scopes stay isolated', () => {
  const store = new ContinuationStore(), request = seed(store);
  for (const field of ['accountId', 'conversationId']) {
    const changed = { ...request, [field]: 'other-' + field };
    assert.equal(store.getMapping(changed).status, 'unmapped');
    assert.equal(store.begin(changed).mode, 'full');
  }
  assert.equal(store.begin(request).mode, 'continued');
});
test('long idle and 1000 turns never authorize a full replay', () => {
  let now = 0;
  const store = new ContinuationStore({ now: () => now, idleTtlMs: 1, maxAgeMs: 1, maxTurns: 1 });
  let request = seed(store);
  for (let i = 0; i < 1000; i++) {
    now += 365 * 24 * 3600_000;
    const ticket = store.begin(request);
    assert.equal(ticket.mode, 'continued'); assert.equal(ticket.continuation.expectedConvId, 'remote-one');
    assert.equal(store.commit(ticket, { handle: handle(), assistant }), true);
    request = next(request);
  }
  assert.equal(store.getMapping(request).turns, 1001);
  assert.equal(store.getMapping(request).expiresAt, null);
});
for (const [name, change] of [
  ['user', r => { r.hostContext.contents[0].parts[0].text = 'edited'; }],
  ['assistant', r => { r.hostContext.contents[1].parts[0].text = 'edited'; }],
  ['undo', r => { r.hostContext.contents.splice(1); }],
]) test(`edited ${name} history blocks while retaining remote ID and safe progress`, () => {
  const store = new ContinuationStore(), request = seed(store), before = progress(store.getMapping(request));
  change(request);
  assert.throws(() => store.begin(request), { code: 'CONTEXT_SYNC_REQUIRED',
    contextBlockReason: name === 'undo' ? 'short_history' : 'prefix_mismatch' });
  const mapping = blocked(store, request, 'history_changed');
  assert.equal(mapping.geminiConversationId, 'remote-one'); assert.deepEqual(progress(mapping), before);
  assert.throws(() => store.begin(request), { code: 'CONTEXT_SYNC_REQUIRED' });
  store.markCatchUp({ ...request, geminiConversationId: 'remote-one' });
  assert.throws(() => store.begin(request), { code: 'CONTEXT_SYNC_REQUIRED' });
  assert.deepEqual(progress(store.getMapping(request)), before);
});
test('a fresh matching host view recovers a pre-send history block after restart', () => {
  const store = new ContinuationStore(), good = seed(store);
  const stale = structuredClone(good);
  stale.hostContext.contents[0].parts[0].text = 'unconfirmed host view';
  assert.throws(() => store.begin(stale), { contextBlockReason: 'prefix_mismatch' });
  const restored = new ContinuationStore({ snapshot: store.exportState() });
  assert.throws(() => restored.begin(stale), { contextBlockReason: 'prefix_mismatch' });
  const ticket = restored.begin(good);
  assert.equal(ticket.mode, 'continued');
  assert.equal(ticket.continuation.expectedConvId, 'remote-one');
  assert.deepEqual(ticket.deltaContext.contents, good.hostContext.contents.slice(-1));
});
test('context changes and removals travel as delta without history replay', () => {
  const store = new ContinuationStore(), request = seed(store);
  request.hostContext.systemInstruction.parts[0].text = 'new private rules';
  delete request.hostContext.tools;
  request.hostContext.unknownMetadata = { private: 'secret-value' };
  request.hostContext.labels.request_id = 'second-request';
  const ticket = store.begin(request);
  assert.equal(ticket.mode, 'continued');
  assert.deepEqual(ticket.deltaContext.context, {
    systemInstruction: request.hostContext.systemInstruction,
    unknownMetadata: request.hostContext.unknownMetadata, labels: request.hostContext.labels,
  });
  assert.deepEqual(ticket.deltaContext.removedContextFields, ['tools']);
});
test('per-request labels are always forwarded even when otherwise identical', () => {
  const store = new ContinuationStore(), request = seed(store), ticket = store.begin(request);
  assert.deepEqual(ticket.deltaContext.context.labels, request.hostContext.labels);
  assert.equal(ticket.deltaContext.context.systemInstruction, undefined);
  ticket.deltaContext.context.labels.last_execution_id = 'mutated';
  assert.equal(request.hostContext.labels.last_execution_id, 'first-execution');
});
test('explicit retry reuses the last confirmed prefix after a failed increment without full replay', () => {
  const store = new ContinuationStore(), request = seed(store);
  const before = store.getMapping(request), failed = store.begin(request);
  store.abort(failed);
  assert.throws(() => store.begin(request), { code: 'CONTEXT_SYNC_REQUIRED' });
  store.allowRetry(request);
  const retry = store.begin(request);
  assert.equal(retry.mode, 'continued');
  assert.equal(retry.continuation.expectedConvId, before.geminiConversationId);
  assert.deepEqual(retry.deltaContext.contents, request.hostContext.contents.slice(-1));
  assert.equal(store.getMapping(request).syncVersion, before.syncVersion);
});
test('explicit retry never overrides edited history or missing accepted handle', () => {
  const store = new ContinuationStore(), request = seed(store);
  request.hostContext.contents[0].parts[0].text = 'edited';
  assert.throws(() => store.begin(request), { code: 'CONTEXT_SYNC_REQUIRED' });
  store.allowRetry(request);
  assert.throws(() => store.begin(request), { code: 'CONTEXT_SYNC_REQUIRED' });
  const fresh = input('new'); store.abort(store.begin(fresh)); store.allowRetry(fresh);
  assert.throws(() => store.begin(fresh), { code: 'CONTEXT_SYNC_REQUIRED' });
});
test('actual offered tool identities and host validator annotation remain mandatory', () => {
  for (const mutation of ['none', 'signature', 'id', 'name', 'duplicate', 'extra-text']) {
    const store = new ContinuationStore(), call = { role: 'model', parts: [{ functionCall: {
      id: 'exact-ID/7', name: 'read_file', args: { Path: '/private/path' },
    } }] }, request = seed(store, input(), call);
    request.hostContext.contents[1].parts[0].thoughtSignature = mutation === 'signature'
      ? 'unknown' : 'c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=';
    request.hostContext.contents[2] = { role: 'model', parts: [{ functionResponse: {
      id: mutation === 'id' ? 'wrong' : 'exact-ID/7', name: mutation === 'name' ? 'wrong' : 'read_file',
      response: { output: 'actual host observation' },
    } }] };
    if (mutation === 'duplicate') request.hostContext.contents.push(structuredClone(request.hostContext.contents[2]));
    if (mutation === 'extra-text') request.hostContext.contents[2].parts.push({ text: 'unaccepted' });
    if (mutation === 'none') assert.equal(store.begin(request).mode, 'continued');
    else assert.throws(() => store.begin(request), { code: 'CONTEXT_SYNC_REQUIRED' }, mutation);
  }
});
test('parallel tool results continue from an existing checkpoint with the fixed first-call annotation', () => {
  for (const mutation of ['none', 'other-signature', 'changed-args', 'wrong-result-id', 'changed-history']) {
    const store = new ContinuationStore();
    const calls = ['read-1', 'read-2', 'git-1'].map((id, index) => ({
      id, name: index === 2 ? 'run_command' : 'read_file', args: { value: index },
    }));
    const request = seed(store, input(), { role: 'model', parts: calls.map(functionCall => ({ functionCall })) });
    const snapshot = store.exportState();
    snapshot.records[0].status = 'blocked';
    snapshot.records[0].blockedReason = 'history_changed';
    const restored = new ContinuationStore({ snapshot });
    restored.allowRetry(request);
    const parts = request.hostContext.contents[1].parts;
    parts[0].thoughtSignature = 'c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=';
    request.hostContext.contents[2] = { role: 'model', parts: calls.map(({ id, name }) => ({
      functionResponse: { id, name, response: { output: 'result' } },
    })) };
    if (mutation === 'other-signature') parts[1].thoughtSignature = 'unrecognized';
    if (mutation === 'changed-args') parts[1].functionCall.args.value = 99;
    if (mutation === 'wrong-result-id') request.hostContext.contents[2].parts[0].functionResponse.id = 'wrong';
    if (mutation === 'changed-history') request.hostContext.contents[0].parts[0].text = 'edited';
    if (mutation !== 'none') {
      assert.throws(() => restored.begin(request), { code: 'CONTEXT_SYNC_REQUIRED' }, mutation);
      continue;
    }
    const ticket = restored.begin(request);
    assert.equal(ticket.mode, 'continued');
    assert.equal(ticket.continuation.expectedConvId, 'remote-one');
    assert.deepEqual(ticket.deltaContext.contents, request.hostContext.contents.slice(-1));
    assert.equal(restored.commit(ticket, { handle: handle(), assistant }), true);
    assert.equal(restored.getMapping(request).syncVersion, 1);
    assert.equal(restored.begin(next(request)).mode, 'continued');
  }
});
test('in-flight scope is busy across model changes and stale commits cannot restore it', () => {
  const store = new ContinuationStore(), request = seed(store), ticket = store.begin(request);
  assert.equal(store.getMapping(request).status, 'busy');
  assert.throws(() => store.begin({ ...request, thinking: 2 }), { code: 'CONTINUATION_BUSY' });
  assert.throws(() => store.markCatchUp({ ...request, geminiConversationId: 'remote-one' }), { code: 'CONTINUATION_BUSY' });
  store.invalidate(request);
  assert.equal(store.commit(ticket, { handle: handle(), assistant }), false);
  assert.equal(store.begin(request).mode, 'full');
});

test('known host tool annotations may vary anywhere in history without changing the checkpoint', () => {
  const marker = 'c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=';
  for (const changed of ['annotation', 'argument', 'signature', 'result']) {
    const store = new ContinuationStore(), request = input();
    const functionCall = { id: 'prior-call', name: 'read_file', args: { Path: 'fixture.txt' } };
    request.hostContext.contents.push(
      { role: 'model', parts: [{ functionCall, thoughtSignature: marker }] },
      { role: 'model', parts: [{ functionResponse: { id: 'prior-call', name: 'read_file', response: { text: 'original' } } }] },
    );
    const nextRequest = seed(store, request);
    delete nextRequest.hostContext.contents[1].parts[0].thoughtSignature;
    if (changed === 'argument') nextRequest.hostContext.contents[1].parts[0].functionCall.args.Path = 'another.txt';
    if (changed === 'signature') nextRequest.hostContext.contents[1].parts[0].thoughtSignature = 'different';
    if (changed === 'result') nextRequest.hostContext.contents[2].parts[0].functionResponse.response.text = 'modified';
    const restored = new ContinuationStore({ snapshot: store.exportState() });
    if (changed === 'annotation') {
      const ticket = restored.begin(nextRequest);
      assert.equal(ticket.mode, 'continued');
      assert.deepEqual(ticket.deltaContext.contents, nextRequest.hostContext.contents.slice(-1));
    } else assert.throws(() => restored.begin(nextRequest), { code: 'CONTEXT_SYNC_REQUIRED' });
  }
});
test('plan handoff may add the fixed background-task hint to previously synchronized command results', () => {
  const hint = '\nYOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS: A) either proceed to other relevant work (if any) or, B) simply update the user with a short message (that you have launched the command and will wait for it to finish) and end the turn.\n DO NOTHING ELSE.';
  const taskId = '12345678-1234-1234-1234-123456789abc/task-2';
  const result = `Tool is running as a background task with task id: ${taskId}\n`
    + 'Task logs are available at: file:///scratch/.system_generated/tasks/task-2.log\nLog output:\nStarted\n';
  const system = '\n\n<SYSTEM_MESSAGE>\nPreserve this instruction.\n</SYSTEM_MESSAGE>';
  const wrappedSystem = '\n\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.'
    + system;
  const call = { name: 'exit_plan_mode', id: 'plan-1', args: { plan: 'Implement the fixture.' } };
  const answer = { role: 'model', parts: [{ functionCall: call }] };
  for (const change of ['hint-added', 'hint-removed', 'result-edited', 'system-edited', 'ordinary-output', 'unexpected-suffix']) {
    const store = new ContinuationStore(), base = input();
    const name = change === 'ordinary-output' ? 'read_file' : 'run_command';
    const output = change === 'hint-removed' ? result + hint : result;
    base.hostContext.contents.push(
      { role: 'model', parts: [{ functionResponse: { name, id: 'cmd-1', response: { output } } }] },
      { role: 'model', parts: [{ functionResponse: { name, id: 'cmd-2', response: { output: output + system } } }] },
      { role: 'model', parts: [{ functionResponse: { name, id: 'cmd-3', response: { output: output + wrappedSystem } } }] },
    );
    const request = seed(store, base, answer);
    request.hostContext.contents.at(-1).role = 'model';
    request.hostContext.contents.at(-1).parts = [{
      functionResponse: { name: call.name, id: call.id, response: { output: 'Plan mode is off.' } },
    }];
    request.hostContext.contents[1].parts[0].functionResponse.response.output =
      change === 'hint-removed' ? result : result + hint;
    request.hostContext.contents[2].parts[0].functionResponse.response.output =
      (change === 'result-edited' ? result.replace('Started', 'Failed') : result)
      + (change === 'hint-removed' ? '' : hint) + system;
    request.hostContext.contents[3].parts[0].functionResponse.response.output =
      result + (change === 'hint-removed' ? '' : hint)
      + (change === 'system-edited' ? wrappedSystem.replace('Preserve', 'Discard') : wrappedSystem);
    if (change === 'unexpected-suffix') request.hostContext.contents[3].parts[0].functionResponse.response.output =
      result + hint + '\n\nUnrecognized extra tool output.' + wrappedSystem;
    const snapshot = store.exportState();
    if (change === 'hint-added') {
      // Upgrade a blocked checkpoint written without this semantic normalization.
      delete snapshot.records[0].semanticPrefixHash;
      snapshot.records[0].status = 'blocked';
      snapshot.records[0].blockedReason = 'history_changed';
    }
    const restored = new ContinuationStore({ snapshot });
    if (!['hint-added', 'hint-removed'].includes(change)) {
      assert.throws(() => restored.begin(request), { contextBlockReason: 'prefix_mismatch' }, change);
      continue;
    }
    const ticket = restored.begin(request);
    assert.equal(ticket.mode, 'continued');
    assert.equal(ticket.continuation.expectedConvId, 'remote-one');
    assert.deepEqual(ticket.deltaContext.contents, request.hostContext.contents.slice(-1));
    assert.equal(restored.commit(ticket, { handle: handle(), assistant }), true);
    assert.equal(restored.getMapping(request).syncVersion, 1);
  }
});
test('failed or cancelled requests block the known scope instead of authorizing full fallback', () => {
  for (const cancel of [(store, ticket) => store.abort(ticket), store => store.revokePending()]) {
    const store = new ContinuationStore(), request = seed(store), before = progress(store.getMapping(request));
    const ticket = store.begin(request); cancel(store, ticket);
    assert.equal(store.commit(ticket, { handle: handle(), assistant }), false);
    assert.equal(blocked(store, request).geminiConversationId, 'remote-one');
    assert.deepEqual(progress(store.getMapping(request)), before);
    assert.throws(() => store.begin(request), { code: 'CONTEXT_SYNC_REQUIRED' });
    assert.throws(() => store.markCatchUp({ ...request, geminiConversationId: 'remote-one' }), { code: 'CONTEXT_SYNC_REQUIRED' });
  }
});
test('even failed first initialization becomes known and requires explicit sync or reset', () => {
  const store = new ContinuationStore(), request = input(), ticket = store.begin(request);
  store.abort(ticket); assert.equal(blocked(store, request).geminiConversationId, null);
  assert.throws(() => store.begin(request), { code: 'CONTEXT_SYNC_REQUIRED' });
  assert.throws(() => store.markCatchUp({ ...request, geminiConversationId: 'stale' }), { code: 'MAPPING_CHANGED' });
  assert.throws(() => store.markCatchUp({ ...request, geminiConversationId: null }), { code: 'CONTEXT_SYNC_REQUIRED' });
  store.invalidate(request);
  assert.equal(store.begin(request).mode, 'full');
});
test('invalid or missing handles retain progress and old remote ID but block future continuation', () => {
  for (const invalidHandle of [undefined, { conversationId: 'remote-one', bytes: Buffer.alloc(0) }, handle('wrong-remote')]) {
    const store = new ContinuationStore(), request = seed(store), before = progress(store.getMapping(request));
    assert.equal(store.commit(store.begin(request), { handle: invalidHandle, assistant }), false);
    const mapping = blocked(store, request, 'invalid_handle');
    assert.equal(mapping.geminiConversationId, 'remote-one');
    assert.equal(mapping.syncVersion, before.syncVersion);
    assert.equal(mapping.syncedMessageCount, request.hostContext.contents.length);
    assert.throws(() => store.begin(next(request)), { code: 'CONTEXT_SYNC_REQUIRED' });
  }
});
test('invalid assistant blocks without recording a successful progress step', () => {
  const store = new ContinuationStore(), request = seed(store), before = progress(store.getMapping(request));
  assert.equal(store.commit(store.begin(request), { handle: handle(), assistant: { role: 'user', parts: [] } }), false);
  assert.deepEqual(progress(blocked(store, request, 'invalid_assistant')), before);
});
test('handle buffers are copied at commit, begin and export', () => {
  const store = new ContinuationStore(), request = input(), h = handle();
  store.commit(store.begin(request), { handle: h, assistant }); h.bytes.fill(0);
  const snapshot = store.exportState(); snapshot.records[0].handle.bytes = '';
  const ticket = store.begin(next(request)); assert.equal(ticket.continuation.bytes.toString(), 'opaque-private-session');
  ticket.continuation.bytes.fill(0); store.abort(ticket, { notSent: true });
  store.markCatchUp({ ...request, geminiConversationId: 'remote-one' });
  assert.equal(store.begin(next(request)).continuation.bytes.toString(), 'opaque-private-session');
});
test('unsupported media on an existing scope cannot schedule catch-up', () => {
  const store = new ContinuationStore(), request = seed(store);
  request.hostContext.contents.at(-1).parts.push({ fileData: { mimeType: 'image/png', attachment: 1 } });
  assert.throws(() => store.begin(request), { code: 'UNSUPPORTED_MEDIA_CONTINUATION' });
  assert.equal(blocked(store, request, 'unsupported_media').geminiConversationId, 'remote-one');
  assert.throws(() => store.markCatchUp({ ...request, geminiConversationId: 'remote-one' }), { code: 'CONTEXT_SYNC_REQUIRED' });
  assert.throws(() => store.begin(request), { code: 'UNSUPPORTED_MEDIA_CONTINUATION' });
});
test('first media synchronization records progress even if no handle was returned', () => {
  const store = new ContinuationStore(), request = input();
  request.hostContext.contents[0].parts.push({ inlineData: { mimeType: 'image/png', attachment: 1 } });
  assert.equal(store.commit(store.begin(request), { assistant }), false);
  const mapping = blocked(store, request, 'unsupported_media');
  assert.equal(mapping.geminiConversationId, null); assert.equal(mapping.syncVersion, 1);
  assert.throws(() => store.markCatchUp({ ...request, geminiConversationId: null }), { code: 'CONTEXT_SYNC_REQUIRED' });
});
test('fingerprinted images continue in the same remote scope with only new attachments', () => {
  const store = new ContinuationStore(), base = input();
  base.hostContext.contents[0].parts.push({ inlineData: { mimeType: 'image/png', attachment: 1, sha256: 'a'.repeat(64) } });
  const request = seed(store, base);
  request.hostContext.contents.at(-1).parts.push({ inlineData: { mimeType: 'image/jpeg', attachment: 2, sha256: 'b'.repeat(64) } });
  const ticket = store.begin(request); assert.equal(ticket.mode, 'continued');
  assert.equal(ticket.deltaContext.contents[0].parts[1].inlineData.attachment, 2);
  assert.equal(store.commit(ticket, { handle: handle(), assistant }), true);
  const edited = next(request); edited.hostContext.contents[0].parts[1].inlineData.sha256 = 'c'.repeat(64);
  assert.throws(() => store.begin(edited), { code: 'CONTEXT_SYNC_REQUIRED' });
});
test('capacity rejects new scopes without evicting completed or blocked mappings', () => {
  const store = new ContinuationStore({ maxEntries: 2 }), a = seed(store, input('a')), b = seed(store, input('b'));
  store.abort(store.begin(b));
  assert.throws(() => store.begin(input('c')), { code: 'CONTINUATION_CAPACITY' });
  assert.equal(store.getMapping(a).status, 'mapped'); assert.equal(store.getMapping(b).status, 'blocked');
  assert.equal(store.begin(a).mode, 'continued');
});
test('explicit reset ignores stale model/thinking filters and only removes the selected account+CID', () => {
  const store = new ContinuationStore(), request = seed(store); seed(store, input('other')); seed(store, input('host-one', 'other-account'));
  const before = progress(store.getMapping(request));
  store.invalidate({ ...request, model: 'stale', thinking: 999 });
  assert.equal(store.getMapping(request).status, 'unmapped'); assert.deepEqual(progress(store.getMapping(request)), before);
  assert.equal(store.getMapping(input('other')).status, 'mapped');
  assert.equal(store.getMapping(input('host-one', 'other-account')).status, 'mapped');
  assert.equal(store.exportState().records.length, 2); assert.equal(store.begin(request).mode, 'full');
  store.invalidate(request, { forgetProgress: true }); assert.equal(store.getMapping(request).syncVersion, 0);
});
test('revokePending preserves completed mappings and clear is an explicit memory purge', () => {
  const store = new ContinuationStore(), completed = seed(store, input('completed')), pending = store.begin(input('pending'));
  store.revokePending(); assert.equal(store.commit(pending, { handle: handle(), assistant }), false);
  assert.equal(store.begin(completed).mode, 'continued'); assert.equal(store.getMapping(input('pending')).status, 'blocked');
  store.clear(); assert.deepEqual(store.exportState(), { version: 2, records: [] });
});
test('queued catch-up is idempotent and updates progress only after an accepted response', () => {
  let now = 100;
  const store = new ContinuationStore({ now: () => now }), request = seed(store), before = progress(store.getMapping(request));
  for (let i = 0; i < 2; i++) store.markCatchUp({ ...request, geminiConversationId: 'remote-one' });
  assert.equal(store.getMapping(request).catchUpPending, true); assert.deepEqual(progress(store.getMapping(request)), before);
  now = 200; const ticket = store.begin(request); assert.equal(ticket.mode, 'continued');
  assert.equal(store.commit(ticket, { handle: handle(), assistant }), true);
  const mapping = store.getMapping(request); assert.equal(mapping.syncVersion, 1);
  assert.equal(mapping.initializedAt, new Date(100).toISOString());
  assert.equal(mapping.lastIncrementalAt, new Date(200).toISOString());
});
test('restart restores the exact ID, context hashes, offered calls and incremental prefix', () => {
  const original = new ContinuationStore(), call = { role: 'model', parts: [{ functionCall: { id: 'call1', name: 'read_file', args: { secret: 'tool-argument' } } }] };
  const request = seed(original, input(), call);
  request.hostContext.contents.at(-1).parts = [{ functionResponse: { id: 'call1', name: 'read_file', response: { data: 'new outcome' } } }];
  const snapshot = original.exportState(), restored = new ContinuationStore({ snapshot: JSON.parse(JSON.stringify(snapshot)) });
  assert.equal(restored.getMapping(request).geminiConversationId, 'remote-one');
  const ticket = restored.begin(request); assert.equal(ticket.mode, 'continued');
  assert.deepEqual(ticket.deltaContext.contents, request.hostContext.contents.slice(-1));
  assert.equal(ticket.deltaContext.context.systemInstruction, undefined);
});
test('persisted pending checkpoint restores interrupted blocked state and retains safe progress', () => {
  for (const initialized of [false, true]) {
    const store = new ContinuationStore(), request = initialized ? seed(store) : input();
    const before = progress(store.getMapping(request)); store.begin(request);
    const snapshot = store.exportState();
    assert.equal(snapshot.records[0].accountId, request.accountId);
    assert.equal(snapshot.records[0].conversationId, request.conversationId);
    const restored = new ContinuationStore({ snapshot });
    assert.deepEqual(progress(blocked(restored, request, 'interrupted')), before);
    assert.equal(restored.getMapping(request).geminiConversationId, initialized ? 'remote-one' : null);
    assert.throws(() => restored.begin(request), { code: 'CONTEXT_SYNC_REQUIRED' });
  }
});
test('export contains bounded digests and opaque capabilities without prompt/history/context/tool arguments', () => {
  const store = new ContinuationStore(), request = seed(store);
  const serialized = JSON.stringify(store.exportState());
  for (const value of ['private project rules', 'private first value', 'Remembered privately', 'first-execution', 'parts', 'contents']) assert.ok(!serialized.includes(value), value);
  assert.ok(serialized.length < 12_000);
  assert.equal(store.exportState().version, 2);
  assert.equal(store.exportState().records[0].handle.bytes, Buffer.from('opaque-private-session').toString('base64'));
  store.begin(request); assert.ok(!JSON.stringify(store.exportState()).includes('Continue.'));
});
test('hostile snapshots fail closed with a stable storage error', () => {
  const store = new ContinuationStore(); seed(store); const valid = store.exportState();
  const cases = [null, {}, { version: 1, records: [] }, { version: 2, records: {} },
    { ...valid, surprise: true }, { version: 2, records: [...valid.records, ...valid.records] },
    Object.assign(Object.create({ inherited: true }), valid)];
  for (const mutate of [r => { r.handle.bytes = '%%%'; }, r => { r.handle.bytes = Buffer.alloc(4097).toString('base64'); },
    r => { r.prefixHashes = ['not-a-hash']; }, r => { r.turns = -1; }, r => { r.accountId = ''; },
    r => { r.status = 'unknown'; }, r => { r.extra = 'raw private data'; }, r => { r.toolCalls = Array(257).fill({ id: 'a', name: 'b' }); }]) {
    const altered = structuredClone(valid); mutate(altered.records[0]); cases.push(altered);
  }
  for (const snapshot of cases) assert.throws(() => new ContinuationStore({ snapshot }), { code: 'CONTINUATION_STORAGE_INVALID' });
  assert.throws(() => new ContinuationStore({ snapshot: valid, maxEntries: 0 }), TypeError);
  const two = new ContinuationStore(); seed(two); seed(two, input('other'));
  assert.throws(() => new ContinuationStore({ snapshot: two.exportState(), maxEntries: 1 }), { code: 'CONTINUATION_STORAGE_INVALID' });
});

test('snapshot validation rejects exotic arrays, symbols, accessors and inconsistent mapped cursors', () => {
  const store = new ContinuationStore(); seed(store); const valid = store.exportState();
  const cases = [];
  for (const mutate of [
    s => { s[Symbol('hidden')] = 'raw-private-data'; },
    s => { s.records.extra = 'raw-private-data'; },
    s => { Object.setPrototypeOf(s.records, class EvilArray extends Array {}.prototype); },
    s => { s.records[0].prefixHashes = new Array(1); },
    s => { s.records[0].toolCalls.extra = 'raw-private-data'; },
    s => { s.records[0].contextFieldHashes[Symbol('hidden')] = 'raw-private-data'; },
    s => { s.records[0].contextFieldHashes.tools = { toString: () => 'a'.repeat(64) }; },
    s => { s.records[0].progress.syncVersion = 0; },
    s => { s.records[0].prefixLength = 0; },
  ]) { const altered = structuredClone(valid); mutate(altered); cases.push(altered); }
  for (const snapshot of cases) assert.throws(() => new ContinuationStore({ snapshot }), { code: 'CONTINUATION_STORAGE_INVALID' });
});
test('failed first requests and known blocks survive repeated snapshot round trips', () => {
  const first = new ContinuationStore(), request = input(); first.abort(first.begin(request));
  const second = new ContinuationStore({ snapshot: first.exportState() });
  const third = new ContinuationStore({ snapshot: second.exportState() });
  assert.throws(() => third.begin(request), { code: 'CONTEXT_SYNC_REQUIRED' });
  third.invalidate(request);
  assert.equal(third.begin(request).reason, 'first_request');
  third.abort({}); // An unrelated late abort cannot remove or unlock the active scope.
  assert.equal(third.getMapping(request).status, 'busy');
});
test('explicit failure blocking revokes pending work and preserves completed unrelated scopes', () => {
  const store = new ContinuationStore(), request = seed(store), other = seed(store, input('other'));
  const pending = store.begin(request); store.block({ accountId: request.accountId, conversationId: request.conversationId });
  assert.equal(store.commit(pending, { handle: handle(), assistant }), false);
  assert.equal(blocked(store, request, 'request_failed').geminiConversationId, 'remote-one');
  assert.equal(store.begin(other).mode, 'continued');
});

test('queued catch-up includes only new attachments and rejects edited history', () => {
  for (const edited of [false, true]) {
    const store = new ContinuationStore(), base = input();
    base.hostContext.contents[0].parts.push({ inlineData: { mimeType: 'image/png', attachment: 1, sha256: 'a'.repeat(64) } });
    const request = seed(store, base);
    request.hostContext.contents.at(-1).parts.push({ inlineData: { mimeType: 'image/png', attachment: 2, sha256: 'b'.repeat(64) } });
    if (edited) request.hostContext.contents[0].parts[0].text = 'explicit edit';
    store.markCatchUp({ ...request, geminiConversationId: 'remote-one' });
    if (edited) assert.throws(() => store.begin(request), { code: 'CONTEXT_SYNC_REQUIRED' });
    else assert.deepEqual(store.begin(request).deltaContext.contents, request.hostContext.contents.slice(-1));
  }
});

test('oversized checkpoint metadata fails closed rather than exporting an unrestorable cursor', () => {
  const store = new ContinuationStore(), base = input();
  base.hostContext['x'.repeat(129)] = 'private metadata';
  assert.throws(() => store.begin(base), { code: 'CONTEXT_CHECKPOINT_LIMIT' });
  const ticket = store.begin(input());
  const tooLarge = { role: 'model', parts: Array.from({ length: 256 }, (_, index) => ({
    functionCall: { id: String(index).padStart(256, 'x'), name: 'y'.repeat(256), args: {} },
  })) };
  assert.equal(store.commit(ticket, { handle: handle(), assistant: tooLarge }), false);
  blocked(store, input(), 'invalid_assistant');
  assert.doesNotThrow(() => new ContinuationStore({ snapshot: store.exportState() }));
});

test('malformed assistant content blocks the consumed head without throwing or permitting old reuse', () => {
  for (const bad of [{ role: 'model', parts: [null] }, { role: 'model', parts: [{ text: 1n }] }]) {
    const store = new ContinuationStore(), request = seed(store), ticket = store.begin(request);
    assert.equal(store.commit(ticket, { handle: handle(), assistant: bad }), false);
    blocked(store, request, 'invalid_assistant');
    assert.throws(() => store.begin(request), { code: 'CONTEXT_SYNC_REQUIRED' });
  }
});

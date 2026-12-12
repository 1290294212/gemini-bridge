import test from 'node:test';
import assert from 'node:assert/strict';

// Missing exports are an assertion failure during the initial TDD red run.
const adapter = await import('../src/gemini.mjs').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND') return {};
  throw error;
});
const { MODELS, createGemini, prepareRequest, decodeAssistant, serializeContext } = adapter;
const schema = {
  type: 'OBJECT',
  properties: {
    TaskName: { type: 'STRING', minLength: '1', description: 'Exact host parameter' },
    Steps: { type: 'ARRAY', minItems: '1', items: { type: 'OBJECT',
      properties: { title: { type: 'STRING' }, done: { type: 'BOOLEAN' } },
      required: ['title', 'done'], additionalProperties: false } },
    Metadata: { anyOf: [{ type: 'NULL' }, { type: 'OBJECT', additionalProperties: { type: 'STRING' } }] },
  },
  required: ['TaskName', 'Steps'], additionalProperties: false,
};
const args = { TaskName: 'Maintain state', Steps: [{ title: 'Complete task', done: false }], Metadata: null };
const tool = (name, parameters = schema) => ({ name, description: `Host tool ${name}`, parameters });
const body = () => ({
  systemInstruction: { role: 'system', parts: [{ text: 'FULL SYSTEM\nKeep every rule.' },
    { text: '\n<user_information>workspace + conversation</user_information>' }] },
  contents: [
    { role: 'user', parts: [{ text: 'first task' }] },
    { role: 'model', parts: [{ text: 'prior thought', thought: true }, {
      functionCall: { id: 'actual-prior-ID', name: 'manage_task', args },
    }] },
    { role: 'user', parts: [{ functionResponse: { id: 'actual-prior-ID', name: 'manage_task',
      response: { result: 'real previous result', nested: { preserved: true } } } }] },
    { role: 'user', parts: [{ text: 'latest task' }] },
  ],
  tools: [{ functionDeclarations: [tool('manage_task'), ...Array.from({ length: 19 }, (_, n) => tool(`host_tool_${n}`))] }],
  generationConfig: { temperature: 0.4 }, contextMetadata: { workspace: 'synthetic-workspace', session: 'synthetic-session' },
});
const call = (name = 'manage_task', value = args, id = 'EXACT-call-ID:7') => ({
  id, type: 'function', function: { name, arguments: value },
});
const toolMessage = calls => ({ role: 'assistant', content: null, tool_calls: calls });
const complete = (message = { role: 'assistant', content: 'Done.' }, overrides = {}) => ({
  model: 'gemini-neon', resolvedModeCategory: 3, thinkingLevel: 2, attribution: 'Used 4 Neon High model',
  content: JSON.stringify(message), calls: [],
  nativeEvidence: { phase: 'validate', wireEnded: true, modelCompleted: true, observedMode: 3,
    observedThinking: 2, upstreamHttpStatus: 200, grpcStatus: 0 },
  ...overrides,
});
function fake(result = complete()) {
  const seen = [];
  const provider = { async runTurn(...input) { seen.push(input); return result; } };
  return { seen, gemini: createGemini({ stageContext: false, getAccessToken: async () => 'injected-fixture-token', provider }) };
}
const sessionHandle = () => ({ conversationId: 'private-remote-conversation', bytes: Buffer.from('private-opaque-handle') });
test('a prior snapshot receipt survives cancellation without authorizing replay of the interrupted turn', async () => {
  const phases = [], input = body(), controller = new AbortController();
  const options = { conversationId: 'receipt-host', signal: controller.signal };
  let receipt;
  const gemini = createGemini({ getAccessToken: async () => 'fixture', provider: {
    async runTurn(accountId, request, onDelta, context) {
      const messages = context.wireMessages ?? request.messages;
      const text = messages[0].content;
      phases.push(text);
      if (phases.length === 1) {
        receipt = text.match(/CONTEXT_RECEIPT=([0-9a-f]{32})/)?.[1];
        assert.ok(receipt && text.includes('first task'));
        return complete(undefined, { content: receipt, continuationHandle: sessionHandle() });
      }
      assert.equal(context.continuation.expectedConvId, sessionHandle().conversationId);
      assert.ok(!text.includes('first task') && !text.includes(receipt));
      if (phases.length === 2) controller.abort();
      if (phases.length === 3) return complete(undefined, { content: receipt, continuationHandle: sessionHandle() });
      return complete(undefined, { continuationHandle: sessionHandle() });
    },
  } });
  await assert.rejects(gemini.generate('account-one', input, options), { code: 'NATIVE_TURN_ABORTED' });
  const mapping = gemini.getMapping({ accountId: 'account-one', conversationId: options.conversationId });
  assert.equal(mapping.syncVersion, 1);
  assert.equal(mapping.syncedMessageCount, input.contents.length);
  assert.equal(mapping.canCheckContext, true);
  const next = structuredClone(input);
  next.contents.push({ role: 'user', parts: [{ text: 'resume the synthetic task' }] });
  await assert.rejects(gemini.generate('account-one', next, { conversationId: options.conversationId }),
    { code: 'CONTEXT_SYNC_REQUIRED', notSent: true });
  assert.equal(phases.length, 2);
  await gemini.checkContext({ accountId: 'account-one', conversationId: options.conversationId, model: 'gemini-neon', thinking: 2 });
  assert.equal(phases.length, 3);
  assert.match(phases[2], /receipt/i);
  const after = gemini.getMapping({ accountId: 'account-one', conversationId: options.conversationId });
  assert.equal(after.status, 'blocked');
  assert.equal(after.syncedMessageCount, mapping.syncedMessageCount);
  await assert.rejects(gemini.generate('account-one', next, { conversationId: options.conversationId }),
    { code: 'CONTEXT_SYNC_REQUIRED', notSent: true });
  assert.equal(phases.length, 3);
});
test('a wrong receipt preserves the original interrupted state without another automatic query or full replay', async () => {
  const input = body(), controller = new AbortController();
  const options = { conversationId: 'wrong-receipt' };
  let calls = 0;
  const gemini = createGemini({ getAccessToken: async () => 'fixture', provider: { async runTurn(account, request) {
    calls++;
    if (calls === 1) {
      const receipt = request.messages[0].content.match(/CONTEXT_RECEIPT=([0-9a-f]{32})/)[1];
      return complete(undefined, { content: receipt, continuationHandle: sessionHandle() });
    }
    if (calls === 2) controller.abort();
    return complete(undefined, { content: 'UNKNOWN', continuationHandle: sessionHandle() });
  } } });
  await assert.rejects(gemini.generate('account-one', input, { ...options, signal: controller.signal }), { code: 'NATIVE_TURN_ABORTED' });
  await assert.rejects(gemini.checkContext({ accountId: 'account-one', ...options, model: 'gemini-neon', thinking: 2 }),
    { code: 'CONTEXT_CHECK_FAILED' });
  await assert.rejects(gemini.generate('account-one', input, options), { code: 'CONTEXT_SYNC_REQUIRED' });
  assert.equal(calls, 3);
  const mapping = gemini.getMapping({ accountId: 'account-one', ...options });
  assert.equal(mapping.syncVersion, 1);
  assert.equal(mapping.blockedReason, 'request_failed');
  assert.equal(mapping.canCheckContext, true);
  assert.equal(mapping.canAutoCheckContext, false);
});
test('a timed out receipt check leaves a healthy checkpoint available and reports the timeout separately', async () => {
  const input = body(), options = { conversationId: 'receipt-check-timeout' };
  let calls = 0;
  const gemini = createGemini({ getAccessToken: async () => 'fixture', provider: { async runTurn(account, request, callback, context) {
    if (++calls === 1) {
      const receipt = request.messages[0].content.match(/CONTEXT_RECEIPT=([0-9a-f]{32})/)[1];
      return complete(undefined, { content: receipt, continuationHandle: sessionHandle() });
    }
    if (calls === 3) {
      assert.equal(context.continuation.expectedConvId, sessionHandle().conversationId);
      throw Object.assign(new Error('private upstream details'), { code: 'NATIVE_TURN_TIMEOUT', status: 504,
        nativeEvidence: { wireEnded: false, modelCompleted: false } });
    }
    return complete(undefined, { continuationHandle: sessionHandle() });
  } } });
  const first = await gemini.generate('account-one', input, options);
  const scope = { accountId: 'account-one', ...options, model: 'gemini-neon', thinking: 2 };
  const before = gemini.getMapping(scope), metrics = [];
  await assert.rejects(gemini.checkContext({ ...scope, onRequestMetrics: update => metrics.push(update) }),
    { code: 'CONTEXT_CHECK_FAILED', causeCode: 'NATIVE_TURN_TIMEOUT' });
  assert.deepEqual(gemini.getMapping(scope), before);
  assert.equal(metrics.at(-1).modelCompleted, false);
  const continued = await gemini.generate(scope.accountId, followedBy(input, first.response), options);
  assert.equal(continued.session.mode, 'continued');
  assert.equal(calls, 4);
});
test('a receipt can be checked while a sync is queued without changing the queue, progress or generation handle', async () => {
  const input = body(), options = { conversationId: 'receipt-check-handle' };
  let calls = 0, receipt;
  const gemini = createGemini({ getAccessToken: async () => 'fixture', provider: { async runTurn(account, request, callback, context) {
    if (++calls === 1) {
      receipt = request.messages[0].content.match(/CONTEXT_RECEIPT=([0-9a-f]{32})/)[1];
      return complete(undefined, { content: receipt, continuationHandle: sessionHandle() });
    }
    if (calls === 3) return complete(undefined, { content: receipt, continuationHandle: {
      ...sessionHandle(), bytes: Buffer.from('check-only-handle'),
    } });
    if (calls === 4) {
      assert.deepEqual(context.continuation.bytes, sessionHandle().bytes);
      assert.match(context.wireMessages[0].content, /HOST_CONTEXT_DELTA/);
      assert.doesNotMatch(context.wireMessages[0].content, /first task/);
    }
    return complete(undefined, { continuationHandle: sessionHandle() });
  } } });
  const first = await gemini.generate('account-one', input, options);
  const scope = { accountId: 'account-one', ...options, model: 'gemini-neon', thinking: 2,
    geminiConversationId: sessionHandle().conversationId };
  gemini.requestContextCatchUp(scope);
  const before = gemini.getMapping(scope);
  assert.equal(before.catchUpPending, true);
  assert.equal(before.canCheckContext, true);
  await gemini.checkContext(scope);
  assert.deepEqual(gemini.getMapping(scope), before);
  const continued = await gemini.generate(scope.accountId, followedBy(input, first.response), options);
  assert.equal(continued.session.mode, 'continued');
  assert.equal(continued.session.reason, 'account_catch_up');
});
const followedBy = (input, response, text = 'Continue without repeating the original history.') => ({
  ...structuredClone(input), contents: [...structuredClone(input.contents),
    structuredClone(response.candidates[0].content), { role: 'user', parts: [{ text }] }],
});
test('a legacy mapping without a receipt can check its remote session with a short nonce probe', async () => {
  const sent = [];
  const gemini = createGemini({ stageContext: false, getAccessToken: async () => 'fixture',
    provider: { async runTurn(account, request, callback, context) {
      const text = (context.wireMessages ?? request.messages)[0].content;
      sent.push(text);
      if (sent.length === 2) {
        const nonce = /BRIDGE_SESSION_CHECK=([a-f0-9]{32})/.exec(text)?.[1];
        assert.ok(nonce);
        assert.equal(context.continuation.expectedConvId, sessionHandle().conversationId);
        return complete(undefined, { content: nonce, continuationHandle: {
          ...sessionHandle(), bytes: Buffer.from('diagnostic-handle'),
        } });
      }
      if (sent.length === 3) assert.deepEqual(context.continuation.bytes, sessionHandle().bytes);
      return complete(undefined, { continuationHandle: sessionHandle() });
    } } });
  const input = body(), options = { conversationId: 'legacy-check' };
  const scope = { accountId: 'a', ...options, model: 'gemini-neon', thinking: 2 };
  const first = await gemini.generate('a', input, options);
  const before = gemini.getMapping(scope);
  assert.equal(before.canCheckContext, true);
  assert.equal(before.contextCheckKind, 'connection');
  await gemini.checkContext(scope);
  assert.ok(Buffer.byteLength(sent[1]) < 256);
  assert.doesNotMatch(sent[1], /first task|FULL SYSTEM|HOST_CONTEXT/);
  assert.deepEqual(gemini.getMapping(scope), before);
  assert.equal((await gemini.generate('a', followedBy(input, first.response), options)).session.mode, 'continued');
});
test('confirmed initialization stages the full latest history in a new remote and stores its receipt', async () => {
  const input = body(), options = { conversationId: 'initialize-remote' };
  const scope = { accountId: 'a', ...options, model: 'gemini-neon', thinking: 2 };
  const replacement = { ...sessionHandle(), conversationId: 'new-remote' };
  let calls = 0, newReceipt;
  const gemini = createGemini({ getAccessToken: async () => 'fixture',
    provider: { async runTurn(account, request, callback, context) {
      const text = (context.wireMessages ?? request.messages)[0].content;
      const current = ++calls <= 2 ? sessionHandle() : replacement;
      if (calls === 1 || calls === 3) {
        assert.equal(context.continuation, undefined);
        assert.match(text, /first task/);
        const receipt = /CONTEXT_RECEIPT=([a-f0-9]{32})/.exec(text)?.[1];
        assert.ok(receipt);
        if (calls === 3) {
          assert.match(text, /latest user task before switching/);
          newReceipt = receipt;
        }
        return complete(undefined, { content: receipt, continuationHandle: current });
      }
      assert.equal(context.continuation.expectedConvId, current.conversationId);
      if (calls === 5) return complete(undefined, { content: newReceipt, continuationHandle: current });
      assert.doesNotMatch(text, /first task/);
      return complete(undefined, { continuationHandle: current });
    } } });
  const first = await gemini.generate('a', input, options);
  gemini.requestContextInitialization({ ...scope, geminiConversationId: sessionHandle().conversationId });
  assert.equal(calls, 2);
  const result = await gemini.generate('a', followedBy(input, first.response, 'latest user task before switching'), options);
  assert.equal(result.session.reason, 'manual_sync');
  const mapping = gemini.getMapping(scope);
  assert.equal(mapping.geminiConversationId, replacement.conversationId);
  assert.equal(mapping.syncVersion, 2);
  assert.equal(mapping.contextCheckKind, 'receipt');
  assert.equal(mapping.initializePending, undefined);
  await gemini.checkContext(scope);
  assert.equal(calls, 5);
});
test('same host conversation continues with only new contents and captures fresh handles', async () => {
  const { gemini, seen } = fake(complete(undefined, { continuationHandle: sessionHandle() }));
  const input = body(), options = { conversationId: 'host-one' };
  const first = await gemini.generate('a', input, options);
  const second = await gemini.generate('a', followedBy(input, first.response), options);
  assert.equal(seen[0][3].captureContinuation, true);
  assert.equal(seen[0][3].continuation, undefined);
  assert.equal(seen[1][3].continuation.expectedConvId, 'private-remote-conversation');
  assert.equal(seen[1][3].wireMessages.length, 1);
  const wire = seen[1][3].wireMessages[0];
  assert.equal(wire.role, 'user');
  assert.match(wire.content, /HOST_CONTEXT_DELTA/);
  assert.doesNotMatch(wire.content, /FULL SYSTEM|first task|real previous result/);
  assert.equal(second.session.mode, 'continued');
  assert.ok(second.session.wireBytes < second.session.fullBytes);
  assert.ok(!JSON.stringify(second).includes('private-opaque-handle'));
  assert.ok(!JSON.stringify(second).includes('private-remote-conversation'));
});
test('changing explicit model and thinking uses the same remote ID and sends only a delta', async () => {
  const seen = [], modes = [3, 8], levels = [2, 1], models = ['gemini-neon', 'gemini-carbon'];
  const gemini = createGemini({ stageContext: false, getAccessToken: async () => 'fixture', provider: { async runTurn(...request) {
    const index = seen.push(request) - 1;
    return complete(undefined, {
      continuationHandle: sessionHandle(), model: models[index], resolvedModeCategory: modes[index],
      thinkingLevel: levels[index], attribution: `Used 4 ${index === 0 ? 'Neon' : 'Carbon'} model`,
      nativeEvidence: { phase: 'validate', wireEnded: true, modelCompleted: true, observedMode: modes[index],
        observedThinking: levels[index], upstreamHttpStatus: 200, grpcStatus: 0 },
    });
  } } });
  const input = body(), options = { conversationId: 'same-scope-model-switch' };
  const first = await gemini.generate('a', input, options);
  const switched = { ...options, model: 'gemini-carbon', thinking: 1 };
  const second = await gemini.generate('a', followedBy(input, first.response), switched);
  assert.equal(second.model, 'gemini-carbon'); assert.equal(second.session.mode, 'continued');
  assert.equal(seen[1][3].continuation.expectedConvId, 'private-remote-conversation');
  assert.match(seen[1][3].wireMessages[0].content, /HOST_CONTEXT_DELTA/);
  assert.doesNotMatch(seen[1][3].wireMessages[0].content, /FULL SYSTEM|first task/);
  assert.equal(gemini.getMapping({ accountId: 'a', ...switched }).syncVersion, 1);
  assert.equal(gemini.getMapping({ accountId: 'a', ...options }).geminiConversationId, 'private-remote-conversation');
});
test('invalid assistant JSON blocks replay until the user explicitly resets the mapping', async () => {
  const seen = [];
  const provider = { async runTurn(...args) {
    seen.push(args);
    return complete(undefined, { continuationHandle: sessionHandle(), ...(seen.length === 1 ? { content: 'invalid JSON' } : {}) });
  } };
  const gemini = createGemini({ stageContext: false, getAccessToken: async () => 'fixture', provider }), input = body();
  await assert.rejects(gemini.generate('a', input, { conversationId: 'host-one' }), code('INVALID_TOOL_JSON'));
  assert.equal(seen[0][3].captureContinuation, true);
  const query = { accountId: 'a', conversationId: 'host-one', geminiConversationId: null };
  assert.equal(gemini.getMapping(query).status, 'blocked');
  assert.equal(gemini.getMapping(query).geminiConversationId, null);
  await assert.rejects(gemini.generate('a', input, query), code('CONTEXT_SYNC_REQUIRED'));
  assert.equal(seen.length, 1);
  assert.throws(() => gemini.requestContextCatchUp(query), code('CONTEXT_SYNC_REQUIRED'));
  gemini.clearContinuations(query);
  const synced = await gemini.generate('a', input, query);
  assert.equal(synced.session.mode, 'full'); assert.equal(synced.session.reason, 'first_request');
  assert.equal(seen[1][3].continuation, undefined);
  assert.equal(gemini.getMapping(query).status, 'mapped');
});
test('failed delta keeps the existing remote conversation and cannot queue an automatic replay', async () => {
  const seen = [];
  const provider = { async runTurn(...args) {
    seen.push(args);
    if (seen.length === 2) throw Object.assign(new Error('private stale cursor'), { code: 'CONTINUATION_STALE_HANDLE' });
    return complete(undefined, { continuationHandle: sessionHandle() });
  } };
  const gemini = createGemini({ stageContext: false, getAccessToken: async () => 'fixture', provider }), input = body(), options = { conversationId: 'host-one' };
  const first = await gemini.generate('a', input, options), next = followedBy(input, first.response);
  await assert.rejects(gemini.generate('a', next, options), code('CONTINUATION_STALE_HANDLE'));
  assert.equal(seen.length, 2);
  assert.ok(seen[1][3].continuation);
  await assert.rejects(gemini.generate('a', next, options), code('CONTEXT_SYNC_REQUIRED'));
  assert.equal(seen.length, 2);
  const query = { accountId: 'a', ...options, geminiConversationId: 'private-remote-conversation' };
  assert.equal(gemini.getMapping(query).status, 'blocked');
  assert.equal(gemini.getMapping(query).geminiConversationId, query.geminiConversationId);
  assert.throws(() => gemini.requestContextCatchUp(query), code('CONTEXT_SYNC_REQUIRED'));
  assert.equal(seen.length, 2);
});
test('clearContinuations revokes pending replies and existing account cursors', async () => {
  const { gemini, seen } = fake(complete(undefined, { continuationHandle: sessionHandle() }));
  assert.equal(typeof gemini.clearContinuations, 'function');
  const input = body(), options = { conversationId: 'host-one' }, first = await gemini.generate('a', input, options);
  gemini.clearContinuations({ accountId: 'a' });
  await gemini.generate('a', followedBy(input, first.response), options);
  assert.equal(seen[1][3].continuation, undefined);
});
test('changed rules and tools travel as explicit deltas without another full initialization', async () => {
  const { gemini, seen } = fake(complete(undefined, { continuationHandle: sessionHandle() }));
  const input = body(), options = { conversationId: 'stable-lease' }, first = await gemini.generate('a', input, options);
  const latest = followedBy(input, first.response);
  latest.systemInstruction.parts[0].text = 'NEW RULE VALUE ONLY';
  latest.tools[0].functionDeclarations.push(tool('new_declared_tool'));
  delete latest.generationConfig;
  const second = await gemini.generate('a', latest, options);
  assert.equal(second.session.mode, 'continued');
  assert.ok(seen[1][3].continuation);
  const wire = seen[1][3].wireMessages[0].content;
  assert.match(wire, /NEW RULE VALUE ONLY|new_declared_tool/);
  assert.match(wire, /removedContextFields/);
  assert.doesNotMatch(wire, /first task|real previous result/);
  assert.match(wire, /AVAILABLE_TOOLS_UPDATE/);
});

test('uncertain failed requests never silently authorize a complete replay on retry', async () => {
  const seen = [];
  const provider = { async runTurn(...args) {
    seen.push(args);
    if (seen.length === 2) throw Object.assign(Error('fixture-timeout'), { code: 'NATIVE_TURN_TIMEOUT' });
    return complete(undefined, { continuationHandle: sessionHandle() });
  } };
  const gemini = createGemini({ stageContext: false, getAccessToken: async () => 'fixture', provider }), input = body(),
    options = { conversationId: 'failure-cost-guard' }, query = { accountId: 'a', ...options,
      model: 'gemini-neon', thinking: 2, geminiConversationId: 'private-remote-conversation' };
  const first = await gemini.generate('a', input, options), latest = followedBy(input, first.response);
  await assert.rejects(gemini.generate('a', latest, options), code('NATIVE_TURN_TIMEOUT'));
  await assert.rejects(gemini.generate('a', latest, options), code('CONTEXT_SYNC_REQUIRED'));
  assert.equal(seen.length, 2);
  assert.equal(gemini.getMapping(query).status, 'blocked');
  assert.throws(() => gemini.requestContextCatchUp(query), code('CONTEXT_SYNC_REQUIRED'));
  assert.equal(seen.length, 2);
});

test('durable checkpoints are flushed before generation and persistence failure makes no request', async () => {
  const order = [], store = new (await import('../src/continuation.mjs')).ContinuationStore();
  store.flush = async () => { order.push('flush'); };
  const gemini = createGemini({ stageContext: false, getAccessToken: async () => 'fixture', continuationStore: store,
    provider: { async runTurn() { order.push('generate'); return complete(undefined, { continuationHandle: sessionHandle() }); } } });
  await gemini.generate('a', body(), { conversationId: 'durable-order' });
  assert.deepEqual(order, ['flush', 'generate', 'flush']);
  store.flush = async () => { throw Object.assign(Error('private-disk-error'), { code: 'CONTINUATION_STORAGE_FAILED' }); };
  await assert.rejects(gemini.generate('a', body(), { conversationId: 'durable-other' }), code('CONTINUATION_STORAGE_FAILED'));
  assert.equal(order.filter(value => value === 'generate').length, 1);
});
test('preflight cancellation and invalid requests preserve a known scope for the next valid delta', async () => {
  for (const invalid of ['cancelled', 'invalid-input']) {
    const { gemini, seen } = fake(complete(undefined, { continuationHandle: sessionHandle() }));
    const input = body(), options = { conversationId: 'host-one' }, first = await gemini.generate('a', input, options);
    const request = followedBy(input, first.response);
    const controller = new AbortController(); controller.abort();
    await assert.rejects(gemini.generate('a', invalid === 'invalid-input' ? {} : request,
      { ...options, ...(invalid === 'cancelled' ? { signal: controller.signal } : {}) }));
    const query = { accountId: 'a', ...options };
    assert.equal(gemini.getMapping(query).status, 'mapped', invalid);
    assert.equal(gemini.getMapping(query).geminiConversationId, 'private-remote-conversation', invalid);
    assert.equal(seen.length, 1, invalid);
    const continued = await gemini.generate('a', request, options);
    assert.equal(continued.session.mode, 'continued', invalid);
    assert.equal(seen[1][3].continuation.expectedConvId, 'private-remote-conversation');
    assert.doesNotMatch(seen[1][1].messages[0].content, /FULL SYSTEM|first task/);
  }
});
test('large hypothetical full prompts do not block a small valid continuation', async () => {
  const { gemini, seen } = fake(complete(undefined, { continuationHandle: sessionHandle() }));
  const input = { contents: [{ role: 'user', parts: [{ text: 'x'.repeat(4 * 1024 * 1024 - 8192) }] }] };
  const options = { conversationId: 'large-history' };
  const first = await gemini.generate('a', input, options);
  const request = followedBy(input, first.response, 'y'.repeat(4800));
  assert.ok(Buffer.byteLength(JSON.stringify(request)) < 4 * 1024 * 1024);
  const continued = await gemini.generate('a', request, options);
  assert.equal(continued.session.mode, 'continued');
  assert.ok(continued.session.fullBytes > 4 * 1024 * 1024 - 4096);
  assert.ok(continued.session.wireBytes < 6000);
  assert.equal(seen[1][3].continuation.expectedConvId, 'private-remote-conversation');
  assert.equal(gemini.getMapping({ accountId: 'a', ...options }).syncVersion, 1);
});
test('oversized new delta preserves confirmed progress and permits a smaller replacement', async () => {
  const { gemini, seen } = fake(complete(undefined, { continuationHandle: sessionHandle() }));
  const input = body(), options = { conversationId: 'large-delta' };
  const first = await gemini.generate('a', input, options);
  const scope = { accountId: 'a', ...options };
  const before = gemini.getMapping(scope);
  await assert.rejects(gemini.generate('a', followedBy(input, first.response, 'x'.repeat(4 * 1024 * 1024)), options),
    { code: 'PROMPT_TOO_LARGE', notSent: true });
  assert.deepEqual(gemini.getMapping(scope), before);
  assert.equal(seen.length, 1);
  const answer = await gemini.generate('a', followedBy(input, first.response), options);
  assert.equal(answer.session.mode, 'continued');
});
test('an oversized queued increment remains queued without changing the checkpoint', async () => {
  const { gemini, seen } = fake(complete(undefined, { continuationHandle: sessionHandle() }));
  const input = body(), options = { conversationId: 'large-sync' };
  const first = await gemini.generate('a', input, options);
  const scope = { accountId: 'a', ...options, geminiConversationId: 'private-remote-conversation' };
  gemini.requestContextCatchUp(scope);
  const before = gemini.getMapping(scope);
  await assert.rejects(gemini.generate('a', followedBy(input, first.response, 'x'.repeat(4 * 1024 * 1024)), options),
    { code: 'PROMPT_TOO_LARGE', notSent: true });
  assert.equal(seen.length, 1);
  assert.deepEqual(gemini.getMapping(scope), before);
  assert.equal(before.catchUpPending, true);
});
const code = expected => error => error.code === expected;
const plain = value => JSON.parse(JSON.stringify(value));

test('exports four explicit models and adapter entry points', () => {
  assert.equal(typeof createGemini, 'function');
  assert.equal(typeof prepareRequest, 'function');
  assert.equal(typeof decodeAssistant, 'function');
  assert.equal(typeof serializeContext, 'function');
  assert.deepEqual(MODELS.map(model => [model.id, model.modeCategory]), [
    ['gemini-neon', 3], ['gemini-carbon', 8], ['gemini-hydrogen', 1], ['gemini-flash-lite', 6],
  ]);
});

test('losslessly escapes catalog spellings using standard JSON Unicode escapes', () => {
  assert.equal(typeof serializeContext, 'function');
  const fixture = {
    'Google Docs': {
      intro: 'Connect Google Docs and Google Sheets through /gdocs and /gsheets.',
      quoted: '"Google Docs" \\"Google Sheets\\" \\\\ /gdocs /gsheets',
      existingEscapes: String.raw`Google \u0044ocs Google \u0053heets /g\u0064ocs /g\u0073heets`,
      unicode: '中文完整保留 — Google Docs',
      nested: [{ path: '/gdocs/subpath', other: '/gsheets/subpath', empty: '', nil: null, enabled: true, num: 17 }],
    },
    tool_call: { id: 'exact/gsheets:Google Docs', name: 'manage_task', args: { value: 'Google Sheets' } },
  };
  const original = structuredClone(fixture), serialized = serializeContext(fixture);
  assert.deepEqual(JSON.parse(serialized), fixture);
  assert.deepEqual(fixture, original);
  assert.ok(!serialized.includes('Google Docs'));
  assert.ok(!serialized.includes('Google Sheets'));
  assert.ok(!serialized.includes('/gdocs'));
  assert.ok(!serialized.includes('/gsheets'));
  for (const fragment of ['Google \\u0044ocs', 'Google \\u0053heets', '/g\\u0064ocs', '/g\\u0073heets']) {
    assert.ok(serialized.includes(fragment));
  }
});

test('project documentation spellings use the same lossless compatibility encoding as catalog entries', () => {
  const fixture = {
    systemInstruction: { parts: [{ text: [
      '## Backend Tech Stack',
      '- API docs: Springdoc `2.8.14`, Knife4j `4.5.0` (access at `/doc.html` after starting the app).',
      'Project documentation: docs/api/example.md, /Documents/example/AGENTS.md, DOCS.',
      String.raw`Existing escapes and paths: \u0064oc \\docs \"document\".`,
    ].join('\n') }] },
    toolCall: { id: 'document-call-7', name: 'read_file', args: { AbsolutePath: '/synthetic/docs/README.md' } },
  };
  const original = structuredClone(fixture);
  const serialized = serializeContext(fixture);
  assert.deepEqual(JSON.parse(serialized), original);
  assert.deepEqual(fixture, original);
  assert.doesNotMatch(serialized, /doc/i);
  assert.ok(serialized.includes('API \\u0064ocs'));
  assert.ok(serialized.includes('Spring\\u0064oc'));
  assert.ok(serialized.includes('/\\u0064oc.html'));
  const prepared = prepareRequest({ ...fixture, contents: [{ role: 'user', parts: [{ text: 'Identify this project.' }] }] });
  const hostJson = prepared.prompt.split('\n\nHOST_CONTEXT:\n')[1].split('\n\nAVAILABLE_TOOLS:\n')[0];
  assert.deepEqual(JSON.parse(hostJson), prepared.hostContext);
  assert.doesNotMatch(hostJson, /doc/i);
});

test('video hostnames in historical source text are losslessly escaped', () => {
  const fixture = {
    contents: [{ role: 'model', parts: [{
      functionResponse: { id: 'YouTube-result-7', name: 'read_file', response: {
        output: "const hosts = new Set(['youtube.com', 'www.youtube.com', 'youtu.be']);\nYouTube / YOUTUBE / YouTuBe",
        originalEscapes: String.raw`"youtu.be" \\youtu.be \u0079outu.be`,
        unicode: '中文与表情 🌉', untouched: { nil: null, count: 17, enabled: true },
      } },
    }] }],
    'YouTube metadata': { url: 'https://youtu.be/example', symbol: 'extractPublicYouTubeVideoId' },
  };
  const original = structuredClone(fixture), serialized = serializeContext(fixture);
  assert.deepEqual(JSON.parse(serialized), original);
  assert.deepEqual(fixture, original);
  assert.doesNotMatch(serialized, /youtu/i);
  assert.ok(serialized.includes('\\u0079outu.be'));
  assert.ok(serialized.includes('\\u0059ouTube'));
});

test('native full, incremental and queued catch-up requests preserve video source results with compatible spelling', async () => {
  const { gemini, seen } = await wireFixture({ withContinuation: true });
  const input = body(), options = { conversationId: 'video-host-history' };
  input.systemInstruction.parts.push({ text: 'YouTube URL parsing is source text.' });
  input.tools[0].functionDeclarations[0].description = 'Keep youtube.com and youtu.be values exactly.';
  input.contents[2].parts[0].functionResponse.response.source = "const host = 'youtu.be';";
  const original = structuredClone(input);
  const first = await gemini.generate('a', input, options);
  const fullWire = seen.turns[0].messages[0].content;
  assert.doesNotMatch(fullWire, /youtu/i);
  assert.deepEqual(JSON.parse(fullWire.split('\n\nHOST_CONTEXT:\n')[1].split('\n\nAVAILABLE_TOOLS:\n')[0]), original);
  assert.deepEqual(input, original);

  const next = followedBy(input, first.response, 'Preserve the source string https://youtu.be/example.');
  const second = await gemini.generate('a', next, options);
  assert.equal(second.session.mode, 'continued');
  const deltaWire = seen.turns[1].messages[0].content;
  assert.doesNotMatch(deltaWire, /youtu/i);
  assert.equal(JSON.parse(deltaWire.split('HOST_CONTEXT_DELTA:\n')[1]).contents.at(-1).parts[0].text,
    next.contents.at(-1).parts[0].text);

  gemini.requestContextCatchUp({ accountId: 'a', ...options, model: 'gemini-neon', thinking: 2,
    geminiConversationId: 'fixture-remote-conversation' });
  const latest = followedBy(next, second.response, 'Continue the YouTube parser task without changing any URL.');
  const third = await gemini.generate('a', latest, options);
  assert.equal(third.session.mode, 'continued');
  const syncedWire = seen.turns[2].messages[0].content;
  assert.doesNotMatch(syncedWire, /youtu|first task/i);
  assert.deepEqual(JSON.parse(syncedWire.split('HOST_CONTEXT_DELTA:\n')[1]).contents, latest.contents.slice(-1));
});

test('escapes host context and offered schemas separately while preserving all semantic values', async () => {
  const input = body();
  input.systemInstruction.parts.push({ text: 'Catalog: Google Docs /gdocs; Google Sheets /gsheets.' });
  input.tools[0].functionDeclarations[0].description = 'Tool with Google Docs /gdocs and Google Sheets /gsheets metadata.';
  input.contents.at(-1).parts.push({ text: 'Exact quoted value: "Google Docs" and \\\\/gsheets.' });
  const original = structuredClone(input), prepared = prepareRequest(input);
  const hostJson = prepared.prompt.split('\n\nHOST_CONTEXT:\n')[1].split('\n\nAVAILABLE_TOOLS:\n')[0];
  const toolsJson = prepared.prompt.split('\n\nAVAILABLE_TOOLS:\n')[1];
  assert.deepEqual(JSON.parse(hostJson), input);
  assert.deepEqual(JSON.parse(toolsJson), prepared.tools);
  assert.deepEqual(input, original);
  assert.deepEqual(prepared.hostContext, input);
  assert.ok(!hostJson.includes('Google Docs'));
  assert.ok(!toolsJson.includes('Google Docs'));
  const exactId = 'unchanged/gsheets:Google Docs', exactArgs = { ...args, TaskName: 'Google Sheets /gsheets' };
  const { gemini } = fake(complete(toolMessage([call('manage_task', exactArgs, exactId)])));
  const result = await gemini.generate('a', input);
  assert.deepEqual(plain(result.response.candidates[0].content.parts[0].functionCall), {
    id: exactId, name: 'manage_task', args: exactArgs,
  });
});

test('preserves complete host system, raw history, metadata, and every normalized tool', async () => {
  const input = body(), original = structuredClone(input), { gemini, seen } = fake();
  await gemini.generate('account-A', input);
  assert.deepEqual(input, original);
  const [account, request, , context] = seen[0];
  assert.equal(account, 'account-A');
  assert.equal(request.model, 'gemini-neon');
  assert.deepEqual(request.tools, []);
  assert.equal(context.outputMode, 'buffered');
  const prepared = prepareRequest(input);
  assert.deepEqual(prepared.hostContext, input);
  assert.equal(prepared.tools.length, 20);
  assert.equal(prepared.tools[0].function.parameters.type, 'object');
  assert.equal(prepared.tools[0].function.parameters.properties.Steps.items.required[1], 'done');
  assert.equal(prepared.tools[0].function.parameters.properties.TaskName.minLength, 1);
  assert.ok(request.messages[0].content.includes(JSON.stringify(input)));
  assert.ok(request.messages[0].content.includes('functionDeclarations in HOST_CONTEXT.tools'));
  assert.match(request.messages[0].content, /one complete JSON/);
});

test('returns arbitrary and parallel native tool calls with exact IDs, names, and arguments', async () => {
  const calls = [call(), call('host_tool_18', args, 'second-ID')], { gemini } = fake(complete(toolMessage(calls)));
  const result = await gemini.generate('account-A', body());
  const nativeCalls = result.response.candidates[0].content.parts.map(part => part.functionCall);
  assert.deepEqual(plain(nativeCalls), calls.map(item => ({
    id: item.id, name: item.function.name, args: item.function.arguments,
  })));
  assert.equal(result.response.candidates[0].finishReason, 'STOP');
  assert.equal(result.model, 'gemini-neon');
  assert.equal(result.evidence.modelCompleted, true);
});

test('validated run_command arguments are not renamed or coerced by the upstream translator', async () => {
  const input = body();
  input.tools = [{ functionDeclarations: [
    tool('run_command', { type: 'OBJECT', properties: { CommandLine: { type: 'STRING' }, Cwd: { type: 'STRING' } },
      required: ['CommandLine', 'Cwd'], additionalProperties: false }),
    tool('read_file', { type: 'OBJECT', properties: { AbsolutePath: { type: 'STRING' } } }),
  ] }];
  const actual = { CommandLine: 'cat example.txt', Cwd: '/synthetic' };
  const { gemini } = fake(complete(toolMessage([call('run_command', actual)])));
  const result = await gemini.generate('a', input);
  assert.deepEqual(plain(result.response.candidates[0].content.parts[0].functionCall), {
    name: 'run_command', args: actual, id: 'EXACT-call-ID:7',
  });
});

test('does not reinterpret textual DSML as undeclared tool calls', async () => {
  const text = '<DSML|tool_calls><DSML|invoke name="unoffered"></DSML|invoke></DSML|tool_calls>';
  const { gemini } = fake(complete({ role: 'assistant', content: text }));
  const result = await gemini.generate('a', body());
  assert.deepEqual(result.response.candidates[0].content.parts, [{ text }]);
});

for (const [name, message, expected] of [
  ['undeclared tool', toolMessage([call('unoffered')]), 'UNDECLARED_TOOL'],
  ['missing required argument', toolMessage([call('manage_task', { TaskName: 'Incomplete' })]), 'TOOL_ARGUMENT_SCHEMA_MISMATCH'],
  ['incomplete nested argument', toolMessage([call('manage_task', { TaskName: 'x', Steps: [{ title: 'no done' }] })]), 'TOOL_ARGUMENT_SCHEMA_MISMATCH'],
  ['wrong argument type', toolMessage([call('manage_task', { ...args, TaskName: 7 })]), 'TOOL_ARGUMENT_SCHEMA_MISMATCH'],
  ['stringified arguments', toolMessage([call('manage_task', JSON.stringify(args))]), 'INVALID_TOOL_ARGUMENTS'],
  ['duplicate IDs', toolMessage([call(), call()]), 'INVALID_ASSISTANT_MESSAGE'],
  ['empty call array', toolMessage([]), 'INVALID_ASSISTANT_MESSAGE'],
  ['blank final answer', { role: 'assistant', content: ' ' }, 'INVALID_ASSISTANT_MESSAGE'],
  ['wrong role', { role: 'user', content: 'no' }, 'INVALID_ASSISTANT_MESSAGE'],
]) test(`rejects ${name}`, async () => {
  const { gemini } = fake(complete(message));
  await assert.rejects(gemini.generate('a', body()), code(expected));
});

test('rejects duplicate JSON keys, incomplete JSON, extra markdown, and bounded output overflow', async () => {
  for (const text of ['{"role":"assistant","role":"user","content":"x"}', '{"role":"assistant"',
    'Here is the answer:\n```json\n{"role":"assistant","content":"x"}\n```', JSON.stringify({ role: 'assistant', content: 'x'.repeat(262144) })]) {
    const { gemini } = fake(complete(undefined, { content: text }));
    await assert.rejects(gemini.generate('a', body()), code('INVALID_TOOL_JSON'));
  }
});

test('explicit JSON code framing preserves source characters without repairing or rewriting tool arguments', async () => {
  const actual = { ...args, TaskName: "$('mapping-id').textContent = mapping?.geminiConversationId || '—'; $('next');",
    Metadata: { regexp: String.raw`\s+`, literalFence: '```json', multiline: 'first\nsecond' } };
  const exact = toolMessage([call('manage_task', actual)]);
  const { gemini } = fake(complete(undefined, { content: '```json\n' + JSON.stringify(exact) + '\n```' }));
  const result = await gemini.generate('a', body());
  assert.deepEqual(plain(result.response.candidates[0].content.parts[0].functionCall.args), actual);
  assert.match(prepareRequest(body()).prompt, /exactly one.*JSON code block/i);
});

test('JSON code framing never accepts malformed escapes, duplicate keys, extra blocks or undeclared tools', async () => {
  for (const text of [
    '```json\n{"role":"assistant","content":"bad\\vert{}"}\n```',
    '```json\n{"role":"assistant","role":"user","content":"x"}\n```',
    '```json\n{"role":"assistant","content":"x"}\n```\n{"extra":"output"}',
    '```json\n{"role":"assistant","content":"x"}\n```\n```json\n{}\n```',
  ]) await assert.rejects(fake(complete(undefined, { content: text })).gemini.generate('a', body()), code('INVALID_TOOL_JSON'));
  await assert.rejects(fake(complete(undefined, { content: '```json\n' +
    JSON.stringify(toolMessage([call('undeclared_tool')])) + '\n```' })).gemini.generate('a', body()), code('UNDECLARED_TOOL'));
});

test('CRLF code fences preserve Windows tool paths and escaped CRLF inside JSON strings', async () => {
  const actual = { ...args, TaskName: String.raw`C:\Users\Example\project\file.txt`,
    Metadata: { multiline: 'line one\r\nline two' } };
  const json = JSON.stringify(toolMessage([call('manage_task', actual)]), null, 2).replaceAll('\n', '\r\n');
  const { gemini } = fake(complete(undefined, { content: ' \r\n```json\r\n' + json + '\r\n```\r\n' }));
  const response = await gemini.generate('a', body());
  assert.deepEqual(plain(response.response.candidates[0].content.parts[0].functionCall.args), actual);

  const invalid = '```json\r\n{"role":"assistant","content":"raw\r\nnewline"}\r\n```';
  await assert.rejects(fake(complete(undefined, { content: invalid })).gemini.generate('a', body()),
    error => error.code === 'INVALID_TOOL_JSON' && error.nativeEvidence.toolProtocolReason === 'raw_newline_in_string');
});

test('enforces host tool choice and preserves all offered schemas under allowed-name restrictions', async () => {
  const input = body();
  input.toolConfig = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['manage_task'] } };
  assert.equal(prepareRequest(input).tools.length, 20);
  await assert.rejects(fake().gemini.generate('a', input), code('TOOL_CHOICE_NOT_SATISFIED'));
  await assert.rejects(fake(complete(toolMessage([call('host_tool_0')]))).gemini.generate('a', input), code('TOOL_CHOICE_MISMATCH'));
  input.toolConfig.functionCallingConfig.mode = 'NONE';
  await assert.rejects(fake(complete(toolMessage([call()]))).gemini.generate('a', input), code('TOOL_CALL_NOT_ALLOWED'));
});

test('rejects oversized host context without truncation before any generation', async () => {
  const input = body();
  input.systemInstruction.parts.push({ text: 'x'.repeat(4 * 1024 * 1024) });
  const { gemini, seen } = fake();
  await assert.rejects(gemini.generate('a', input), code('PROMPT_TOO_LARGE'));
  assert.equal(seen.length, 0);
});

test('rejects unsupported models instead of selecting a replacement', async () => {
  for (const model of ['gemini-auto', 'gemini-argon', 'gemini-unknown']) {
    const { gemini, seen } = fake();
    await assert.rejects(gemini.generate('a', body(), { model }), code('UNSUPPORTED_MODEL'));
    assert.equal(seen.length, 0);
  }
});

test('rejects incomplete, wrong model, mode, fallback, and unverified provider results', async () => {
  for (const [overrides, expected] of [
    [{ incomplete: true }, 'INCOMPLETE_NATIVE_RESPONSE'],
    [{ model: 'gemini-hydrogen' }, 'MODEL_DOWNGRADE_REJECTED'],
    [{ resolvedModeCategory: 1 }, 'MODEL_DOWNGRADE_REJECTED'],
    [{ attribution: 'Used 4 Carbon High model' }, 'MODEL_DOWNGRADE_REJECTED'],
    [{ nativeEvidence: { wireEnded: false, modelCompleted: false } }, 'INCOMPLETE_NATIVE_RESPONSE'],
    [{ nativeEvidence: { ...complete().nativeEvidence, fallback: 1 } }, 'MODEL_DOWNGRADE_REJECTED'],
    [{ calls: [{ id: 'native-unexpected' }] }, 'UNEXPECTED_PROVIDER_TOOL_CALL'],
  ]) {
    const { gemini, seen } = fake(complete(undefined, overrides));
    await assert.rejects(gemini.generate('a', body()), code(expected));
    assert.equal(seen.length, 1);
  }
});

test('passes cancellation to the provider and rejects aborted output', async () => {
  const controller = new AbortController(), { gemini, seen } = fake();
  controller.abort();
  await assert.rejects(gemini.generate('a', body(), { signal: controller.signal }), code('NATIVE_TURN_ABORTED'));
  assert.equal(seen.length, 0);
  const active = new AbortController();
  const provider = { async runTurn(account, request, onDelta, context) {
    assert.equal(context.signal, active.signal);
    active.abort();
    return complete();
  } };
  const live = createGemini({ stageContext: false, getAccessToken: async () => 'fixture', provider });
  await assert.rejects(live.generate('a', body(), { signal: active.signal }), code('NATIVE_TURN_ABORTED'));
});

test('forwards actual inline image data through the provider image interface', async () => {
  const input = body();
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  input.contents.at(-1).parts.push({ inlineData: { mimeType: 'image/png', data: image } });
  const { gemini, seen } = fake();
  await gemini.generate('a', input);
  const content = seen[0][1].messages[0].content;
  assert.ok(Array.isArray(content));
  assert.deepEqual(content[1], { type: 'image_url', image_url: { url: `data:image/png;base64,${image}`, detail: 'auto' } });
  assert.ok(!content[0].text.includes(image));
  assert.match(content[0].text, /attachment/);
});

test('explicitly rejects unsupported media and local file references before provider access', async () => {
  for (const part of [
    { inlineData: { mimeType: 'audio/wav', data: 'AAAA' } },
    { fileData: { mimeType: 'image/png', fileUri: 'file:///must-not-read.png' } },
    { fileData: { mimeType: 'text/plain', fileUri: 'file:///must-not-read.txt' } },
    { videoMetadata: { startOffset: '1s' } },
  ]) {
    const input = body(), { gemini, seen } = fake();
    input.contents.at(-1).parts.push(part);
    await assert.rejects(gemini.generate('a', input), code('UNSUPPORTED_MEDIA'));
    assert.equal(seen.length, 0);
  }
});

test('rejects malformed or unsupported tool groups instead of silently dropping them', async () => {
  for (const group of [{ googleSearch: {} }, { functionDeclarations: [null] }, { functionDeclarations: 'bad' }]) {
    const input = body(), { gemini, seen } = fake();
    input.tools.push(group);
    await assert.rejects(gemini.generate('a', input), code('INVALID_NATIVE_TOOLS'));
    assert.equal(seen.length, 0);
  }
});

test('rejects schema validation keywords the bounded validator cannot enforce', async () => {
  const input = body(), { gemini, seen } = fake();
  input.tools = [{ functionDeclarations: [tool('constrained', {
    type: 'OBJECT', properties: { value: { type: 'STRING', pattern: '^only-this$' } },
  })] }];
  await assert.rejects(gemini.generate('a', input), code('UNSUPPORTED_TOOL_SCHEMA'));
  assert.equal(seen.length, 0);
});

test('keeps sanitized native proof on output verification failures without leaking response text', async () => {
  const { gemini } = fake(complete(undefined, { content: 'private raw output must not appear in errors' }));
  await assert.rejects(gemini.generate('a', body()), error => {
    assert.equal(error.code, 'INVALID_TOOL_JSON');
    assert.equal(error.nativeEvidence?.modelCompleted, true);
    assert.ok(!JSON.stringify(error).includes('private raw output'));
    return true;
  });
});

test('provider failures expose only safe error code, status, and native evidence', async () => {
  const secret = 'private-partial-output-and-tool-arguments';
  const provider = { async runTurn() {
    const error = Object.assign(new Error('Raw upstream detail ' + secret), {
      code: 'NATIVE_TURN_TIMEOUT', status: 504,
      partialResult: { content: secret, calls: [{ arguments: secret }] },
      content: secret, args: { secret },
      nativeEvidence: { phase: 'read', wireEnded: false, modelCompleted: false, rawText: secret },
      cause: new Error(secret),
    });
    error.stack = secret;
    throw error;
  } };
  const gemini = createGemini({ stageContext: false, getAccessToken: async () => 'fixture', provider });
  await assert.rejects(gemini.generate('a', body()), error => {
    assert.equal(error.code, 'NATIVE_TURN_TIMEOUT');
    assert.equal(error.status, 504);
    assert.equal(error.message, 'NATIVE_TURN_TIMEOUT');
    assert.deepEqual(Object.keys(error).sort(), ['code', 'nativeEvidence', 'status']);
    assert.equal(Object.hasOwn(error, 'stack'), false);
    assert.equal(Object.hasOwn(error, 'cause'), false);
    assert.ok(!JSON.stringify(error).includes(secret));
    assert.equal(error.nativeEvidence.modelCompleted, false);
    return true;
  });
});

test('provider error metadata cannot carry arbitrary upstream strings', async () => {
  const provider = { async runTurn() {
    throw Object.assign(new Error('private failure detail'), {
      code: 'private failure detail', status: 'private failure detail',
    });
  } };
  const gemini = createGemini({ stageContext: false, getAccessToken: async () => 'fixture', provider });
  await assert.rejects(gemini.generate('a', body()), error => {
    assert.equal(error.code, 'NATIVE_TURN_FAILED');
    assert.equal(error.status, 502);
    assert.equal(error.message, 'NATIVE_TURN_FAILED');
    assert.ok(!JSON.stringify(error).includes('private failure detail'));
    return true;
  });
});

test('preserves requested names from parametersJsonSchema and more than 64 declarations', () => {
  const input = body();
  input.tools = [{ functionDeclarations: Array.from({ length: 100 }, (_, index) => ({
    name: `declared_${index}`, parametersJsonSchema: {
      type: 'object', properties: { ExactCase: { type: ['string', 'null'] } }, required: ['ExactCase'],
    },
  })) }];
  const prepared = prepareRequest(input);
  assert.equal(prepared.tools.length, 100);
  assert.deepEqual(plain(decodeAssistant(JSON.stringify(toolMessage([
    call('declared_99', { ExactCase: null }, 'unchanged-99'),
  ])), prepared).tool_calls[0].function.arguments), { ExactCase: null });
});

// Real pinned provider + native codec, fake wire transport only: no auth or network.
async function wireFixture({ splitProtocol = false, text = JSON.stringify({ role: 'assistant', content: 'Actual fixture answer.' }),
  mode = 3, thinking = 2, complete = true, end = true, failOpen = false,
  endDelayMs = 0, terminalHttpStatus = 200, timeoutMs = 1000, withContinuation = false,
  attribution, fallback, downgradeReason, rejectSecond, stageContext = false,
  replyForTurn = () => text,
  remoteForTurn = () => 'fixture-remote-conversation' } = {}) {
  const { lengthDelimited: m, varintField: v } = await import('../vendor/gemini-app2api/native-wire/protobuf.mjs');
  const seen = { tokens: [], turns: [], uploads: [], cancelled: 0 };
  const frame = reply => m(1003, m(1, Buffer.concat([
    m(1, m(2, m(1, Buffer.from(reply)))), v(41, mode), v(42, thinking),
    v(9, Number(complete)), m(30, Buffer.from(attribution ?? `Used 4 ${mode === 8 ? 'Carbon' : mode === 1 ? 'Hydrogen' : 'Neon'} model`)),
    ...(fallback === undefined ? [] : [v(11, fallback)]),
    ...(downgradeReason === undefined ? [] : [v(31, downgradeReason)]),
  ])));
  const gemini = createGemini({ stageContext, splitProtocol,
    timeoutMs,
    async getAccessToken(accountId) { seen.tokens.push(accountId); return 'synthetic-fixture-token'; },
    async uploadImages(token, images) {
      assert.equal(token, 'synthetic-fixture-token');
      seen.uploads.push(images);
      return images.map(image => ({ mimeType: image.mimeType, blobId: 'fixture-blob' }));
    },
    openTurn(token, config) {
      assert.equal(token, 'synthetic-fixture-token');
      seen.turns.push(config);
      config.diagnostic?.event('transport_open', { bytes: 10000, promptBytes: Buffer.byteLength(config.messages[0].content) });
      if (failOpen) throw Object.assign(new Error('Fixture transport rejection'), { code: 'NATIVE_CONNECTION_FAILED' });
      return {
        events: { async *[Symbol.asyncIterator]() {
          if (seen.turns.length === 2 && rejectSecond) {
            if (rejectSecond === 'http-429') {
              yield { type: 'end', grpcStatus: 8, httpStatus: 429 };
            } else {
              if (rejectSecond === 'quota-with-text') yield { type: 'frame', bytes: m(1014, m(1, Buffer.concat([
                m(1, Buffer.from(remoteForTurn(2))), m(2, Buffer.from('opaque-fixture-session')),
              ]))) };
              yield { type: 'frame', bytes: m(1003, m(1, Buffer.concat([
                v(31, 8),
                ...(rejectSecond === 'quota-with-text' ? [m(1, m(2, m(1, Buffer.from('Partial output.'))))] : []),
              ]))) };
            }
            return;
          }
          if (withContinuation) yield { type: 'frame', bytes: m(1014, m(1, Buffer.concat([
            m(1, Buffer.from(remoteForTurn(seen.turns.length))), m(2, Buffer.from('opaque-fixture-session')),
          ]))) };
          yield { type: 'frame', bytes: frame(replyForTurn(seen.turns.length, config.messages[0].content)) };
          if (endDelayMs) await new Promise(resolve => setTimeout(resolve, endDelayMs));
          if (end) yield { type: 'end', grpcStatus: 0, httpStatus: terminalHttpStatus };
        } },
        cancel() { seen.cancelled++; },
      };
    },
  });
  return { gemini, seen };
}

test('native frames confirm only a new session at full initialization and then resume delta', async () => {
  for (const reuseOldRemote of [false, true]) {
    let receipt;
    const { gemini, seen } = await wireFixture({
      stageContext: true, withContinuation: true,
      remoteForTurn: turn => reuseOldRemote || turn < 3 ? 'old-remote' : 'fresh-remote',
      replyForTurn(turn, prompt) {
        if ([1, 3].includes(turn)) {
          receipt = /CONTEXT_RECEIPT=([a-f0-9]{32})/.exec(prompt)?.[1];
          assert.ok(receipt);
          return receipt;
        }
        return turn === 5 ? receipt : JSON.stringify({ role: 'assistant', content: 'fixture answer' });
      },
    });
    const input = body(), options = { conversationId: 'native-init' };
    const first = await gemini.generate('a', input, options);
    const scope = { ...options, accountId: 'a', model: 'gemini-neon', thinking: 2, geminiConversationId: 'old-remote' };
    const before = gemini.getMapping(scope);
    gemini.requestContextInitialization(scope);
    assert.equal(seen.turns.length, 2);
    const updated = followedBy(input, first.response, 'Distinct current user request.');
    if (reuseOldRemote) {
      await assert.rejects(gemini.generate('a', updated, options), code('CONTEXT_CHECK_FAILED'));
      const after = gemini.getMapping(scope);
      assert.equal(after.geminiConversationId, 'old-remote');
      assert.equal(after.syncedMessageCount, before.syncedMessageCount);
      assert.equal(after.syncVersion, 1);
      assert.equal(after.initializePending, undefined);
      assert.equal(seen.turns.length, 3);
      continue;
    }
    const initialized = await gemini.generate('a', updated, options);
    assert.equal(initialized.session.reason, 'manual_sync');
    assert.equal(seen.turns[2].continuation, undefined);
    assert.match(seen.turns[2].messages[0].content, /first task.*Distinct current user request/s);
    assert.doesNotMatch(seen.turns[3].messages[0].content, /Distinct current user request/);
    await gemini.checkContext(scope);
    const next = await gemini.generate('a', followedBy(updated, initialized.response), options);
    assert.equal(next.session.mode, 'continued');
    assert.equal(gemini.getMapping(scope).geminiConversationId, 'fresh-remote');
    assert.equal(gemini.getMapping(scope).syncVersion, 2);
    assert.doesNotMatch(seen.turns[5].messages[0].content, /first task|Distinct current user request/);
  }
});

test('only quota rejection before output preserves the existing native checkpoint', async () => {
  for (const outcome of ['http-429', 'quota-metadata', 'quota-with-text']) {
    const { gemini, seen } = await wireFixture({ withContinuation: true, rejectSecond: outcome });
    const input = body(), options = { conversationId: 'host-one' }, query = { accountId: 'a', ...options };
    const first = await gemini.generate('a', input, options), before = gemini.getMapping(query);
    const latest = followedBy(input, first.response);
    const rejected = outcome !== 'quota-with-text';
    await assert.rejects(gemini.generate('a', latest, options), error => {
      assert.equal(error.notSent, undefined);
      assert.equal(error.code, outcome === 'http-429' ? 'NATIVE_RATE_LIMITED' : 'NATIVE_QUOTA_INSUFFICIENT');
      return true;
    });
    if (rejected) {
      assert.deepEqual(gemini.getMapping(query), before);
      const next = await gemini.generate('a', latest, options);
      assert.equal(next.session.mode, 'continued');
      assert.deepEqual(seen.turns[2].continuation, seen.turns[1].continuation);
    } else {
      assert.equal(gemini.getMapping(query).status, 'blocked');
      await assert.rejects(gemini.generate('a', latest, options), code('CONTEXT_SYNC_REQUIRED'));
      assert.equal(seen.turns.length, 2);
    }
  }
});

test('actual pinned provider sends only one image-free user delta with the expected continuation bytes', async () => {
  const { gemini, seen } = await wireFixture({ withContinuation: true });
  const input = body(), options = { conversationId: 'host-one' };
  const first = await gemini.generate('a', input, options);
  assert.equal(first.session.reusable, true);
  const { normalizeChatRequest, CANONICAL_BUILT } = await import('../vendor/gemini-app2api/src/openai-contract.mjs');
  const original = normalizeChatRequest({ model: 'gemini-neon', thinking_level: 2, messages: prepareRequest(input).messages });
  assert.equal(first.session.fullBytes, Buffer.byteLength(original[CANONICAL_BUILT].messages[0].content));
  assert.ok(first.session.wireBytes < first.session.fullBytes);
  assert.equal(first.session.wireBytes, Buffer.byteLength(seen.turns[0].messages[0].content));
  const second = await gemini.generate('a', followedBy(input, first.response), options);
  assert.equal(second.session.mode, 'continued');
  assert.equal(seen.turns[0].continuation, undefined);
  assert.ok(Buffer.isBuffer(seen.turns[1].continuation));
  assert.equal(seen.turns[1].messages.length, 1);
  assert.equal(seen.turns[1].messages[0].role, 'user');
  assert.equal(typeof seen.turns[1].messages[0].content, 'string');
  assert.match(seen.turns[1].messages[0].content, /HOST_CONTEXT_DELTA/);
  assert.doesNotMatch(seen.turns[1].messages[0].content, /FULL SYSTEM|first task/);
  assert.equal(second.session.wireBytes, Buffer.byteLength(seen.turns[1].messages[0].content));
  assert.deepEqual(seen.turns[1].images, []);
});
test('uses the actual vendored native provider and verifies explicit model modes offline', async () => {
  for (const model of MODELS) {
    const { gemini, seen } = await wireFixture({ mode: model.modeCategory, thinking: 1 });
    const result = await gemini.generate('the-requested-account', body(), { model: model.id, thinking: 'low' });
    assert.deepEqual(seen.tokens, ['the-requested-account']);
    assert.equal(seen.turns.length, 1);
    assert.equal(seen.turns[0].modeCategory, model.modeCategory);
    assert.equal(seen.turns[0].thinkingLevel, 1);
    assert.equal(seen.turns[0].temporaryChat, true);
    assert.equal(seen.turns[0].allowNativeTools, undefined);
    assert.equal(seen.turns[0].smartModelSelection, undefined);
    assert.equal(result.response.candidates[0].content.parts[0].text, 'Actual fixture answer.');
    assert.equal(result.evidence.modelCompleted, true);
  }
});

test('real provider forwards decoded image bytes and uploaded attachments', async () => {
  const input = body(), image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  input.contents.at(-1).parts.push({ inlineData: { mimeType: 'image/png', data: image } });
  const { gemini, seen } = await wireFixture();
  await gemini.generate('a', input);
  assert.deepEqual(seen.uploads[0][0].data, Buffer.from(image, 'base64'));
  assert.equal(seen.turns[0].images[0].blobId, 'fixture-blob');
  assert.ok(!seen.turns[0].messages[0].content.includes(image));
  assert.match(seen.turns[0].messages[0].content, /FULL SYSTEM/);
});

test('verified image initialization retains a lease and text followups never upload historical images again', async () => {
  const input = body(), image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  input.contents.at(-1).parts.push({ inlineData: { mimeType: 'image/png', data: image } });
  const { gemini, seen } = await wireFixture({ withContinuation: true });
  const options = { conversationId: 'host-image-history' }, query = { accountId: 'a', ...options, model: 'gemini-neon', thinking: 2 };
  const first = await gemini.generate('a', input, options);
  const mapping = gemini.getMapping(query);
  assert.equal(first.evidence.modelCompleted, true); assert.equal(first.evidence.wireEnded, true);
  assert.equal(first.session.reusable, true); assert.equal(mapping.status, 'mapped');
  assert.equal(mapping.syncVersion, 1); assert.equal(mapping.syncedMessageCount, input.contents.length);
  assert.equal(mapping.geminiConversationId, 'fixture-remote-conversation');
  const second = await gemini.generate('a', followedBy(input, first.response), options);
  assert.ok(seen.turns[1].continuation);
  assert.equal(seen.uploads.length, 1);
  assert.deepEqual(seen.turns.map(turn => turn.images.length), [1, 0]);
  assert.equal(gemini.getMapping(query).syncVersion, 1);
  assert.equal(second.session.mode, 'continued');
  assert.equal(second.session.wireBytes, Buffer.byteLength(seen.turns[1].messages[0].content));
  assert.ok(second.session.wireBytes < first.session.wireBytes / 2);
});

test('replaced historical image bytes block both direct and queued continuation', async () => {
  const input = body(), image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  input.contents.at(-1).parts.push({ inlineData: { mimeType: 'image/png', data: image } });
  const prepared = prepareRequest(input);
  assert.match(prepared.hostContext.contents.at(-1).parts.at(-1).inlineData.sha256, /^[a-f0-9]{64}$/);
  const { gemini, seen } = await wireFixture({ withContinuation: true });
  const options = { conversationId: 'image-edit' }, first = await gemini.generate('a', input, options);
  const changed = followedBy(input, first.response);
  changed.contents.at(-3).parts.at(-1).inlineData.data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC';
  const query = { accountId: 'a', ...options, geminiConversationId: 'fixture-remote-conversation' };
  await assert.rejects(gemini.generate('a', changed, options), code('CONTEXT_SYNC_REQUIRED'));
  assert.equal(seen.turns.length, 1); assert.equal(seen.uploads.length, 1);
  assert.equal(gemini.getMapping(query).status, 'blocked');
  assert.equal(gemini.getMapping(query).geminiConversationId, query.geminiConversationId);
  gemini.requestContextCatchUp(query);
  await assert.rejects(gemini.generate('a', changed, options), code('CONTEXT_SYNC_REQUIRED'));
  assert.equal(seen.turns.length, 1); assert.equal(seen.uploads.length, 1);
});

test('new image delta uploads only new bytes and queued catch-up never reuploads unchanged image history', async () => {
  const input = body(), image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  input.contents.at(-1).parts.push({ inlineData: { mimeType: 'image/png', data: image } });
  const { gemini, seen } = await wireFixture({ withContinuation: true });
  const options = { conversationId: 'image-delta' }, query = { accountId: 'a', ...options,
    model: 'gemini-neon', thinking: 2, geminiConversationId: 'fixture-remote-conversation' };
  const first = await gemini.generate('a', input, options), secondBody = followedBy(input, first.response);
  secondBody.contents.at(-1).parts.push({ inlineData: { mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC' } });
  const second = await gemini.generate('a', secondBody, options);
  assert.equal(second.session.mode, 'continued');
  assert.equal(seen.turns[1].images.length, 1); assert.equal(seen.uploads[1].length, 1);
  assert.ok(Buffer.isBuffer(seen.turns[1].continuation));
  assert.equal(gemini.getMapping(query).geminiConversationId, 'fixture-remote-conversation');
  assert.equal(second.session.wireBytes, Buffer.byteLength(seen.turns[1].messages[0].content));
  gemini.requestContextCatchUp(query);
  const thirdBody = followedBy(secondBody, second.response), third = await gemini.generate('a', thirdBody, options);
  assert.equal(third.session.mode, 'continued');
  assert.deepEqual(seen.turns.map(turn => turn.images.length), [1, 1, 0]);
  assert.equal(seen.uploads.length, 2);
  assert.equal(gemini.getMapping(query).syncVersion, 1);
});

test('JSON data shaped like an attachment inside a tool observation never reuploads an old image', async () => {
  const input = body(), image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  input.contents.at(-1).parts.push({ inlineData: { mimeType: 'image/png', data: image } });
  const { gemini, seen } = fake(complete(toolMessage([call()]), { continuationHandle: sessionHandle() }));
  const options = { conversationId: 'image-shaped-json' }, first = await gemini.generate('a', input, options);
  const next = followedBy(input, first.response);
  next.contents.at(-1).parts.unshift({ functionResponse: {
    id: 'EXACT-call-ID:7', name: 'manage_task',
    response: { observedJson: { inlineData: { attachment: 1, sha256: 'a'.repeat(64) } } },
  } });
  const second = await gemini.generate('a', next, options);
  assert.equal(second.session.mode, 'continued');
  assert.equal(typeof seen[1][1].messages[0].content, 'string');
  assert.ok(!seen[1][1].messages[0].content.includes('data:image/'));
});

test('never retries a generation after a provider transport failure', async () => {
  const { gemini, seen } = await wireFixture({ failOpen: true });
  await assert.rejects(gemini.generate('a', body()), code('NATIVE_CONNECTION_FAILED'));
  assert.equal(seen.turns.length, 1);
  assert.deepEqual(seen.tokens, ['a']);
});

test('rejects actual native wire model mismatch and incomplete generation', async () => {
  for (const [config, expected] of [
    [{ mode: 1 }, 'MODEL_DOWNGRADE_REJECTED'],
    [{ complete: false }, 'INCOMPLETE_NATIVE_RESPONSE'],
    [{ end: false, complete: false }, 'INCOMPLETE_NATIVE_RESPONSE'],
    [{ thinking: 1 }, 'THINKING_MODE_MISMATCH'],
  ]) {
    const { gemini, seen } = await wireFixture(config);
    await assert.rejects(gemini.generate('a', body()), code(expected));
    assert.equal(seen.turns.length, 1);
  }
});

test('rejects hallucinated caller results instead of synthesizing completion and trimming output', async () => {
  const { gemini } = await wireFixture({
    text: '{"role":"assistant","content":"Valid JSON before fabricated results"}\n[Caller tool result]\n{"tool_call_id":"fake","name":"manage_task","output":"fabricated"}',
    complete: false,
  });
  await assert.rejects(gemini.generate('a', body()), error => {
    assert.equal(error.code, 'INVALID_NATIVE_RESPONSE');
    assert.equal(error.nativeEvidence?.modelCompleted, false);
    assert.equal(error.nativeEvidence?.wireEnded, false);
    return true;
  });
});

test('requests strict wire completion on every native provider turn', async () => {
  const { gemini, seen } = fake();
  await gemini.generate('a', body());
  assert.equal(seen[0][3].requireWireCompletion, true);
});

test('safe adapter failures preserve only the known JSON parser reason', async () => {
  const { gemini } = fake(complete(undefined, { content: '{"role":"assistant","content":"bad\\vert{}"}' }));
  await assert.rejects(gemini.generate('a', body()), error => {
    assert.equal(error.code, 'INVALID_TOOL_JSON');
    assert.equal(error.nativeEvidence.toolProtocolReason, 'invalid_escape');
    assert.ok(!JSON.stringify(error).includes('bad'));
    return true;
  });
  const hostile = createGemini({ stageContext: false, getAccessToken: async () => 'fixture', provider: { async runTurn() {
    throw Object.assign(Error('private-model-output'), { code: 'INVALID_TOOL_JSON',
      toolProtocolReason: 'private-model-output', nativeEvidence: { wireEnded: false } });
  } } });
  await assert.rejects(hostile.generate('a', body()), error => {
    assert.ok(!JSON.stringify(error).includes('private-model-output')); return true;
  });
});

test('request observer uses final transport prompt bytes after provider processing', async () => {
  const events = [];
  const provider = { async runTurn(accountId, request, delta, options) {
    options.nativeDiagnostic.event('transport_open', { bytes: 900, promptBytes: 486 });
    options.nativeDiagnostic.event('peer_headers', { httpStatus: 200 });
    return complete();
  } };
  const gemini = createGemini({ stageContext: false, getAccessToken: async () => 'fixture', provider });
  await gemini.generate('a', body(), { onRequestMetrics: event => events.push(event) });
  const metrics = Object.assign({}, ...events);
  assert.equal(metrics.sentPromptBytes, 486);
  assert.equal(metrics.actualWireBytes, 900);
  assert.equal(metrics.providerAttempts, 1);
  assert.equal(metrics.responseBytes, Buffer.byteLength(JSON.stringify({ role: 'assistant', content: 'Done.' })));
});

test('model rejection preserves bounded identity evidence in the request observer without raw attribution', async () => {
  const events = [];
  const { gemini } = await wireFixture({ attribution: 'Used Hydrogen model — private-extra-text' });
  await assert.rejects(gemini.generate('a', body(), { onRequestMetrics: value => events.push(value) }), error => {
    assert.equal(error.code, 'MODEL_DOWNGRADE_REJECTED');
    assert.equal(error.nativeEvidence.observedMode, 3);
    assert.equal(error.nativeEvidence.identityFailure, 'attribution_mismatch');
    assert.equal(error.nativeEvidence.attributionModel, 'gemini-hydrogen');
    assert.ok(!JSON.stringify(error).includes('private-extra-text'));
    return true;
  });
  const measured = Object.assign({}, ...events);
  assert.equal(measured.observedMode, 3);
  assert.equal(measured.identityFailure, 'attribution_mismatch');
  assert.equal(measured.attributionModel, 'gemini-hydrogen');
  assert.ok(!JSON.stringify(measured).includes('private-extra-text'));
});

test('strict native mode waits past upstream grace and uses the actual wire end', async () => {
  // Upstream compatibility grace is 2s. The adapter must observe this later end.
  const { gemini, seen } = await wireFixture({ endDelayMs: 2050, timeoutMs: 4000 });
  const started = Date.now();
  const result = await gemini.generate('a', body());
  assert.ok(Date.now() - started >= 2000);
  assert.equal(result.evidence.wireEnded, true);
  assert.equal(result.evidence.modelCompleted, true);
  assert.equal(seen.turns.length, 1);
});

test('mapping adapter exposes safe state and exact reset sends full context while retaining another CID', async () => {
  const { gemini, seen } = fake(complete(undefined, { continuationHandle: sessionHandle() }));
  assert.equal(typeof gemini.getMapping, 'function');
  const input = body(), one = { conversationId: 'host-one', model: 'gemini-neon', thinking: 2 },
    two = { ...one, conversationId: 'host-two' }, query = { accountId: 'a', ...one };
  const first = await gemini.generate('a', input, one), other = await gemini.generate('a', input, two);
  assert.equal(gemini.getMapping(query).geminiConversationId, 'private-remote-conversation');
  gemini.clearContinuations(query);
  assert.equal(gemini.getMapping(query).status, 'unmapped');
  await gemini.generate('a', followedBy(input, first.response), one);
  assert.equal(seen[2][3].continuation, undefined);
  assert.equal(seen[2][3].wireMessages, undefined);
  assert.match(seen[2][1].messages[0].content, /FULL SYSTEM/);
  await gemini.generate('a', followedBy(input, other.response), two);
  assert.ok(seen[3][3].continuation);
});
test('revoking pending adapter tickets prevents a late provider reply resurrecting its cursor', async () => {
  let release, entered, calls = 0;
  const ready = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const gemini = createGemini({ stageContext: false, getAccessToken: async () => 'fixture', provider: { async runTurn() {
    calls++; entered(); await gate; return complete(undefined, { continuationHandle: sessionHandle() });
  } } });
  assert.equal(typeof gemini.revokePendingContinuations, 'function');
  const query = { accountId: 'a', conversationId: 'host-one', model: 'gemini-neon', thinking: 2 };
  const generating = gemini.generate('a', body(), query); await ready;
  assert.equal(gemini.getMapping(query).status, 'busy');
  gemini.revokePendingContinuations(); release();
  assert.equal((await generating).session.reusable, false);
  assert.equal(gemini.getMapping(query).status, 'blocked');
  assert.equal(gemini.getMapping(query).geminiConversationId, null);
  await assert.rejects(gemini.generate('a', body(), query), code('CONTEXT_SYNC_REQUIRED'));
  assert.equal(calls, 1);
  assert.throws(() => gemini.requestContextCatchUp({ ...query, geminiConversationId: null }), code('CONTEXT_SYNC_REQUIRED'));
  gemini.clearContinuations(query);
  const synced = await gemini.generate('a', body(), query);
  assert.equal(calls, 2); assert.equal(synced.session.mode, 'full');
  assert.equal(synced.session.reason, 'first_request'); assert.equal(gemini.getMapping(query).status, 'mapped');
});

test('preflight failure at a different thinking level leaves the shared checkpoint unchanged', async () => {
  const { gemini, seen } = fake(complete(undefined, { continuationHandle: sessionHandle() }));
  const input = body(), options = { conversationId: 'host-one' }, first = await gemini.generate('a', input, options);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(gemini.generate('a', input, { ...options, thinking: 1, signal: controller.signal }));
  const query = { accountId: 'a', ...options, geminiConversationId: 'private-remote-conversation' };
  assert.equal(gemini.getMapping({ ...query, thinking: 1 }).status, 'mapped');
  assert.equal(gemini.getMapping({ ...query, thinking: 2 }).geminiConversationId, query.geminiConversationId);
  const latest = followedBy(input, first.response);
  assert.equal(seen.length, 1);
  const recovered = await gemini.generate('a', latest, options);
  assert.equal(recovered.session.mode, 'continued');
  assert.ok(seen[1][3].continuation);
  assert.equal(seen[1][3].continuation.expectedConvId, query.geminiConversationId);
});

test('queued catch-up sends only the changes in the same provider conversation', async () => {
  const { gemini, seen } = fake(complete(undefined, { continuationHandle: sessionHandle() }));
  assert.equal(typeof gemini.requestContextCatchUp, 'function');
  const input = body(), options = { conversationId: 'host-one' }, query = { accountId: 'a', ...options,
    model: 'gemini-neon', thinking: 2, geminiConversationId: 'private-remote-conversation' };
  const first = await gemini.generate('a', input, options);
  gemini.requestContextCatchUp(query); gemini.requestContextCatchUp(query); assert.equal(seen.length, 1);
  const latest = followedBy(input, first.response, 'CURRENT ONLY TASK');
  latest.systemInstruction.parts.push({ text: 'NEW COMPLETE PROJECT INSTRUCTIONS' });
  latest.tools[0].functionDeclarations.push(tool('new_tool'));
  const synced = await gemini.generate('a', latest, options);
  const wire = seen[1][3];
  assert.equal(wire.continuation.expectedConvId, query.geminiConversationId);
  assert.deepEqual(wire.continuation.bytes, sessionHandle().bytes);
  assert.equal(wire.wireMessages.length, 1);
  assert.match(wire.wireMessages[0].content, /HOST_CONTEXT_DELTA:\n/);
  assert.match(wire.wireMessages[0].content, /NEW COMPLETE PROJECT INSTRUCTIONS/);
  assert.match(wire.wireMessages[0].content, /CURRENT ONLY TASK/);
  assert.match(wire.wireMessages[0].content, /new_tool/);
  assert.doesNotMatch(wire.wireMessages[0].content, /first task/);
  assert.equal(synced.session.mode, 'continued'); assert.equal(synced.session.reason, 'account_catch_up');
  assert.equal(gemini.getMapping(query).syncVersion, 1);
  await gemini.generate('a', followedBy(latest, synced.response), options);
  assert.equal(seen[2][3].continuation.expectedConvId, query.geminiConversationId);
  assert.match(seen[2][3].wireMessages[0].content, /HOST_CONTEXT_DELTA/);
  assert.doesNotMatch(seen[2][3].wireMessages[0].content, /NEW COMPLETE PROJECT INSTRUCTIONS|first task/);
});
test('actual native transport keeps queued catch-up on the same conversation', async () => {
  const { gemini, seen } = await wireFixture({ withContinuation: true });
  const input = body(), options = { conversationId: 'host-one' }, query = { accountId: 'a', ...options,
    model: 'gemini-neon', thinking: 2, geminiConversationId: 'fixture-remote-conversation' };
  const first = await gemini.generate('a', input, options);
  gemini.requestContextCatchUp(query);
  const latest = followedBy(input, first.response, 'Latest actual host task');
  latest.systemInstruction.parts.push({ text: 'COMPLETE FRESH HOST RULES' });
  const synced = await gemini.generate('a', latest, options);
  assert.equal(synced.session.mode, 'continued');
  assert.equal(gemini.getMapping(query).geminiConversationId, 'fixture-remote-conversation');
  assert.ok(Buffer.isBuffer(seen.turns[1].continuation));
  assert.equal(seen.turns[1].messages.length, 1);
  assert.match(seen.turns[1].messages[0].content, /COMPLETE FRESH HOST RULES/);
  await gemini.generate('a', followedBy(latest, synced.response), options);
  assert.equal(gemini.getMapping(query).geminiConversationId, 'fixture-remote-conversation');
  assert.deepEqual(seen.turns[2].continuation, seen.turns[1].continuation);
  assert.match(seen.turns[2].messages[0].content, /HOST_CONTEXT_DELTA/);
  assert.doesNotMatch(seen.turns[2].messages[0].content, /COMPLETE FRESH HOST RULES/);
});
test('failed or rejected queued catch-up never advances successful metadata or retries the request', async () => {
  for (const failure of ['transport', 'incomplete', 'downgrade', 'schema']) {
    let calls = 0;
    const gemini = createGemini({ stageContext: false, getAccessToken: async () => 'fixture', provider: { async runTurn() {
      calls++;
      if (calls === 2 && failure === 'transport') throw Object.assign(Error('fixture'), { code: 'NATIVE_TURN_FAILED' });
      return complete(undefined, { continuationHandle: sessionHandle(), ...(calls === 2 ? {
        ...(failure === 'incomplete' ? { incomplete: true } : {}),
        ...(failure === 'downgrade' ? { model: 'wrong-model' } : {}),
        ...(failure === 'schema' ? { content: 'not-json' } : {}),
      } : {}) });
    } } });
    const options = { conversationId: 'host-one' }, input = body(), query = { accountId: 'a', ...options,
      model: 'gemini-neon', thinking: 2, geminiConversationId: 'private-remote-conversation' };
    const first = await gemini.generate('a', input, options), before = gemini.getMapping(query);
    gemini.requestContextCatchUp(query);
    const latest = followedBy(input, first.response);
    await assert.rejects(gemini.generate('a', latest, options));
    const after = gemini.getMapping(query);
    for (const key of ['syncVersion', 'initializedAt', 'lastSyncedAt', 'lastIncrementalAt', 'syncedMessageCount']) {
      assert.equal(after[key], before[key], failure + ' ' + key);
    }
    assert.equal(after.status, 'blocked'); assert.equal(after.syncPending, false); assert.equal(calls, 2);
    assert.equal(after.geminiConversationId, query.geminiConversationId);
    await assert.rejects(gemini.generate('a', latest, options), code('CONTEXT_SYNC_REQUIRED'));
    assert.equal(calls, 2);
    assert.throws(() => gemini.requestContextCatchUp(query), code('CONTEXT_SYNC_REQUIRED'));
  }
});

test('actual native queued catch-up rejects a different remote ID before committing successful progress', async () => {
  const { gemini, seen } = await wireFixture({ withContinuation: true,
    remoteForTurn: turn => turn === 2 ? 'wrong-remote' : 'fixture-remote-conversation' });
  const input = body(), options = { conversationId: 'host-one' }, query = { accountId: 'a', ...options,
    model: 'gemini-neon', thinking: 2, geminiConversationId: 'fixture-remote-conversation' };
  const first = await gemini.generate('a', input, options), before = gemini.getMapping(query);
  gemini.requestContextCatchUp(query);
  const latest = followedBy(input, first.response);
  await assert.rejects(gemini.generate('a', latest, options), code('CONTINUATION_STALE_HANDLE'));
  assert.equal(seen.turns.length, 2); assert.equal(gemini.getMapping(query).syncVersion, before.syncVersion);
  assert.equal(gemini.getMapping(query).status, 'blocked');
  assert.equal(gemini.getMapping(query).geminiConversationId, query.geminiConversationId);
  await assert.rejects(gemini.generate('a', latest, options), code('CONTEXT_SYNC_REQUIRED'));
  assert.equal(seen.turns.length, 2);
  assert.throws(() => gemini.requestContextCatchUp(query), code('CONTEXT_SYNC_REQUIRED'));
});

test('catch-up advances only after remote verification, even when no reusable handle is returned', async () => {
  for (const [invalidHandle, verified] of [[null, true], [null, false], [{ ...sessionHandle(), conversationId: 'wrong-remote' }, true]]) {
    let calls = 0;
    const gemini = createGemini({ stageContext: false, getAccessToken: async () => 'fixture', provider: { async runTurn() {
      return complete(undefined, { continued: verified, continuationHandle: ++calls === 2 ? invalidHandle : sessionHandle() });
    } } });
    const input = body(), query = { accountId: 'a', conversationId: 'host-one', model: 'gemini-neon', thinking: 2,
      geminiConversationId: 'private-remote-conversation' };
    const first = await gemini.generate('a', input, query), before = gemini.getMapping(query);
    gemini.requestContextCatchUp(query);
    const latest = followedBy(input, first.response);
    if (invalidHandle || !verified) {
      await assert.rejects(gemini.generate('a', latest, query), code('CONTINUATION_STALE_HANDLE'));
      assert.equal(gemini.getMapping(query).syncedMessageCount, before.syncedMessageCount);
      assert.equal(calls, 2);
      continue;
    }
    const result = await gemini.generate('a', latest, query);
    assert.equal(result.session.mode, 'continued'); assert.equal(result.session.reusable, false);
    const after = gemini.getMapping(query);
    assert.equal(after.status, 'blocked'); assert.equal(after.blockedReason, 'invalid_handle');
    assert.equal(after.geminiConversationId, query.geminiConversationId);
    assert.equal(after.syncVersion, before.syncVersion);
    assert.equal(after.syncedMessageCount, latest.contents.length);
    const next = followedBy(latest, result.response);
    await assert.rejects(gemini.generate('a', next, query), code('CONTEXT_SYNC_REQUIRED'));
    assert.equal(calls, 2);
    assert.throws(() => gemini.requestContextCatchUp(query), code('CONTEXT_SYNC_REQUIRED'));
  }
});

test('ordinary full and receipt snapshot share one lossless catalog and preserve the native history and policy', async t => {
  const input = body();
  input.toolConfig = { functionCallingConfig: { mode: 'AUTO', allowedFunctionNames: ['manage_task'] } };
  input.contents.at(-1).parts[0].text = '继续';
  input.contents[2].parts[0].functionResponse.response.result = '写入完成；验收失败 E17；下一步检查配置';
  const snapshots = [];
  for (const stageContext of [false, true]) {
    let calls = 0;
    const gemini = createGemini({ stageContext, getAccessToken: async () => 'fixture', provider: {
      async runTurn(account, request) {
        calls++;
        const text = request.messages[0].content;
        const receipt = /CONTEXT_RECEIPT=([a-f0-9]{32})/.exec(text)?.[1];
        if (calls === 1) {
          const snapshot = text.split('HOST_CONTEXT:\n')[1].split('\n\nCONTEXT_RECEIPT=')[0];
          snapshots.push(snapshot);
          assert.deepEqual(JSON.parse(snapshot.split('\n\nAVAILABLE_TOOLS:\n')[0]), input);
          assert.equal(snapshot.split('Host tool manage_task').length - 1, 1);
          assert.match(snapshot, /HOST_CONTEXT\.tools/);
        }
        return complete({ role: 'assistant', content: '写入已完成，验收停在 E17，下一步检查配置。' },
          { ...(receipt ? { content: receipt } : {}), continuationHandle: sessionHandle() });
      },
    } });
    const result = await gemini.generate('a', input, { conversationId: 'catalog' });
    assert.equal(calls, stageContext ? 2 : 1);
    if (!stageContext) t.diagnostic(`full prompt: ${result.session.fullBytes} -> ${result.session.wireBytes} bytes`);
  }
  assert.equal(snapshots[0], snapshots[1]);
});

test('mixed catalogs retain ambiguous declarations in both representations, and duplicate names fail before sending', async () => {
  for (const extra of [{ behavior: 'NON_BLOCKING' }, { parametersJsonSchema: { type: 'object', properties: {} } },
    { parametersJsonSchema: { type: 'OBJECT', properties: {} }, parameters: undefined },
    { parameters: { type: 'object', properties: {}, $comment: 'private annotation' } }]) {
    const input = body();
    Object.assign(input.tools[0].functionDeclarations[0], extra);
    const prepared = prepareRequest(input);
    const { gemini, seen } = fake();
    await gemini.generate('a', input);
    const text = seen[0][1].messages[0].content;
    assert.ok(text.includes(serializeContext(prepared.hostContext)));
    assert.ok(text.includes(serializeContext([prepared.tools[0]])));
    assert.ok(!text.includes(serializeContext(prepared.tools)));
  }
  const input = body(), { gemini, seen } = fake();
  input.tools[0].functionDeclarations.push(input.tools[0].functionDeclarations[0]);
  await assert.rejects(gemini.generate('a', input), { code: 'INVALID_TOOL_DECLARATION' });
  assert.equal(seen.length, 0);
});

test('compacted continue preserves evidence, tool updates, account gaps and the checkpoint across restart', async t => {
  const fs = await import('node:fs/promises'), os = await import('node:os'), path = await import('node:path');
  const { createPersistentContinuationStore } = await import('../src/session-persistence.mjs');
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'bridge-compact-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const options = { conversationId: 'compact-continue' }, outgoing = [];
  const full = body();
  const evidence = { completed: '写入配置', failed: '验收 E17', next: '核对环境变量' };
  full.contents[2].parts[0].functionResponse.response = evidence;
  full.contents.at(-1).parts = [{ text: '继续' }];
  const provider = { async runTurn(account, request, onDelta, context) {
    const text = context.wireMessages?.[0].content ?? request.messages[0].content;
    outgoing.push(text);
    let reply;
    if (!context.continuation) {
      const host = JSON.parse(text.split('HOST_CONTEXT:\n')[1].split('\n\nAVAILABLE_TOOLS:')[0]);
      assert.equal(host.contents.at(-1).parts[0].text, '继续');
      const event = host.contents[2].parts[0].functionResponse;
      assert.equal(event.id, host.contents[1].parts[1].functionCall.id);
      const { completed, failed, next } = event.response;
      reply = { role: 'assistant', content: `${completed}已完成，停在${failed}，下一步${next}` };
    } else {
      assert.equal(context.continuation.expectedConvId, `remote-${account}`);
      reply = text.includes('AVAILABLE_TOOLS_UPDATE:') ? toolMessage([call('inspect_env', {}, 'inspect-1')]) : undefined;
    }
    return complete(reply, { continuationHandle: { ...sessionHandle(), conversationId: `remote-${account}` } });
  } };
  const open = async () => createGemini({ stageContext: false, provider, getAccessToken: async () => 'fixture',
    continuationStore: await createPersistentContinuationStore({ dataDir: root }) });
  let gemini = await open();
  const first = await gemini.generate('a', full, options);
  assert.deepEqual(plain(first.response.candidates[0].content.parts), [{ text: '写入配置已完成，停在验收 E17，下一步核对环境变量' }]);
  assert.equal(first.session.reason, 'first_request');
  const second = followedBy(full, first.response, '核对环境变量');
  second.tools[0].functionDeclarations.push(tool('inspect_env', { type: 'object', properties: {}, additionalProperties: false }));
  const updated = await gemini.generate('a', second, options);
  assert.equal(updated.session.reason, 'matched_history');
  const third = followedBy(second, updated.response, '继续');
  third.contents.splice(-1, 0, { role: 'user', parts: [{ functionResponse: { name: 'inspect_env', id: 'inspect-1', response: { result: 'missing key' } } }] });
  const other = await gemini.generate('b', third, options);
  assert.equal(other.session.reason, 'first_request');
  const fourth = followedBy(third, other.response, '继续');
  const caught = await gemini.generate('a', fourth, options);
  assert.equal(caught.session.reason, 'account_catch_up');
  assert.deepEqual(JSON.parse(outgoing[3].split('HOST_CONTEXT_DELTA:\n')[1]).contents, fourth.contents.slice(second.contents.length + 1));
  assert.match(outgoing[3], /Do not replay/);
  const fifth = followedBy(fourth, caught.response, '继续');
  gemini = await open();
  const final = await gemini.generate('a', fifth, options);
  assert.equal(final.session.reason, 'matched_history');
  assert.deepEqual(JSON.parse(outgoing[4].split('HOST_CONTEXT_DELTA:\n')[1]).contents, fifth.contents.slice(-1));
  assert.equal(gemini.getMapping({ accountId: 'a', ...options }).syncedMessageCount, fifth.contents.length);
  assert.equal(outgoing.length, 5);
});


test('staging accepts an exactly framed receipt and rejects extra content or a missing handle', async () => {
  for (const outcome of ['fenced', 'extra', 'missing']) {
    const metrics = {}; let calls = 0;
    const gemini = createGemini({ getAccessToken: async () => 'fixture', provider: { async runTurn(account, request) {
      calls++;
      const token = /CONTEXT_RECEIPT=([a-f0-9]{32})/.exec(request.messages[0].content)?.[1];
      if (!token) return complete(undefined, { continuationHandle: sessionHandle() });
      return complete(undefined, { content: outcome === 'extra' ? token + ' done' : '```text\n' + token + '\n```',
        continuationHandle: outcome === 'missing' ? null : sessionHandle() });
    } } });
    const op = gemini.generate('a', body(), { conversationId: 'framing', onRequestMetrics: m => Object.assign(metrics, m) });
    if (outcome === 'fenced') { await op; assert.equal(calls, 2); }
    else {
      await assert.rejects(op, { code: 'CONTEXT_CHECK_FAILED' });
      assert.equal(metrics.receiptFailure, outcome === 'extra' ? 'value' : 'remote');
      assert.equal(calls, 1);
      assert.equal(gemini.getMapping({ accountId: 'a', conversationId: 'framing' }).syncedMessageCount, 0);
    }
  }
});

test('malformed assistant JSON after read result preserves receipt checkpoint and records only bounded diagnostics', async () => {
  const input = body(), metrics = {};
  const scope = { accountId: 'a', conversationId: 'read-recovery', model: 'gemini-neon', thinking: 2 };
  input.tools = [{ functionDeclarations: [tool('read_file', { type: 'object', properties: { path: { type: 'string' } } })] }];
  let calls = 0, receipt;
  const gemini = createGemini({ getAccessToken: async () => 'fixture', provider: {
    async runTurn(account, request, delta, context) {
      const text = (context.wireMessages ?? request.messages)[0].content;
      calls++;
      if (calls === 1) receipt = text.match(/CONTEXT_RECEIPT=([0-9a-f]{32})/)[1];
      if (calls === 2) return complete(toolMessage([call('read_file', {path:'sample'}, 'read-1')]), { continuationHandle: sessionHandle() });
      if (calls === 3 || calls === 4) {
        if (calls === 3) assert.match(text, /read-1/);
        return complete(undefined, { content: '```json\n{"role":!private-body}\n```', continuationHandle: sessionHandle() });
      }
      return complete(undefined, { content: receipt, continuationHandle: sessionHandle() });
    },
  } });
  const first = await gemini.generate('a', input, scope);
  input.contents.push(first.response.candidates[0].content, { role: 'user', parts: [
    { functionResponse: { id:'read-1', name:'read_file', response:{ result:'read OK' } } },
  ] });
  const before = gemini.getMapping(scope);
  await assert.rejects(gemini.generate('a', input, { ...scope, onRequestMetrics: m => Object.assign(metrics, m) }), { code:'INVALID_TOOL_JSON' });
  await gemini.checkContext(scope);
  gemini.retryContinuations(scope);
  assert.equal(gemini.getMapping(scope).canRetry, false);
  assert.equal(gemini.getMapping(scope).syncedMessageCount, before.syncedMessageCount);
  await assert.rejects(gemini.generate('a', input, scope), { code:'CONTEXT_SYNC_REQUIRED' });
  assert.equal(calls, 5);
  assert.equal(metrics.jsonCursor, 8);
  assert.equal(metrics.jsonFraming, 'fenced');
  assert.equal(metrics.jsonPayloadBytes, 22);
  assert.doesNotMatch(JSON.stringify(metrics), /private-body/);
});

test('repair one malformed JSON turn in place without resending tool results or accepting replay', async () => {
  for (const outcome of ['ok', 'repeat', 'bad', 'remote']) {
    const input = body(), scope = { accountId:'a', conversationId:'repair' }, metrics = {};
    let turns = 0;
    const gemini = createGemini({ getAccessToken: async () => 'fixture', provider: {
      async runTurn(account, request, delta, ctx) {
        const text = (ctx.wireMessages ?? request.messages)[0].content;
        turns++;
        if (turns === 1) return complete(undefined, { content: text.match(/CONTEXT_RECEIPT=([0-9a-f]{32})/)[1], continuationHandle: sessionHandle() });
        if (turns === 2) return complete(toolMessage([call()]), { continuationHandle: sessionHandle() });
        if (turns === 3) {
          assert.match(text, /completed-marker/);
          return complete(undefined, { content:'\uFEFF```JSON \n{"role":"assistant" "content":"done"}\n```',
            continuationHandle: { ...sessionHandle(), bytes: Buffer.from('latest') } });
        }
        assert.equal(turns, 4);
        assert.equal(ctx.continuation.bytes.toString(), 'latest');
        assert.ok(Buffer.byteLength(text) < 512);
        assert.doesNotMatch(text, /completed-marker|first task|HOST_CONTEXT/);
        return complete(outcome === 'repeat' ? toolMessage([call()]) : undefined, {
          ...(outcome === 'bad' ? { content:'{' } : {}),
          continuationHandle: outcome === 'remote' ? { ...sessionHandle(), conversationId:'other' } : sessionHandle() });
      },
    } });
    const first = await gemini.generate('a', input, scope);
    const before = gemini.getMapping(scope);
    input.contents.push(first.response.candidates[0].content, { role:'user', parts:[{functionResponse:{
      id:call().id, name:'manage_task', response:{ result:'completed-marker' } }}] });
    const op = gemini.generate('a', input, { ...scope, onRequestMetrics:m => Object.assign(metrics,m) });
    if (outcome === 'ok') {
      assert.equal((await op).response.candidates[0].content.parts[0].text, 'Done.');
      assert.equal(gemini.getMapping(scope).syncedMessageCount, input.contents.length);
      assert.equal(metrics.jsonRepair, 'succeeded');
    } else {
      await assert.rejects(op);
      assert.equal(metrics.jsonRepair, 'attempted');
      assert.equal(gemini.getMapping(scope).syncedMessageCount, before.syncedMessageCount);
    }
    assert.equal(turns, 4);
  }
});

test('native wire corrects JSON once with a short same-session prompt and counts both generations', async () => {
  const { gemini, seen } = await wireFixture({ withContinuation:true,
    replyForTurn: turn => turn === 2 ? '{"role":"assistant","content":!}' : '{"role":"assistant","content":"ok"}' });
  const input = body(), options = { conversationId:'wire-repair' }, metrics = {};
  const first = await gemini.generate('a', input, options);
  const next = followedBy(input, first.response, 'current-marker');
  const result = await gemini.generate('a', next, { ...options, onRequestMetrics:m => Object.assign(metrics,m) });
  assert.equal(result.session.reusable, true);
  assert.equal(seen.turns.length, 3);
  const prompt = seen.turns[2].messages[0].content;
  assert.ok(seen.turns[2].continuation);
  assert.ok(Buffer.byteLength(prompt) < 512);
  assert.doesNotMatch(prompt, /current-marker|first task/);
  assert.equal(metrics.providerAttempts, 2);
  assert.equal(metrics.sentPromptBytes, Buffer.byteLength(prompt) + Buffer.byteLength(seen.turns[1].messages[0].content));
});

test('explicit receipt recovery survives restart and rolls back failed persistence', async () => {
  const { ContinuationStore } = await import('../src/continuation.mjs');
  const scope = {accountId:'a',conversationId:'restart', model:'gemini-neon',thinking:2};
  const seed = new ContinuationStore(), input = body(), receipt = 'b'.repeat(32);
  const request = { ...scope, hostContext:input };
  seed.commit(seed.begin(request), { handle:sessionHandle(),receipt });
  seed.abort(seed.begin(request));
  const store = new ContinuationStore({snapshot:seed.exportState()});
  let broken=true, valid=false;
  store.flush = async () => { if(broken) throw Object.assign(Error(),{code:'CONTINUATION_STORAGE_FAILED'}); };
  const g=createGemini({continuationStore:store,getAccessToken:async()=> 'fixture',provider:{
    async runTurn(a,r,d,ctx){
      assert.equal(ctx.continuation.expectedConvId,sessionHandle().conversationId);
      const text=ctx.wireMessages[0].content;
      assert.doesNotMatch(text,/first task/);
      return complete(undefined,{continuationHandle:sessionHandle(),content:text.includes('CONTEXT_RECEIPT')
        ? valid ? receipt : 'wrong' : '\uFEFF```JSON \n{"role":"assistant","content":"ok"}\n```'});
    }
  }});
  const recover = {...scope,recover:true};
  await assert.rejects(g.checkContext(recover),{code:'CONTEXT_CHECK_FAILED'});
  valid=true;
  await g.checkContext(scope);
  assert.equal(g.getMapping(scope).status,'blocked');
  await assert.rejects(g.checkContext(recover),{code:'CONTINUATION_STORAGE_FAILED'});
  assert.equal(g.getMapping(scope).status,'blocked');
  broken=false;
  await g.checkContext(recover);
  assert.equal(g.getMapping(scope).status,'mapped');
  assert.equal(g.getMapping(scope).syncedMessageCount,input.contents.length);
  const restored = new ContinuationStore({snapshot:store.exportState()});
  const replay = createGemini({continuationStore:restored, getAccessToken:async()=> 'fixture', provider:{
    async runTurn(){ return complete(toolMessage([call()]), {continuationHandle:sessionHandle()}); }
  }});
  await assert.rejects(replay.generate('a',input,scope), {code:'INVALID_ASSISTANT_MESSAGE'});
  assert.equal((await g.generate('a',input,scope)).session.mode,'continued');
});

const splitReply = (prompt, answer) => {
  const receipt = prompt.match(/CONTEXT_RECEIPT=([a-f0-9]{32})/)?.[1];
  return receipt ? 'CONTEXT_RECEIPT=' + receipt + '\n' + answer : answer;
};
const requestsBlock = calls => '```json\n' + JSON.stringify({calls}) + '\n```';
test('preview: raw final text preserves invalid JSON escapes, Markdown and examples without executing them', () => {
  const prepared = prepareRequest(body());
  const content = '说明 "a"\nC:\\project\\new\\test \u005c\u005cvert{}\n' + requestsBlock([{name:'manage_task',arguments:args}]);
  assert.deepEqual(decodeAssistant('FINAL\r\n'+content,prepared,true),{role:'assistant',content});
  assert.throws(()=>decodeAssistant('FINAL\n  ',prepared,true));
  assert.throws(()=>decodeAssistant('FINAL\n答复',prepared));
  const required = prepareRequest({...body(),toolConfig:{functionCallingConfig:{mode:'ANY'}}});
  assert.throws(()=>decodeAssistant('FINAL\n答复',required,true),code('TOOL_CHOICE_NOT_SATISFIED'));
});
test('preview: compact tool records remain strict, ordered, scoped and schema checked', () => {
  const prepared = prepareRequest({...body(),toolConfig:{functionCallingConfig:{mode:'AUTO',allowedFunctionNames:['manage_task']}}});
  const entry = {name:'manage_task',arguments:args};
  const result=decodeAssistant(requestsBlock([entry,{...entry,arguments:{...args,TaskName:'Next'}}]),prepared,true);
  assert.equal(new Set(result.tool_calls.map(x=>x.id)).size,2);
  assert.deepEqual(plain(result.tool_calls[0].function),entry);
  for (const text of [requestsBlock([{...entry,name:'host_tool_0'}]),requestsBlock([{...entry,arguments:{}}]),
    requestsBlock([{...entry,id:'model-provided'}]),requestsBlock([]),requestsBlock([entry])+' prose',
    requestsBlock([entry])+'\n'+requestsBlock([entry]), JSON.stringify({calls:[entry]}),
    '```json\n{"calls":[],"calls":[]}\n```', 'some prose\n'+requestsBlock([entry])]) {
    assert.throws(()=>decodeAssistant(text,prepared,true));
  }
});
test('preview: single initialization binds receipt, parallel calls and subsequent results to the same prefix', async () => {
  let token;
  const {gemini,seen}=await wireFixture({stageContext:true,splitProtocol:true,withContinuation:true,
    replyForTurn(n,prompt){
      if(n===1){token=prompt.match(/CONTEXT_RECEIPT=([a-f0-9]{32})/)[1];
        return splitReply(prompt,requestsBlock([{name:'manage_task',arguments:args},{name:'host_tool_1',arguments:args}]));}
      if(n===3) return token;
      return 'FINAL\n完成。';
    }});
  const input=body(),scope={accountId:'a',conversationId:'preview',model:'gemini-neon',thinking:2};
  const first=await gemini.generate('a',input,scope);
  assert.equal(seen.turns.length,1);
  assert.equal(gemini.getMapping(scope).contextCheckKind,'receipt');
  const answer=first.response.candidates[0].content;
  input.contents.push(answer,{role:'user',parts:answer.parts.map(({functionCall:{id,name}})=>({functionResponse:{id,name,response:{result:'OK'}}}))});
  const next=await gemini.generate('a',input,scope);
  assert.equal(next.session.reason,'matched_history');
  assert.doesNotMatch(seen.turns[1].messages[0].content,/first task|CONTEXT_RECEIPT/);
  assert.equal(next.response.candidates[0].content.parts[0].text,'完成。');
  await gemini.checkContext(scope);
  assert.equal(gemini.getMapping(scope).syncedMessageCount,input.contents.length);
});
test('preview: missing or wrong receipt and missing remote fail before tool delivery, without replay',async()=>{
  for(const variant of ['missing','wrong','remote']){
    const {gemini,seen}=await wireFixture({splitProtocol:true,stageContext:true,withContinuation:variant!=='remote',
      replyForTurn(n,prompt){const text=requestsBlock([{name:'manage_task',arguments:args}]);
        return variant==='missing'?text:variant==='wrong'?'CONTEXT_RECEIPT='+'f'.repeat(32)+'\n'+text:splitReply(prompt,text);}});
    const scope={accountId:'a',conversationId:'fail'};
    await assert.rejects(gemini.generate('a',body(),scope),code('CONTEXT_CHECK_FAILED'));
    assert.equal(gemini.getMapping(scope).syncedMessageCount,0);
    assert.equal(seen.turns.length,1);
  }
});

test('preview: compare 40 identical host turns through the pinned provider with simulated frames',async t=>{
  for (const splitProtocol of [false,true]) {
    const answer = '完成。保留早期决定“蓝签”。';
    const {gemini,seen}=await wireFixture({stageContext:true,splitProtocol,withContinuation:true,replyForTurn(n,text){
      if(splitProtocol) return splitReply(text,'FINAL\n'+answer);
      return n===1 ? text.match(/CONTEXT_RECEIPT=([0-9a-f]{32})/)[1] : JSON.stringify({role:'assistant',content:answer});
    }});
    let input=body(), bytes=0, attempts=0, initial;
    for(let i=0;i<40;i++){
      const metrics={};
      const result=await gemini.generate('a',input,{conversationId:'forty',onRequestMetrics:m=>Object.assign(metrics,m)});
      assert.equal(result.session.reason,i?'matched_history':'first_request');
      assert.equal(result.response.candidates[0].content.parts[0].text,answer);
      if(!i){
        initial=metrics.sentPromptBytes;
        assert.equal(metrics.snapshotMode,splitProtocol?'inline':'staged');
      }
      assert.equal(metrics.replyFormat,splitProtocol?'final':'legacy');
      bytes+=metrics.sentPromptBytes; attempts+=metrics.providerAttempts;
      input=followedBy(input,result.response,'继续');
    }
    assert.equal(attempts,splitProtocol?40:41);
    assert.equal(bytes,seen.turns.reduce((acc,x)=>acc+Buffer.byteLength(x.messages[0].content),0));
    t.diagnostic(JSON.stringify({splitProtocol,attempts,initial,bytes,delta:seen.turns.at(-1).messages[0].content.length,deltaBytes:Buffer.byteLength(seen.turns.at(-1).messages[0].content)}));
  }
});
test('preview: persisted receipts, account catch-up, restart and explicit staged initialization', async t=>{
  const fs = await import('node:fs/promises'), os = await import('node:os'), path = await import('node:path');
  const { createPersistentContinuationStore } = await import('../src/session-persistence.mjs');
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'bridge-v2-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const options={conversationId:'handover'}, scope={ ...options,accountId:'a',model:'gemini-neon',thinking:2 };
  const prompts=[], receipts=new Map(); let manual=false;
  const provider={async runTurn(account,request,delta,ctx){
    const prompt=(ctx.wireMessages??request.messages)[0].content;
    prompts.push(prompt);
    const id=manual?'reset':'remote-'+account;
    if(ctx.continuation)assert.equal(ctx.continuation.expectedConvId,id);
    const token=prompt.match(/CONTEXT_RECEIPT=([0-9a-f]{32})/)?.[1];
    if(token) receipts.set(account,token);
    const content=manual && token ? token : prompt.startsWith('Return only the exact CONTEXT_RECEIPT') ? receipts.get(account)
      : splitReply(prompt,'FINAL\n已完成 '+account);
    return complete(undefined,{content,continuationHandle:{...sessionHandle(),conversationId:id}});
  }};
  const open=async()=>createGemini({splitProtocol:true,provider,getAccessToken:async()=> 'fixture',continuationStore:await createPersistentContinuationStore({dataDir:root})});
  let g=await open(),input=body();
  for(const [account,reason] of [['a','first_request'],['a','matched_history'],['b','first_request'],['a','account_catch_up']]){
    const result=await g.generate(account,input,options);
    assert.equal(result.session.reason,reason);
    input=followedBy(input,result.response,'继续');
  }
  assert.match(prompts[3],/已完成 b/); assert.match(prompts[3],/Do not replay/);
  assert.doesNotMatch(prompts[3],/first task/);
  g=await open();
  await g.checkContext(scope);
  const result=await g.generate('a',input,options);
  assert.equal(result.session.reason,'matched_history');
  assert.equal(g.getMapping(scope).syncVersion,1);
  manual=true;
  g.requestContextInitialization({...scope,geminiConversationId:'remote-a'});
  const reset=await g.generate('a',followedBy(input,result.response),options);
  assert.equal(reset.session.reason,'manual_sync');
  assert.equal(prompts.length,8);
  assert.equal(g.getMapping(scope).syncVersion,2);
  assert.equal(g.getMapping(scope).geminiConversationId,'reset');
});
test('preview: interrupted first turn does not publish tools, advance, or auto resend',async()=>{
  const {gemini,seen}=await wireFixture({stageContext:true,splitProtocol:true,withContinuation:true,complete:false,
    replyForTurn:(n,prompt)=>splitReply(prompt,requestsBlock([{name:'manage_task',arguments:args}]))});
  const scope={accountId:'a',conversationId:'aborted'};
  await assert.rejects(gemini.generate('a',body(),scope));
  await assert.rejects(gemini.generate('a',body(),scope),code('CONTEXT_SYNC_REQUIRED'));
  assert.equal(seen.turns.length,1);
  assert.equal(gemini.getMapping(scope).syncedMessageCount,0);
});

test('preview: failed checkpoint write cannot persist a tool call the host never received',async()=>{
  const {ContinuationStore}=await import('../src/continuation.mjs');
  const store=new ContinuationStore();
  let saves=0, disk;
  store.flush=async()=>{
    if (++saves===2) throw Object.assign(Error(),{code:'CONTINUATION_STORAGE_FAILED'});
    disk=store.exportState();
  };
  const scope={accountId:'a',conversationId:'save'};
  const g=createGemini({splitProtocol:true,continuationStore:store,getAccessToken:async()=> 'fixture',
    provider:{async runTurn(a,request){return complete(undefined,{content:splitReply(request.messages[0].content,
      requestsBlock([{name:'manage_task',arguments:args}])),continuationHandle:sessionHandle()});}}});
  await assert.rejects(g.generate('a',body(),scope),code('CONTINUATION_STORAGE_FAILED'));
  assert.equal(disk.records[0].status,'blocked');
  assert.equal(disk.records[0].prefixLength,0);
  assert.equal(disk.records[0].progress.syncedMessageCount,0);
  assert.deepEqual(disk.records[0].toolCalls,[]);
  assert.throws(()=>new ContinuationStore({snapshot:disk}).begin({...scope,hostContext:body()}),code('CONTEXT_SYNC_REQUIRED'));
});
test('preview: two same-name tools can return in reverse order after restart',async()=>{
  const {ContinuationStore}=await import('../src/continuation.mjs');
  const store=new ContinuationStore(),scope={accountId:'a',conversationId:'same-name'},input=body();
  const open=continuationStore=>createGemini({splitProtocol:true,continuationStore,getAccessToken:async()=> 'fixture',provider:{
    async runTurn(a,request,d,ctx){
      const text=(ctx.wireMessages??request.messages)[0].content;
      if(ctx.continuation) {
        assert.deepEqual(JSON.parse(text.split('in call order: ')[1].split('\n')[0]),ids);
        return complete(undefined,{content:'FINAL\nOK',continuationHandle:sessionHandle()});
      }
      return complete(undefined,{content:splitReply(text,requestsBlock(['one','two'].map(TaskName=>({
        name:'manage_task',arguments:{ ...args,TaskName }
      })))),continuationHandle:sessionHandle()});
    }
  }});
  const first=await open(store).generate('a',input,scope);
  const reply=first.response.candidates[0].content;
  const ids=reply.parts.map(p=>p.functionCall.id);
  input.contents.push(reply,{role:'user',parts:[...ids].reverse().map((id,i)=>({functionResponse:{id,name:'manage_task',response:{i}}}))});
  await open(new ContinuationStore({snapshot:store.exportState()})).generate('a',input,scope);
});
test('preview: literal tool_call examples in a final answer remain inert through transport',async()=>{
  const example='```tool_call\n{"name":"manage_task","arguments":{}}\n```';
  const {gemini}=await wireFixture({splitProtocol:true,stageContext:true,withContinuation:true,
    replyForTurn:(n,text)=>splitReply(text,'FINAL\n'+example)});
  const r=await gemini.generate('a',body(),{conversationId:'literal'});
  assert.deepEqual(plain(r.response.candidates[0].content.parts),[{text:example}]);
});

test('preview: no conflicting upstream tool or format directive on first and image turns',async()=>{
  const {gemini,seen}=await wireFixture({stageContext:true,splitProtocol:true,withContinuation:true,
    replyForTurn:(n,text)=>splitReply(text,'FINAL\n完成')});
  const input=body(),scope={conversationId:'preview-images'};
  const first=await gemini.generate('a',input,scope);
  const next=followedBy(input,first.response,'检查图片');
  next.contents.at(-1).parts.push({inlineData:{mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='}});
  await gemini.generate('a',next,scope);
  assert.equal(seen.uploads.length,1);
  for(const {messages} of seen.turns){
    assert.doesNotMatch(messages[0].content,/Tool calls are prohibited|one JSON assistant message/);
    assert.match(messages[0].content,/FINAL/);
  }
  assert.match(seen.turns[1].messages[0].content,/"attachment":1/);
});

test('preview: changed tools travel once, correction cannot turn text into a tool request',async()=>{
  const {gemini,seen}=await wireFixture({splitProtocol:true,stageContext:true,withContinuation:true,
    replyForTurn:(n,text)=>n===1?splitReply(text,'FINAL\nOK'):n===2?'{"role":"assistant","content":!}':
      requestsBlock([{name:'tool_v2',arguments:args}])});
  const scope={conversationId:'changed-catalog',accountId:'a'}, input=body();
  const first=await gemini.generate('a',input,scope);
  const next=followedBy(input,first.response);
  next.tools[0].functionDeclarations.push(tool('tool_v2'));
  await assert.rejects(gemini.generate('a',next,scope),code('INVALID_ASSISTANT_MESSAGE'));
  assert.equal(seen.turns.length,3);
  assert.equal(seen.turns[1].messages[0].content.split('Host tool tool_v2').length,2);
  assert.doesNotMatch(seen.turns[2].messages[0].content,/Host tool|first task/);
  assert.equal(gemini.getMapping(scope).syncedMessageCount,input.contents.length);
});

test('preview: one short correction for malformed compact calls, with no snapshot or receipt replay',async()=>{
  const {gemini,seen}=await wireFixture({splitProtocol:true,stageContext:true,withContinuation:true,
    replyForTurn:(n,text)=>n===1?splitReply(text,'```json\n{"calls":[{"name":!"broken"}]}\n```'):
      requestsBlock([{name:'host_tool_1',arguments:args}])});
  const scope={conversationId:'fix-once',accountId:'a'},metrics={};
  const r=await gemini.generate('a',body(),{...scope,onRequestMetrics:m=>Object.assign(metrics,m)});
  assert.equal(seen.turns.length,2);
  assert.equal(metrics.jsonRepair,'succeeded');
  assert.equal(metrics.providerAttempts,2);
  assert.doesNotMatch(seen.turns[1].messages[0].content,/CONTEXT_RECEIPT|first task|broken/);
  assert.equal(r.response.candidates[0].content.parts[0].functionCall.name,'host_tool_1');
  assert.equal(gemini.getMapping(scope).contextCheckKind,'receipt');
});
test('preview: a legacy checkpoint upgrades on a delta without a new snapshot',async()=>{
  const {ContinuationStore}=await import('../src/continuation.mjs');
  const store=new ContinuationStore(), input=body(), scope={accountId:'a',conversationId:'legacy'};
  const open=splitProtocol=>createGemini({splitProtocol,continuationStore:store,getAccessToken:async()=> 'fixture',provider:{
    async runTurn(a,request,d,ctx){
      const text=(ctx.wireMessages??request.messages)[0].content;
      if(splitProtocol) {assert.ok(ctx.continuation);assert.match(text,/FINAL/);assert.doesNotMatch(text,/first task/);}
      const token=text.match(/CONTEXT_RECEIPT=([a-f0-9]{32})/)?.[1];
      return complete(undefined,{content:token??JSON.stringify({role:'assistant',content:'ok'}),continuationHandle:sessionHandle()});
    }
  }});
  const first=await open(false).generate('a',input,scope);
  const next=await open(true).generate('a',followedBy(input,first.response),scope);
  assert.equal(next.session.reason,'matched_history');
  assert.equal(store.getMapping(scope).syncVersion,1);
});

test('preview: plain text syntax failures and tool JSON remain distinct across multiple calls',async t=>{
  const cases = ['C:\\work\\root', 'if (a \\vert{}\\vert{} b)', 'line one\nline two', 'the "quoted" section'];
  let rejected=0;
  const prepared=prepareRequest(body());
  for(const raw of cases){
    try{ decodeAssistant('{"role":"assistant","content":"'+raw+'"}',prepared); }
    catch(error){ assert.equal(error.code,'INVALID_TOOL_JSON');rejected++; }
    assert.equal(decodeAssistant('FINAL\n'+raw,prepared,true).content,raw);
  }
  assert.equal(rejected,4);
  t.diagnostic('Injected broken JSON text envelopes rejected: '+rejected+'; corresponding FINAL bodies preserved: '+cases.length);
});

test('section delta: exact replacement, independent scopes, failed turn, cold restart and policy fallback', async () => {
  const {ContinuationStore}=await import('../src/continuation.mjs');
  const store=new ContinuationStore(), sent=[];
  let failNext=false;
  const open=continuationStore=>createGemini({splitProtocol:true,stageContext:false,continuationStore,getAccessToken:async()=> 'fixture',provider:{
    async runTurn(account,r,d,ctx){
      sent.push((ctx.wireMessages??r.messages)[0].content);
      if(failNext){failNext=false;throw Object.assign(Error(),{code:'NATIVE_TURN_FAILED'});}
      return complete(undefined,{content:'FINAL\nOK',continuationHandle:sessionHandle()});
    }
  }});
  const g=open(store), input=body(),scope={accountId:'a',conversationId:'sections'};
  const section=(name,value)=>'<'+name+'>\r\n'+value+'\r\n</'+name+'>';
  const text=(rules,policy='ask')=>[section('identity','test'),section('terminal_sandbox',policy),
    section('skills','stable-secret'.repeat(120)),section('subagents','unchanged'),section('user_rules',rules)].join('\r\n\r\n');
  const sys=value=>({role:'user',parts:[{text:value}]});
  input.systemInstruction=sys(text('old'));
  const first=await g.generate('a',input,scope);
  const next=followedBy(input,first.response,'继续');
  next.systemInstruction=sys(text('new "文"'));
  failNext=true;
  await assert.rejects(g.generate('a',next,scope));
  g.retryContinuations(scope);
  const metrics={};
  const result=await g.generate('a',next,{...scope,onRequestMetrics:m=>Object.assign(metrics,m)});
  assert.equal(sent[1],sent[2]);
  assert.doesNotMatch(sent[2],/stable-secret|unchanged/);
  const delta=JSON.parse(sent[2].split('HOST_CONTEXT_DELTA:\n')[1]);
  assert.equal(delta.context.systemInstruction,undefined);
  assert.deepEqual(delta.systemSections,{user_rules:section('user_rules','new "文"')});
  assert.equal(text('old').replace(section('user_rules','old'),()=>delta.systemSections.user_rules),next.systemInstruction.parts[0].text);
  assert.equal(metrics.systemMode,'sections');
  assert.ok(metrics.systemSavedBytes>1000);
  assert.doesNotMatch(JSON.stringify(store.exportState()),/stable-secret|user_rules/);
  const third=followedBy(next,result.response,'继续');
  third.systemInstruction=sys(text('updated'));
  await open(new ContinuationStore({snapshot:store.exportState()})).generate('a',third,scope);
  assert.match(sent.at(-1),/stable-secret/);
  await g.generate('b',third,scope);
  assert.match(sent.at(-1),/stable-secret/);
  third.systemInstruction=sys(text('new "文"','deny'));
  await g.generate('a',third,scope);
  assert.match(sent.at(-1),/stable-secret/);
  assert.match(sent.at(-1),/deny/);
});

test('remove A, work on B, re-add verified A after restart and catch up only the missing messages', async t => {
  const fs=await import('node:fs/promises'), os=await import('node:os'), path=await import('node:path');
  const {createAccounts}=await import('../src/accounts.mjs');
  const {createHost}=await import('../src/host.mjs');
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'bridge-recover-'));
  const conversationId='11111111-1111-4111-8111-111111111111';
  const options={conversationId,model:'gemini-neon',thinking:2};
  const prompts=[];
  let accounts,host,g,subject='A',reject=false;
  const provider={async runTurn(id,request,delta,ctx){
    const prompt=(ctx.wireMessages??request.messages)[0].content;
    prompts.push({id,prompt,expected:ctx.continuation?.expectedConvId});
    if(reject)throw Object.assign(Error('timeout'),{code:'NATIVE_TURN_TIMEOUT'});
    return complete(undefined,{content:splitReply(prompt,'FINAL\nfinished-'+subject),
      continuationHandle:{...sessionHandle(),conversationId:'remote-'+subject}});
  }};
  async function boot(){
    accounts=await createAccounts({dataDir:root,fetchImpl:async()=>({ok:true,json:async()=>({
      sub:subject,email:'same@example.test',email_verified:true})})});
    host=await createHost({dataDir:root,accounts,nativeUrl:'https://daily-cloudcode-pa.googleapis.com',
      rpc:{list:async()=>[],getStatus:async()=>1,setEndpoint:async()=>{}},
      gemini:deps=>(g=createGemini({...deps,splitProtocol:true,provider}))});
  }
  t.after(async()=>{await host?.close();await fs.rm(root,{recursive:true,force:true});});
  const add=async()=>accounts.importCredential({accessToken:subject,expiresInSeconds:3600});
  await boot();
  const a=await add(),scope={...options,accountId:a.id};
  await host.select(scope);
  let input=body();
  const first=await g.generate(a.id,input,options);
  input=followedBy(input,first.response,'second task');
  const before=g.getMapping(scope);
  await host.remove({accountId:a.id,keepMappings:true});
  assert.equal((await host.state({conversationId})).mapping,null);
  subject='B';
  const b=await add();assert.notEqual(a.id,b.id);
  await host.select({...options,accountId:b.id});
  const second=await g.generate(b.id,input,options);
  assert.equal(second.session.reason,'first_request');
  input=followedBy(input,second.response,'继续');
  await host.close();await boot();
  subject='A';
  const recovered=await add();
  assert.equal(recovered.id,a.id);
  const selected=await host.select(scope);
  assert.equal(selected.mapping.syncedMessageCount,before.syncedMessageCount);
  assert.equal(selected.mapping.geminiConversationId,'remote-A');
  assert.equal(prompts.length,2);
  const third=await g.generate(recovered.id,input,options);
  assert.equal(third.session.reason,'account_catch_up');
  assert.equal(prompts[2].expected,'remote-A');
  assert.match(prompts[2].prompt,/finished-B/);
  assert.doesNotMatch(prompts[2].prompt,/first task/);
  const watermark=g.getMapping(scope).syncedMessageCount;
  assert.ok(watermark>before.syncedMessageCount);
  reject=true;
  await assert.rejects(g.generate(recovered.id,followedBy(input,third.response),options));
  assert.equal(prompts.length,4);
  assert.equal(g.getMapping(scope).syncedMessageCount,watermark);
  assert.equal(prompts[3].expected,'remote-A');
  await host.remove({accountId:a.id,keepMappings:true});
  await host.close();await boot();
  assert.equal((await add()).id,a.id);
  const blocked = await host.select(scope);
  assert.equal(blocked.mapping.status,'blocked');
  assert.equal(blocked.mapping.syncedMessageCount,watermark);
  await assert.rejects(g.generate(a.id,followedBy(input,third.response),options),{code:'CONTEXT_SYNC_REQUIRED'});
  assert.equal(prompts.length,4);
  await host.remove({accountId:a.id,keepMappings:false});
  assert.equal(g.getMapping(scope).syncedMessageCount,0);
  assert.notEqual((await add()).id,a.id);
});

test('network policy resolves Gemini before generation and never retries or advances on route error',async()=>{
  const origins=[];
  const routes={async connector(url){origins.push(url);throw Object.assign(Error('offline'),{code:'PROXY_UNSUPPORTED'});}};
  const gemini=createGemini({routes,stageContext:false,getAccessToken:async()=>{throw Error('must not start');}});
  await assert.rejects(gemini.generate('test',body(),{conversationId:'network-check'}),e=>e.notSent===true);
  assert.deepEqual(origins,['https://robinfrontend-pa.googleapis.com']);
  assert.equal(gemini.getMapping({accountId:'test',conversationId:'network-check'}).syncVersion,0);
});

test('unavailable image upload route cannot block a conversation before any request was sent',async()=>{
  for(const stageContext of [true,false]){
    const input=body(),seen=[];
    input.contents.at(-1).parts.push({inlineData:{mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='}});
    const routes={async connector(url){
      seen.push(url);
      if(url.includes('push.clients6'))throw Object.assign(Error(),{code:'PROXY_UNSUPPORTED'});
      return ()=>{throw Error('unexpected transport');};
    }};
    const g=createGemini({routes,stageContext,getAccessToken:async()=> 'mock'});
    for(let i=0;i<2;i++){
      await assert.rejects(g.generate('test',input,{conversationId:'upload'}),e=>e.notSent && e.code==='PROXY_UNSUPPORTED');
      assert.equal(g.getMapping({accountId:'test',conversationId:'upload'}).status,'unmapped');
    }
    assert.equal(seen.filter(url=>url.includes('push.clients6')).length,2);
  }
});

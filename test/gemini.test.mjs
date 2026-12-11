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
  return { seen, gemini: createGemini({ getAccessToken: async () => 'injected-fixture-token', provider }) };
}
const sessionHandle = () => ({ conversationId: 'private-remote-conversation', bytes: Buffer.from('private-opaque-handle') });
const followedBy = (input, response, text = 'Continue without repeating the original history.') => ({
  ...structuredClone(input), contents: [...structuredClone(input.contents),
    structuredClone(response.candidates[0].content), { role: 'user', parts: [{ text }] }],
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
test('invalid assistant JSON never commits an apparently complete continuation handle', async () => {
  const seen = [];
  const provider = { async runTurn(...args) {
    seen.push(args);
    return complete(undefined, { continuationHandle: sessionHandle(), ...(seen.length === 1 ? { content: 'invalid JSON' } : {}) });
  } };
  const gemini = createGemini({ getAccessToken: async () => 'fixture', provider }), input = body();
  await assert.rejects(gemini.generate('a', input, { conversationId: 'host-one' }), code('INVALID_TOOL_JSON'));
  assert.equal(seen[0][3].captureContinuation, true);
  await gemini.generate('a', input, { conversationId: 'host-one' });
  assert.equal(seen[1][3].continuation, undefined);
});
test('failed delta makes one provider request and explicit next attempt starts from full history', async () => {
  const seen = [];
  const provider = { async runTurn(...args) {
    seen.push(args);
    if (seen.length === 2) throw Object.assign(new Error('private stale cursor'), { code: 'CONTINUATION_STALE_HANDLE' });
    return complete(undefined, { continuationHandle: sessionHandle() });
  } };
  const gemini = createGemini({ getAccessToken: async () => 'fixture', provider }), input = body(), options = { conversationId: 'host-one' };
  const first = await gemini.generate('a', input, options), next = followedBy(input, first.response);
  await assert.rejects(gemini.generate('a', next, options), code('CONTINUATION_STALE_HANDLE'));
  assert.equal(seen.length, 2);
  assert.ok(seen[1][3].continuation);
  await gemini.generate('a', next, options);
  assert.equal(seen.length, 3); assert.equal(seen[2][3].continuation, undefined);
});
test('clearContinuations revokes pending replies and existing account cursors', async () => {
  const { gemini, seen } = fake(complete(undefined, { continuationHandle: sessionHandle() }));
  assert.equal(typeof gemini.clearContinuations, 'function');
  const input = body(), options = { conversationId: 'host-one' }, first = await gemini.generate('a', input, options);
  gemini.clearContinuations({ accountId: 'a' });
  await gemini.generate('a', followedBy(input, first.response), options);
  assert.equal(seen[1][3].continuation, undefined);
});
test('preflight cancellation and invalid requests discard a prior cursor', async () => {
  for (const invalid of ['cancelled', 'invalid-input']) {
    const { gemini, seen } = fake(complete(undefined, { continuationHandle: sessionHandle() }));
    const input = body(), options = { conversationId: 'host-one' }, first = await gemini.generate('a', input, options);
    const request = followedBy(input, first.response);
    const controller = new AbortController(); controller.abort();
    await assert.rejects(gemini.generate('a', invalid === 'invalid-input' ? {} : request,
      { ...options, ...(invalid === 'cancelled' ? { signal: controller.signal } : {}) }));
    await gemini.generate('a', request, options);
    assert.equal(seen[1][3].continuation, undefined, invalid);
  }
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
  assert.ok(request.messages[0].content.includes(JSON.stringify(prepared.tools)));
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

test('rejects duplicate JSON keys, incomplete JSON, markdown wrapping, and bounded output overflow', async () => {
  for (const text of ['{"role":"assistant","role":"user","content":"x"}', '{"role":"assistant"',
    '```json\n{"role":"assistant","content":"x"}\n```', JSON.stringify({ role: 'assistant', content: 'x'.repeat(262144) })]) {
    const { gemini } = fake(complete(undefined, { content: text }));
    await assert.rejects(gemini.generate('a', body()), code('INVALID_TOOL_JSON'));
  }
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
  const live = createGemini({ getAccessToken: async () => 'fixture', provider });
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
  const gemini = createGemini({ getAccessToken: async () => 'fixture', provider });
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
  const gemini = createGemini({ getAccessToken: async () => 'fixture', provider });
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
async function wireFixture({ text = JSON.stringify({ role: 'assistant', content: 'Actual fixture answer.' }),
  mode = 3, thinking = 2, complete = true, end = true, failOpen = false,
  endDelayMs = 0, terminalHttpStatus = 200, timeoutMs = 1000, withContinuation = false,
  remoteForTurn = () => 'fixture-remote-conversation' } = {}) {
  const { lengthDelimited: m, varintField: v } = await import('../vendor/gemini-app2api/native-wire/protobuf.mjs');
  const seen = { tokens: [], turns: [], uploads: [], cancelled: 0 };
  const frame = m(1003, m(1, Buffer.concat([
    m(1, m(2, m(1, Buffer.from(text)))), v(41, mode), v(42, thinking),
    v(9, Number(complete)), m(30, Buffer.from(`Used 4 ${mode === 8 ? 'Carbon' : mode === 1 ? 'Hydrogen' : 'Neon'} model`)),
  ])));
  const gemini = createGemini({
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
      if (failOpen) throw Object.assign(new Error('Fixture transport rejection'), { code: 'NATIVE_CONNECTION_FAILED' });
      return {
        events: { async *[Symbol.asyncIterator]() {
          if (withContinuation) yield { type: 'frame', bytes: m(1014, m(1, Buffer.concat([
            m(1, Buffer.from(remoteForTurn(seen.turns.length))), m(2, Buffer.from('opaque-fixture-session')),
          ]))) };
          yield { type: 'frame', bytes: frame };
          if (endDelayMs) await new Promise(resolve => setTimeout(resolve, endDelayMs));
          if (end) yield { type: 'end', grpcStatus: 0, httpStatus: terminalHttpStatus };
        } },
        cancel() { seen.cancelled++; },
      };
    },
  });
  return { gemini, seen };
}

test('actual pinned provider sends only one image-free user delta with the expected continuation bytes', async () => {
  const { gemini, seen } = await wireFixture({ withContinuation: true });
  const input = body(), options = { conversationId: 'host-one' };
  const first = await gemini.generate('a', input, options);
  assert.equal(first.session.reusable, true);
  assert.equal(first.session.fullBytes, Buffer.byteLength(seen.turns[0].messages[0].content));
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
  let release, entered;
  const ready = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const gemini = createGemini({ getAccessToken: async () => 'fixture', provider: { async runTurn() {
    entered(); await gate; return complete(undefined, { continuationHandle: sessionHandle() });
  } } });
  assert.equal(typeof gemini.revokePendingContinuations, 'function');
  const query = { accountId: 'a', conversationId: 'host-one', model: 'gemini-neon', thinking: 2 };
  const generating = gemini.generate('a', body(), query); await ready;
  assert.equal(gemini.getMapping(query).status, 'busy');
  gemini.revokePendingContinuations(); release();
  assert.equal((await generating).session.reusable, false);
  assert.equal(gemini.getMapping(query).status, 'unmapped');
});

test('preflight failure for one thinking level preserves a completed cursor for another level', async () => {
  const { gemini, seen } = fake(complete(undefined, { continuationHandle: sessionHandle() }));
  const input = body(), options = { conversationId: 'host-one' }, first = await gemini.generate('a', input, options);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(gemini.generate('a', input, { ...options, thinking: 1, signal: controller.signal }));
  await gemini.generate('a', followedBy(input, first.response), options);
  assert.ok(seen[1][3].continuation);
});

test('manual sync queues without generation then sends complete latest context once to the same provider conversation', async () => {
  const { gemini, seen } = fake(complete(undefined, { continuationHandle: sessionHandle() }));
  assert.equal(typeof gemini.requestContextSync, 'function');
  const input = body(), options = { conversationId: 'host-one' }, query = { accountId: 'a', ...options,
    model: 'gemini-neon', thinking: 2, geminiConversationId: 'private-remote-conversation' };
  const first = await gemini.generate('a', input, options);
  gemini.requestContextSync(query); gemini.requestContextSync(query); assert.equal(seen.length, 1);
  const latest = followedBy(input, first.response, 'CURRENT ONLY TASK');
  latest.systemInstruction.parts.push({ text: 'NEW COMPLETE PROJECT INSTRUCTIONS' });
  latest.tools[0].functionDeclarations.push(tool('new_tool'));
  const synced = await gemini.generate('a', latest, options);
  const wire = seen[1][3];
  assert.equal(wire.continuation.expectedConvId, query.geminiConversationId);
  assert.deepEqual(wire.continuation.bytes, sessionHandle().bytes);
  assert.equal(wire.wireMessages.length, 1);
  assert.match(wire.wireMessages[0].content, /Replace.*(?:previous|prior).*HOST_CONTEXT/i);
  assert.match(wire.wireMessages[0].content, /NEW COMPLETE PROJECT INSTRUCTIONS/);
  assert.match(wire.wireMessages[0].content, /CURRENT ONLY TASK/);
  assert.match(wire.wireMessages[0].content, /new_tool/);
  const prepared = prepareRequest(latest);
  const hostJson = wire.wireMessages[0].content.split('\n\nHOST_CONTEXT:\n')[1].split('\n\nAVAILABLE_TOOLS:\n')[0];
  assert.deepEqual(JSON.parse(hostJson), prepared.hostContext);
  assert.equal((wire.wireMessages[0].content.match(/first task/g) ?? []).length, 1);
  assert.equal(synced.session.mode, 'resynced'); assert.equal(synced.session.reason, 'manual_sync');
  assert.equal(gemini.getMapping(query).syncVersion, 2);
  await gemini.generate('a', followedBy(latest, synced.response), options);
  assert.equal(seen[2][3].continuation.expectedConvId, query.geminiConversationId);
  assert.match(seen[2][3].wireMessages[0].content, /HOST_CONTEXT_DELTA/);
  assert.doesNotMatch(seen[2][3].wireMessages[0].content, /NEW COMPLETE PROJECT INSTRUCTIONS|first task/);
});
test('actual native transport receives same-conversation full resync and returns to incremental history', async () => {
  const { gemini, seen } = await wireFixture({ withContinuation: true });
  const input = body(), options = { conversationId: 'host-one' }, query = { accountId: 'a', ...options,
    model: 'gemini-neon', thinking: 2, geminiConversationId: 'fixture-remote-conversation' };
  const first = await gemini.generate('a', input, options);
  gemini.requestContextSync(query);
  const latest = followedBy(input, first.response, 'Latest actual host task');
  latest.systemInstruction.parts.push({ text: 'COMPLETE FRESH HOST RULES' });
  const synced = await gemini.generate('a', latest, options);
  assert.equal(synced.session.mode, 'resynced');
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
test('failed or rejected manual sync never advances successful metadata or retries the request', async () => {
  for (const failure of ['transport', 'incomplete', 'downgrade', 'schema', 'remote']) {
    let calls = 0;
    const gemini = createGemini({ getAccessToken: async () => 'fixture', provider: { async runTurn() {
      calls++;
      if (calls === 2 && failure === 'transport') throw Object.assign(Error('fixture'), { code: 'NATIVE_TURN_FAILED' });
      return complete(undefined, { continuationHandle: sessionHandle(), ...(calls === 2 ? {
        ...(failure === 'incomplete' ? { incomplete: true } : {}),
        ...(failure === 'downgrade' ? { model: 'wrong-model' } : {}),
        ...(failure === 'schema' ? { content: 'not-json' } : {}),
        ...(failure === 'remote' ? { continuationHandle: { ...sessionHandle(), conversationId: 'wrong-remote' } } : {}),
      } : {}) });
    } } });
    const options = { conversationId: 'host-one' }, input = body(), query = { accountId: 'a', ...options,
      model: 'gemini-neon', thinking: 2, geminiConversationId: 'private-remote-conversation' };
    const first = await gemini.generate('a', input, options), before = gemini.getMapping(query);
    gemini.requestContextSync(query);
    if (failure === 'remote') assert.equal((await gemini.generate('a', followedBy(input, first.response), options)).session.reusable, false);
    else await assert.rejects(gemini.generate('a', followedBy(input, first.response), options));
    const after = gemini.getMapping(query);
    for (const key of ['syncVersion', 'initializedAt', 'lastSyncedAt', 'lastIncrementalAt', 'syncedMessageCount']) {
      assert.equal(after[key], before[key], failure + ' ' + key);
    }
    assert.equal(after.status, 'unmapped'); assert.equal(after.syncPending, false); assert.equal(calls, 2);
  }
});

test('actual native resync rejects a different remote ID before committing successful progress', async () => {
  const { gemini, seen } = await wireFixture({ withContinuation: true,
    remoteForTurn: turn => turn === 1 ? 'fixture-remote-conversation' : 'wrong-remote' });
  const input = body(), options = { conversationId: 'host-one' }, query = { accountId: 'a', ...options,
    model: 'gemini-neon', thinking: 2, geminiConversationId: 'fixture-remote-conversation' };
  const first = await gemini.generate('a', input, options), before = gemini.getMapping(query);
  gemini.requestContextSync(query);
  await assert.rejects(gemini.generate('a', followedBy(input, first.response), options), code('CONTINUATION_STALE_HANDLE'));
  assert.equal(seen.turns.length, 2); assert.equal(gemini.getMapping(query).syncVersion, before.syncVersion);
  assert.equal(gemini.getMapping(query).status, 'unmapped');
});

test('manual sync without a valid refreshed handle leaves prior progress and drops reusable mapping', async () => {
  let calls = 0;
  const gemini = createGemini({ getAccessToken: async () => 'fixture', provider: { async runTurn() {
    return complete(undefined, { continuationHandle: ++calls === 1 ? sessionHandle() : null });
  } } });
  const input = body(), query = { accountId: 'a', conversationId: 'host-one', model: 'gemini-neon', thinking: 2,
    geminiConversationId: 'private-remote-conversation' };
  const first = await gemini.generate('a', input, query), before = gemini.getMapping(query);
  gemini.requestContextSync(query);
  const result = await gemini.generate('a', followedBy(input, first.response), query);
  assert.equal(result.session.mode, 'resynced'); assert.equal(result.session.reusable, false);
  const after = gemini.getMapping(query);
  assert.equal(after.status, 'unmapped'); assert.equal(after.syncVersion, before.syncVersion);
  assert.equal(after.lastSyncedAt, before.lastSyncedAt); assert.equal(after.syncedMessageCount, input.contents.length);
});

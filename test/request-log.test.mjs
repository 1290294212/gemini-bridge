import test from 'node:test';
import assert from 'node:assert/strict';
import { RequestLog } from '../src/request-log.mjs';

const scope = { accountId: 'account-one', conversationId: 'host-one' };
const start = (log, extra = {}) => log.start({ ...scope, model: 'gemini-neon', thinking: 1, ...extra });

test('records observed metrics and deterministic elapsed time without assuming success', () => {
  let now = Date.parse('2026-12-11T01:00:00.000Z');
  const log = new RequestLog({ now: () => now });
  const id = start(log, { hostBytes: 123 });
  assert.match(id, /^[0-9a-f-]{36}$/);
  const running = log.list(scope)[0];
  assert.equal(running.id, id);
  assert.equal(running.sequence, 1);
  assert.equal(running.status, 'running');
  assert.equal(running.startedAt, '2026-12-11T01:00:00.000Z');
  assert.equal(running.completedAt, null);
  assert.equal(running.totalMs, null);
  assert.equal(running.hostBytes, 123);
  assert.equal(running.providerAttempts, 0);
  for (const key of ['mode', 'reason', 'fullPromptBytes', 'sentPromptBytes', 'actualWireBytes',
    'uploadedImageBytes', 'responseBytes', 'firstResponseMs', 'historyImages', 'newImages',
    'historyMessages', 'newMessages', 'remoteConversationId', 'observedMode', 'observedThinking',
    'wireEnded', 'modelCompleted', 'syncVersion', 'toolCalls', 'code', 'toolProtocolReason',
    'fallback', 'downgradeReason', 'identityFailure', 'attributionModel']) {
    assert.equal(running[key], null, key);
  }
  now += 25;
  log.update(id, { mode: 'continued', reason: 'matched_history', fullPromptBytes: 500,
    sentPromptBytes: 90, actualWireBytes: 145, historyMessages: 4, newMessages: 1,
    historyImages: 2, newImages: 1, uploadedImageBytes: 18, firstResponseMs: 25,
    providerAttempts: 1, remoteConversationId: 'remote-one', observedMode: 12,
    observedThinking: 1, wireEnded: true, modelCompleted: true, syncVersion: 1 });
  now += 75;
  log.finish(id, { status: 'succeeded', responseBytes: 200, toolCalls: 0 });
  const complete = log.list(scope)[0];
  assert.equal(complete.status, 'succeeded');
  assert.equal(complete.completedAt, '2026-12-11T01:00:00.100Z');
  assert.equal(complete.totalMs, 100);
  assert.equal(complete.mode, 'continued');
  assert.equal(complete.actualWireBytes, 145);
  assert.equal(complete.firstResponseMs, 25);
  assert.equal(complete.responseBytes, 200);
  assert.equal(complete.toolCalls, 0);
  assert.equal(complete.modelCompleted, true);
  assert.equal(complete.remoteConversationId, 'remote-one');
  complete.responseBytes = 999;
  assert.equal(log.list(scope)[0].responseBytes, 200, 'returned records are detached');
});

test('blocked requests retain missing measurements and zero observed provider attempts', () => {
  const log = new RequestLog();
  const id = start(log);
  log.finish(id, { status: 'blocked', code: 'CONTEXT_SYNC_REQUIRED' });
  const result = log.list(scope)[0];
  assert.equal(result.status, 'blocked');
  assert.equal(result.code, 'CONTEXT_SYNC_REQUIRED');
  assert.equal(result.providerAttempts, 0);
  for (const key of ['sentPromptBytes', 'actualWireBytes', 'uploadedImageBytes', 'responseBytes', 'firstResponseMs']) {
    assert.equal(result[key], null, key);
  }
  assert.doesNotThrow(() => log.update('not-in-log', { providerAttempts: 1 }));
  assert.doesNotThrow(() => log.finish('not-in-log', { status: 'failed' }));
});

test('filters both scopes and sorts newest first even when timestamps are equal', () => {
  const log = new RequestLog({ now: () => 1 });
  const first = start(log), otherAccount = start(log, { accountId: 'account-two' });
  const otherConversation = start(log, { conversationId: 'host-two' }), last = start(log);
  assert.deepEqual(log.list(scope).map(record => record.id), [last, first]);
  assert.deepEqual(log.list({ accountId: 'account-two', conversationId: 'host-one' }).map(record => record.id), [otherAccount]);
  assert.deepEqual(log.list({ accountId: 'account-one', conversationId: 'host-two' }).map(record => record.id), [otherConversation]);
  assert.deepEqual(log.list({ ...scope, accountId: 'unknown' }), []);
  assert.deepEqual(log.list({ accountId: {} }), []);
});

test('bounds memory and list size, evicting oldest finished before running records', () => {
  const log = new RequestLog({ maxEntries: 3 });
  const running = start(log), finished = start(log);
  log.finish(finished, { status: 'failed', code: 'NATIVE_TURN_FAILED' });
  const newer = start(log), newest = start(log);
  assert.deepEqual(log.list(scope).map(record => record.id), [newest, newer, running]);
  const overflow = start(log);
  assert.deepEqual(log.list(scope).map(record => record.id), [overflow, newest, newer]);
  assert.doesNotThrow(() => log.finish(running, { status: 'succeeded' }));
  const bounded = new RequestLog();
  for (let i = 0; i < 120; i++) start(bounded);
  assert.equal(bounded.list().length, 20);
  assert.equal(bounded.list({ limit: 1000 }).length, 20);
  assert.equal(bounded.list({ limit: 3 }).length, 3);
  assert.equal(bounded.list({ limit: 0 }).length, 0);
  assert.equal(bounded.list({ limit: 20 })[19].sequence, 101);
  assert.equal(bounded.list({ limit: 20, ...scope })[0].sequence, 120);
  const scoped = new RequestLog();
  for (let i = 0; i < 120; i++) start(scoped, { accountId: 'account-' + i });
  assert.equal(scoped.list({ accountId: 'account-19' }).length, 0);
  assert.equal(scoped.list({ accountId: 'account-20' }).length, 1);
  assert.equal(scoped.list({ accountId: 'account-119' }).length, 1);
});

test('drops unknown fields, objects and getters without stringifying or reading them', () => {
  let touches = 0;
  const hostile = { toString() { touches++; throw new Error('private'); },
    toJSON() { touches++; throw new Error('private'); }, [Symbol.toPrimitive]() { touches++; throw new Error('private'); } };
  const input = { ...scope, model: hostile, thinking: hostile, hostBytes: hostile,
    prompt: 'PRIVATE_PROMPT', source: hostile, headers: { authorization: 'PRIVATE_TOKEN' } };
  Object.defineProperty(input, 'responseBytes', { get() { touches++; throw new Error('private'); } });
  const log = new RequestLog();
  const id = log.start(input);
  const patch = { sentPromptBytes: hostile, actualWireBytes: hostile, mode: hostile,
    remoteConversationId: hostile, code: hostile, arguments: 'PRIVATE_ARGUMENTS', token: 'PRIVATE_TOKEN' };
  Object.defineProperty(patch, 'hostBytes', { get() { touches++; throw new Error('private'); } });
  Object.defineProperty(patch, 'unknown', { get() { touches++; throw new Error('private'); } });
  assert.doesNotThrow(() => log.update(id, patch));
  log.finish(id, { status: 'failed', code: 'PRIVATE_UPPERCASE_SECRET', toolProtocolReason: 'private-reason' });
  const result = log.list(scope)[0];
  assert.equal(touches, 0);
  for (const key of ['model', 'thinking', 'hostBytes', 'sentPromptBytes', 'actualWireBytes',
    'mode', 'remoteConversationId', 'code', 'toolProtocolReason']) assert.equal(result[key], null, key);
  assert.equal(result.prompt, undefined);
  assert.equal(result.arguments, undefined);
  assert.equal(result.headers, undefined);
  assert.equal(result.source, undefined);
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
});

test('allows only bounded finite metrics, explicit enums, booleans and public failure codes', () => {
  const log = new RequestLog();
  const id = start(log);
  for (const value of [-1, NaN, Infinity, '1', {}, 256 * 1024 * 1024 + 1]) {
    log.update(id, { sentPromptBytes: value, responseBytes: value });
  }
  log.update(id, { toolCalls: 1_000_001, historyMessages: 0.5, firstResponseMs: 86_400_001,
    observedMode: 65, observedThinking: 5, mode: 'automatic-full', reason: 'private',
    wireEnded: 1, modelCompleted: 'true', remoteConversationId: 'x'.repeat(257), syncVersion: Infinity,
    accountId: 'other', conversationId: 'other', model: 'other', thinking: 4, status: 'succeeded',
    totalMs: 999, startedAt: 'private', completedAt: 'private' });
  let result = log.list(scope)[0];
  for (const key of ['sentPromptBytes', 'responseBytes', 'toolCalls', 'historyMessages', 'firstResponseMs',
    'observedMode', 'observedThinking', 'mode', 'reason', 'wireEnded', 'modelCompleted',
    'remoteConversationId', 'syncVersion', 'completedAt', 'totalMs']) assert.equal(result[key], null, key);
  assert.equal(result.status, 'running');
  assert.equal(result.accountId, scope.accountId);
  assert.equal(result.model, 'gemini-neon');
  log.update(id, { sentPromptBytes: 256 * 1024 * 1024, historyMessages: 1_000_000,
    firstResponseMs: 86_400_000, observedMode: 64, observedThinking: 4, mode: 'full',
    reason: 'no_host_session', wireEnded: false, modelCompleted: false, syncVersion: 0 });
  log.finish(id, { status: 'failed', code: 'INVALID_TOOL_JSON', toolProtocolReason: 'invalid_escape' });
  result = log.list(scope)[0];
  assert.equal(result.sentPromptBytes, 256 * 1024 * 1024);
  assert.equal(result.historyMessages, 1_000_000);
  assert.equal(result.firstResponseMs, 86_400_000);
  assert.equal(result.observedMode, 64);
  assert.equal(result.observedThinking, 4);
  assert.equal(result.mode, 'full');
  assert.equal(result.reason, 'no_host_session');
  assert.equal(result.code, 'INVALID_TOOL_JSON');
  assert.equal(result.toolProtocolReason, 'invalid_escape');
  assert.equal(result.wireEnded, false);
  assert.equal(result.syncVersion, 0);
});

test('invalid clocks never produce negative, unbounded or nonfinite durations', () => {
  let now = 100;
  const log = new RequestLog({ now: () => now });
  const backwards = start(log);
  now = 99;
  log.finish(backwards, { status: 'failed' });
  assert.equal(log.list(scope)[0].totalMs, null);
  now = 0;
  const ancient = start(log);
  now = 86_400_001;
  log.finish(ancient, { status: 'failed' });
  assert.equal(log.list(scope)[0].totalMs, null);
  now = NaN;
  const unknown = start(log);
  log.finish(unknown, { status: 'failed' });
  assert.equal(log.list(scope)[0].startedAt, null);
  assert.equal(log.list(scope)[0].completedAt, null);
  assert.equal(log.list(scope)[0].totalMs, null);
});

test('finishing is idempotent and invalid statuses cannot manufacture success', () => {
  let now = 1;
  const log = new RequestLog({ now: () => now });
  const id = start(log);
  log.finish(id, { status: 'complete', responseBytes: 5 });
  assert.equal(log.list(scope)[0].status, 'running');
  assert.equal(log.list(scope)[0].responseBytes, null);
  now = 6;
  log.finish(id, { status: 'failed', code: 'NATIVE_TURN_TIMEOUT' });
  now = 20;
  log.finish(id, { status: 'succeeded', responseBytes: 5 });
  log.update(id, { providerAttempts: 20 });
  const record = log.list(scope)[0];
  assert.equal(record.status, 'failed');
  assert.equal(record.code, 'NATIVE_TURN_TIMEOUT');
  assert.equal(record.totalMs, 5);
  assert.equal(record.responseBytes, null);
  assert.equal(record.providerAttempts, 0);
});

test('retains bounded identity failure evidence without persisting raw attribution', () => {
  const log = new RequestLog();
  const id = start(log);
  log.update(id, { observedMode: 8, observedThinking: 1, fallback: 1, downgradeReason: 2,
    identityFailure: 'mode_mismatch', attributionModel: 'gemini-carbon',
    attribution: 'PRIVATE_RAW_ATTRIBUTION', observedAttribution: 'PRIVATE_RAW_ATTRIBUTION',
    upstreamMessage: 'PRIVATE_UPSTREAM_MESSAGE', requestedModel: 'PRIVATE_RAW_MODEL' });
  log.finish(id, { status: 'failed', code: 'MODEL_DOWNGRADE_REJECTED' });
  const record = log.list(scope)[0];
  assert.equal(record.observedMode, 8);
  assert.equal(record.fallback, 1);
  assert.equal(record.downgradeReason, 2);
  assert.equal(record.identityFailure, 'mode_mismatch');
  assert.equal(record.attributionModel, 'gemini-carbon');
  assert.equal(record.code, 'MODEL_DOWNGRADE_REJECTED');
  assert.ok(!JSON.stringify(record).includes('PRIVATE'));
  for (const key of ['attribution', 'observedAttribution', 'upstreamMessage', 'requestedModel']) {
    assert.equal(record[key], undefined);
  }
});

test('accepts only explicit identity enums and integer diagnostic bounds', () => {
  const log = new RequestLog(), id = start(log);
  for (const value of [-1, 0.5, 2, NaN, Infinity, '1', true, {}]) {
    log.update(id, { fallback: value });
    assert.equal(log.list(scope)[0].fallback, null);
  }
  for (const value of [-1, 0.5, 0x80000000, NaN, Infinity, '2', true, {}]) {
    log.update(id, { downgradeReason: value });
    assert.equal(log.list(scope)[0].downgradeReason, null);
  }
  for (const value of ['PRIVATE_RAW_ATTRIBUTION', 'gemini-fake', true, {}]) {
    log.update(id, { identityFailure: value, attributionModel: value });
    assert.equal(log.list(scope)[0].identityFailure, null);
    assert.equal(log.list(scope)[0].attributionModel, null);
  }
  for (const value of ['mode_mismatch', 'attribution_mismatch', 'fallback', 'provider_reason', 'missing_identity']) {
    log.update(id, { identityFailure: value });
    assert.equal(log.list(scope)[0].identityFailure, value);
  }
  for (const value of ['gemini-neon', 'gemini-carbon', 'gemini-hydrogen', 'gemini-flash-lite', 'unknown']) {
    log.update(id, { attributionModel: value });
    assert.equal(log.list(scope)[0].attributionModel, value);
  }
  log.update(id, { fallback: 0, downgradeReason: 0 });
  assert.equal(log.list(scope)[0].fallback, 0);
  assert.equal(log.list(scope)[0].downgradeReason, 0);
  log.update(id, { fallback: 1, downgradeReason: 0x7fffffff });
  assert.equal(log.list(scope)[0].fallback, 1);
  assert.equal(log.list(scope)[0].downgradeReason, 0x7fffffff);
});

test('records explicit native quota, permission and transport failures without accepting arbitrary codes', () => {
  const log = new RequestLog();
  for (const code of ['NATIVE_QUOTA_EXHAUSTED', 'NATIVE_QUOTA_INSUFFICIENT', 'NATIVE_RATE_LIMITED',
    'NATIVE_PERMISSION_OR_AUTH', 'NATIVE_CREDENTIAL_REQUIRED', 'NATIVE_AUTH_FAILED', 'ACCOUNT_LOGIN_REQUIRED',
    'NATIVE_UPSTREAM_UNAVAILABLE', 'NATIVE_CONNECTION_FAILED', 'NATIVE_STREAM_FAILED',
    'NATIVE_STREAM_RESET', 'NATIVE_STREAM_CLOSED_EARLY', 'NATIVE_HTTP_REJECTED',
    'NATIVE_INVALID_STATUS', 'NATIVE_RECEIVE_LIMIT', 'NATIVE_FRAME_REJECTED', 'NATIVE_READER_BUSY']) {
    const id = start(log);
    log.finish(id, { status: 'failed', code });
    assert.equal(log.list(scope)[0].code, code);
  }
  const id = start(log);
  log.finish(id, { status: 'failed', code: 'NATIVE_PRIVATE_UPPERCASE_ATTRIBUTION' });
  assert.equal(log.list(scope)[0].code, null);
});

test('never coerces identity evidence objects or executes attribution getters', () => {
  let touches = 0;
  const hostile = { toJSON() { touches++; throw new Error('private'); },
    toString() { touches++; throw new Error('private'); },
    [Symbol.toPrimitive]() { touches++; throw new Error('private'); } };
  const log = new RequestLog(), id = start(log);
  const patch = { fallback: hostile, downgradeReason: hostile, identityFailure: hostile, attributionModel: hostile,
    attribution: hostile };
  Object.defineProperty(patch, 'observedAttribution', { get() { touches++; throw new Error('private'); } });
  assert.doesNotThrow(() => log.update(id, patch));
  const record = log.list(scope)[0];
  for (const key of ['fallback', 'downgradeReason', 'identityFailure', 'attributionModel']) {
    assert.equal(record[key], null);
  }
  assert.equal(touches, 0);
  assert.ok(!JSON.stringify(record).includes('private'));
});

test('JSON failure diagnostics retain only bounded cursor, framing and size', () => {
  const log = new RequestLog(), id = start(log);
  log.update(id, { jsonCursor: 0, jsonPayloadBytes: 15, jsonFraming: 'unframed', raw: 'private-text' });
  log.update(id, { jsonCursor: -1, jsonPayloadBytes: Infinity, jsonFraming: 'private-text' });
  const [entry] = log.list(scope);
  assert.equal(entry.jsonCursor, 0);
  assert.equal(entry.jsonPayloadBytes, 15);
  assert.equal(entry.jsonFraming, 'unframed');
  assert.ok(!JSON.stringify(entry).includes('private-text'));
});

test('preview: bounded output and receipt modes contain no response text',()=>{
  const log=new RequestLog(),id=start(log);
  log.update(id,{replyFormat:'final',snapshotMode:'inline'});
  log.update(id,{replyFormat:'private-code',snapshotMode:'private-token'});
  const [row]=log.list(scope);
  assert.equal(row.replyFormat,'final');
  assert.equal(row.snapshotMode,'inline');
  assert.doesNotMatch(JSON.stringify(row),/private-/);
});

test('system update diagnostics only retain bounded counts and enums',()=>{
  const log=new RequestLog(),id=start(log);
  log.update(id,{systemMode:'sections',systemSavedBytes:42100,systemSentBytes:805,deltaMessageBytes:180});
  log.update(id,{systemMode:'private-text',systemSavedBytes:-1,systemSentBytes:Infinity,deltaMessageBytes:'private-text'});
  const [row]=log.list(scope);
  assert.equal(row.systemMode,'sections');
  assert.equal(row.systemSavedBytes,42100);
  assert.equal(row.systemSentBytes,805);
  assert.equal(row.deltaMessageBytes,180);
});

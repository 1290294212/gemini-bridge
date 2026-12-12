import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {
  quotaView,
  countdown,
  humanError,
  tierLabel,
  loginExpiryText,
} from '../panel/format.mjs';

class Element {
  constructor(tag = 'div') {
    Object.assign(this, {
      tag,
      value: '',
      textContent: '',
      hidden: false,
      disabled: false,
      dataset: {},
      style: {},
      attributes: {},
      listeners: {},
      children: [],
      className: '',
      classList: { toggle() {} },
    });
  }
  get options() { return this.children.filter(element => element.tag === 'option'); }
  append(...elements) { this.children.push(...elements); }
  replaceChildren(...elements) { this.children = elements; }
  setAttribute(key, value) { this.attributes[key] = value; }
  removeAttribute(key) { delete this.attributes[key]; if (key === 'href') this.href = ''; }
  addEventListener(type, callback) { this.listeners[type] = callback; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  focus() { this.focused = true; }
}

function findAll(root, predicate, out = []) {
  if (!root) return out;
  if (predicate(root)) out.push(root);
  for (const child of root.children || []) findAll(child, predicate, out);
  return out;
}

async function panel(initialOverrides = {}) {
  const elements = new Map(), timers = new Map(), requests = [];
  const get = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const accountA = {
    id: 'account-fixture-a',
    note: '本人账号 A',
    email: 'fixture-a@example.invalid',
    status: 'ready',
    quota: {
      updatedAt: '2026-12-11T00:00:00Z',
      freshness: 'fresh',
      usageRows: [
        { label: 'Weekly limit', providerPercent: 90, percentMeaning: 'used' },
        { label: 'Current usage', providerPercent: 25.5, percentMeaning: 'used', timestampMeaning: 'window_refresh', providerTimestamp: '2026-12-12T00:00:00Z' },
      ],
    },
    subscription: { tier: 'pro' },
  };
  const accountB = {
    id: 'account-fixture-b',
    note: '本人账号 B',
    email: 'fixture-b@example.invalid',
    status: 'needs_reauth',
    quota: { updatedAt: '2026-12-11T00:00:00Z', freshness: 'stale', staleReason: 'ttl_expired', usageRows: [] },
    subscription: { tier: 'free' },
  };
  const state = {
    enabled: true,
    closing: false,
    conversationId: 'conversation-fixture',
    binding: { accountId: accountA.id, model: 'gemini-neon', thinking: 1 },
    defaultBinding: null,
    accounts: [accountA, accountB],
    models: [
      { id: 'gemini-neon', name: 'Gemini Neon' },
      { id: 'gemini-hydrogen', name: 'Gemini Hydrogen' },
    ],
    host: { status: 'idle', canSwitch: true },
    lastReply: null,
    lastError: null,
    ...initialOverrides,
  };
  let stateFails = false, loginResolve, statusResolve, delayedStatus = false, delayedState = false, stateResolve;
  let clock = Date.now(), holdQuota = false, rejectQuota;
  const document = { hidden: false, getElementById: get, createElement: tag => new Element(tag), addEventListener(event,fn) {this[event]=fn;} };
  const window = {
    sidecar: {
      conversationId: state.conversationId,
      async fetch(route, options) {
        const body = JSON.parse(options.body);
        requests.push({ route, body });
        if (route === '/api/account/quota' && holdQuota) {
          holdQuota = false;
          return new Promise((_, reject) => { rejectQuota = reject; });
        }
        if (route === '/api/network/check') return {ok:true,json:async()=>state.network ?? {}};
        if (route === '/api/updates/check') return {ok:true,json:async()=>state.update ?? {status:'current',latest:'1.4.8'}};
        if (route === '/api/state' && stateFails) throw Object.assign(new Error(), { code: 'HOST_RPC_FAILED' });
        if (route === '/api/state' && delayedState) {
          delayedState = false;
          const oldState = structuredClone(state);
          return new Promise(resolve => { stateResolve = () => resolve({ ok: true, json: async () => oldState }); });
        }
        if (route === '/api/account/login') return new Promise(resolve => { loginResolve = resolve; });
        if (route === '/api/account/login-status' && delayedStatus) {
          return new Promise(resolve => { statusResolve = resolve; });
        }
        if (route === '/api/select') {
          if (body.connectionMode) state.connectionMode=body.connectionMode;
          state.binding = { accountId: body.accountId, model: body.model, thinking: body.thinking, revision: 2 };
          state.defaultBinding = state.binding;
        }
        if (route === '/api/mode') {
          state.enabled = !!body.enabled;
        }
        if (route === '/api/mapping/reset') {
          state.mapping = { ...state.mapping, status: 'unmapped', geminiConversationId: null, turns: 0, expiresAt: null };
        }
        if (route === '/api/mapping/sync') {
          state.mapping = { ...state.mapping, syncPending: false, catchUpPending: true };
          if (state.lastError?.conversationId === body.conversationId) state.lastError = null;
        }
        if (route === '/api/mapping/initialize') {
          state.mapping = { ...state.mapping, catchUpPending: undefined, initializePending: true };
        }
        return { ok: true, json: async () => route === '/api/state' ? structuredClone(state) : {} };
      },
    },
  };
  let sequence = 0;
  const setInterval = (callback, delay) => { timers.set(++sequence, { callback, delay }); return sequence; };
  const clearInterval = id => timers.delete(id);
  const timeouts = new Map();
  const setTimeout = (callback, delay) => { timeouts.set(++sequence, { callback, delay }); return sequence; };
  const clearTimeout = id => timeouts.delete(id);
  const source = (await fs.readFile(new URL('../panel/app.js', import.meta.url), 'utf8')).replace(/^import .*?;\s*/, '');
  const AsyncFunction = Object.getPrototypeOf(async function() {}).constructor;
  await new AsyncFunction(
    'window', 'document', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout',
    'Date', 'quotaView', 'countdown', 'humanError', 'tierLabel', 'loginExpiryText',
    source,
  )(
    window, document, setInterval, clearInterval, setTimeout, clearTimeout,
    class extends Date { static now(){return clock;} }, quotaView, countdown, humanError, tierLabel, loginExpiryText,
  );
  await new Promise(resolve => setImmediate(resolve));
  return {
    get, state, timers, timeouts, requests, document, advance(ms){clock+=ms;},
    failState(fail = true) { stateFails = fail; },
    delayNextState() { delayedState = true; },
    resolveState() { stateResolve(); },
    delayQuota() {holdQuota=true;},
    failOldQuota() {rejectQuota(Error('late'));},
    completeLoginStatus() {statusResolve({ok:true,json:async()=>({status:'completed'})});},
    delayLoginStatus() { delayedStatus = true; },
    resolveLoginStatus() { statusResolve({ ok: true, json: async () => ({ status: 'cancelled' }) }); },
    resolveLogin(id = 'login-fixture') {
      loginResolve({
        ok: true,
        json: async () => ({
          loginId: id,
          status: 'pending',
          expiresAt: '2026-12-11T04:00:00Z',
          authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?state=' + id,
        }),
      });
    },
  };
}

test('failed status polling invalidates old idle capability', async () => {
  const page = await panel();
  assert.equal(page.get('mode-toggle').disabled, false);
  page.failState();
  await [...page.timers.values()].find(timer => timer.delay === 3000).callback();
  assert.equal(page.get('mode-toggle').disabled, true);
  assert.equal(page.get('apply-selection').disabled, true);
  assert.match(page.get('host-status').textContent, /无法确认/);
});

const mapped = () => ({
  accountId: 'account-fixture-a', conversationId: 'conversation-fixture', model: 'gemini-neon', thinking: 1,
  status: 'mapped', geminiConversationId: 'synthetic-gemini-session-A', turns: 4,
  expiresAt: '2026-12-11T04:00:00Z',
});
test('the unified sync button queues catch-up and the remote check stays independent', async () => {
  const mapping = { ...mapped(), syncVersion: 3, syncedMessageCount: 321, canCheckContext: true };
  const page = await panel({ mapping });
  assert.equal(page.get('check-context').hidden, false);
  assert.equal(page.get('check-context').disabled, false);
  assert.match(page.get('context-check-hint').textContent, /续接.*没有.*回执/);
  await page.get('check-context').onclick();
  assert.equal(page.requests.filter(request => request.route === '/api/mapping/check').length, 1);
  await page.get('sync-context').onclick();
  await page.get('confirm-sync-context').onclick();
  assert.equal(page.get('sync-status').textContent, '待追平');
  assert.match(page.get('mapping-progress').textContent, /321/);
  assert.equal(page.requests.filter(request => request.route === '/api/mapping/sync').length, 1);
  assert.ok(!page.requests.some(request => /generate|send-message/.test(request.route)));
  const withReceipt = await panel({ mapping: { ...mapping, catchUpPending: true, contextCheckKind: 'receipt' } });
  assert.equal(withReceipt.get('check-context').disabled, false);
  await withReceipt.get('check-context').onclick();
  assert.equal(withReceipt.get('sync-status').textContent, '待追平');
  assert.match(withReceipt.get('notice-text').textContent, /仅核对旧回执/);
  withReceipt.get('notice-close').onclick();
  assert.match(withReceipt.get('context-check-hint').textContent, /已确认旧快照回执/);
});
test('full initialization requires modal confirmation and applies only to the displayed mapping', async () => {
  const page = await panel({ mapping: { ...mapped(), syncVersion: 3, syncedMessageCount: 324 } });
  const requests = () => page.requests.filter(request => request.route === '/api/mapping/initialize');
  assert.equal(page.get('initialize-context').disabled, false);
  await page.get('initialize-context').onclick();
  assert.equal(page.get('initialize-context-dialog').open, true);
  assert.equal(requests().length, 0);
  page.get('cancel-initialize-context').onclick();
  assert.equal(page.get('initialize-context-dialog').open, false);
  assert.equal(requests().length, 0);
  await page.get('initialize-context').onclick();
  page.state.mapping = { ...page.state.mapping, geminiConversationId: 'another-mapping' };
  await [...page.timers.values()].find(timer => timer.delay === 3000).callback();
  await page.get('confirm-initialize-context').onclick();
  assert.equal(requests().length, 0);
  await page.get('initialize-context').onclick();
  await page.get('confirm-initialize-context').onclick();
  assert.equal(requests().length, 1);
  assert.equal(requests()[0].body.confirmed, true);
  assert.equal(requests()[0].body.geminiConversationId, 'another-mapping');
  assert.equal(page.get('sync-status').textContent, '待全量同步');
  assert.match(page.get('mapping-progress').textContent, /324/);
  assert.ok(!page.requests.some(request => /generate|send-message/.test(request.route)));
});
test('mapping card follows the saved account and host conversation across both tabs', async () => {
  const page = await panel({ mapping: mapped() });
  assert.equal(page.get('mapping-id').textContent, 'synthetic-gemini-session-A');
  assert.equal(page.get('mapping-host-id').textContent, 'conversation-fixture');
  assert.match(page.get('mapping-account').textContent, /本人账号 A/);
  assert.equal(page.get('mapping-status').textContent, '已映射');
  assert.equal(page.get('reset-mapping').disabled, false);
  page.get('tab-session').onclick();
  assert.equal(page.get('mapping-id').textContent, 'synthetic-gemini-session-A');
  page.get('tab-accounts').onclick();
  assert.equal(page.get('mapping-id').textContent, 'synthetic-gemini-session-A');
  page.state.mapping = { ...mapped(), accountId: 'account-fixture-b' };
  await [...page.timers.values()].find(timer => timer.delay === 3000).callback();
  assert.equal(page.get('mapping-id').textContent, '—');
  assert.equal(page.get('reset-mapping').disabled, true);
});
test('reset uses the exact current mapping snapshot and waits for next send to rebuild', async () => {
  const page = await panel({ mapping: mapped() });
  await page.get('reset-mapping').onclick();
  assert.equal(page.get('reset-mapping-dialog').open, true);
  assert.ok(!page.requests.some(r => r.route === '/api/mapping/reset'));
  page.get('cancel-reset-mapping').onclick();
  assert.equal(page.get('reset-mapping-dialog').open, false);
  assert.ok(!page.requests.some(r => r.route === '/api/mapping/reset'));
  await page.get('reset-mapping').onclick();
  await page.get('confirm-reset-mapping').onclick();
  const requests = page.requests.filter(request => request.route === '/api/mapping/reset');
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body, {
    accountId: 'account-fixture-a', conversationId: 'conversation-fixture', model: 'gemini-neon',
    thinking: 1, geminiConversationId: 'synthetic-gemini-session-A',
  });
  assert.equal(page.get('mapping-id').textContent, '—');
  assert.equal(page.get('mapping-status').textContent, '待建立');
  assert.match(page.get('mapping-help').textContent, /下次发送.*完整初始化/);
  assert.match(page.get('notice-text').textContent, /下次发送/);
  assert.equal(page.get('reset-mapping').disabled, true);
  assert.ok(!page.requests.some(request => /generate|send-message/.test(request.route)));
});
test('reset is unavailable during busy or unknown state, draft configuration or missing scope', async () => {
  for (const overrides of [
    { host: { status: 'busy', canSwitch: false } },
    { host: { status: 'unknown', canSwitch: false } },
    { mapping: { ...mapped(), status: 'busy' } },
    { binding: null },
    { conversationId: null },
  ]) {
    const page = await panel({ mapping: mapped(), ...overrides });
    assert.equal(page.get('reset-mapping').disabled, true);
    await page.get('reset-mapping').onclick();
    assert.equal(page.requests.filter(request => request.route === '/api/mapping/reset').length, 0);
  }
  const page = await panel({ mapping: mapped() });
  page.get('model').value = 'gemini-hydrogen';
  page.get('model').onchange();
  assert.equal(page.get('reset-mapping').disabled, true);
});
test('a late pre-reset poll cannot restore a discarded mapping in the panel', async () => {
  const page = await panel({ mapping: mapped() });
  page.delayNextState();
  const stalePoll = [...page.timers.values()].find(timer => timer.delay === 3000).callback();
  await page.get('reset-mapping').onclick();
  await page.get('confirm-reset-mapping').onclick();
  page.resolveState(); await stalePoll;
  assert.equal(page.get('mapping-id').textContent, '—');
  assert.equal(page.get('reset-mapping').disabled, true);
});
test('configuration is the default tab and account edit expands below its summary until saved or cancelled', async () => {
  const page = await panel();
  assert.equal(page.get('panel-session').hidden, false);
  assert.equal(page.get('panel-accounts').hidden, true);
  assert.equal(page.get('selection-form').hidden, true);
  assert.equal(page.get('edit-selection').attributes['aria-expanded'], 'false');
  page.get('edit-selection').onclick();
  assert.equal(page.get('selection-form').hidden, false);
  assert.equal(page.get('edit-selection').attributes['aria-expanded'], 'true');
  page.get('model').value = 'gemini-hydrogen'; page.get('model').onchange();
  page.get('cancel-selection').onclick();
  assert.equal(page.get('selection-form').hidden, true);
  assert.equal(page.get('model').value, 'gemini-neon');
  assert.ok(!page.requests.some(request => request.route === '/api/select'));
  page.get('edit-selection').onclick();
  page.get('model').value = 'gemini-hydrogen'; page.get('model').onchange();
  await page.get('selection-form').onsubmit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.get('selection-form').hidden, true);
  assert.match(page.get('binding-model').textContent, /Gemini Hydrogen/);
});
test('sync version and confirmed times stay visible while incremental synchronization is queued', async () => {
  const progress = { ...mapped(), syncVersion: 3, initializedAt: '2026-12-11T02:00:00Z',
    lastSyncedAt: '2026-12-11T03:00:00Z', lastIncrementalAt: '2026-12-11T03:00:00Z',
    syncedMessageCount: 18, syncPending: false };
  const page = await panel({ mapping: progress });
  assert.equal(page.get('mapping-version').textContent, 'v3');
  assert.match(page.get('mapping-progress').textContent, /18/);
  assert.ok(page.get('mapping-last-sync').textContent !== '—');
  assert.equal(page.get('sync-context').disabled, false);
  await page.get('sync-context').onclick();
  assert.equal(page.get('sync-context-dialog').open, true);
  assert.ok(!page.requests.some(request => request.route === '/api/mapping/sync'));
  page.get('cancel-sync-context').onclick();
  assert.equal(page.get('sync-context-dialog').open, false);
  assert.ok(!page.requests.some(request => request.route === '/api/mapping/sync'));
  await page.get('sync-context').onclick();
  await page.get('confirm-sync-context').onclick();
  assert.equal(page.get('mapping-version').textContent, 'v3');
  assert.equal(page.get('sync-status').textContent, '待追平');
  assert.match(page.get('mapping-help').textContent, /下次发送.*只补发/);
  assert.deepEqual(page.requests.find(request => request.route === '/api/mapping/sync').body, {
    accountId: 'account-fixture-a', conversationId: 'conversation-fixture', model: 'gemini-neon',
    thinking: 1, geminiConversationId: 'synthetic-gemini-session-A',
  });
  assert.ok(!page.requests.some(request => /generate|send-message/.test(request.route)));
  const lost = await panel({ mapping: { ...progress, status: 'unmapped', geminiConversationId: null } });
  assert.equal(lost.get('mapping-version').textContent, 'v3');
  assert.equal(lost.get('sync-context').disabled, true);
  assert.match(lost.get('mapping-help').textContent, /最近成功|上次.*进度/);
});
test('completed media requests show real progress and remote ID rather than an uninitialized empty card', async () => {
  const page = await panel({ mapping: { ...mapped(), status: 'unmapped', geminiConversationId: null,
    lastGeminiConversationId: 'actual-media-session', nonReusableReason: 'media', syncVersion: 1,
    initializedAt: '2026-12-11T05:49:36.000Z', lastSyncedAt: '2026-12-11T05:49:36.000Z',
    lastIncrementalAt: null, syncedMessageCount: 218, syncPending: false } });
  assert.equal(page.get('mapping-id').textContent, 'actual-media-session');
  assert.equal(page.get('mapping-status').textContent, '已同步（全量）');
  assert.equal(page.get('mapping-version').textContent, 'v1');
  assert.match(page.get('mapping-progress').textContent, /218/);
  assert.notEqual(page.get('mapping-initialized').textContent, '—');
  assert.notEqual(page.get('mapping-last-sync').textContent, '—');
  assert.match(page.get('mapping-last-incremental').textContent, /全量/);
  assert.match(page.get('mapping-help').textContent, /图片/);
  assert.match(page.get('mapping-help').textContent, /最近成功会话/);
  assert.equal(page.get('sync-context').disabled, true);
  assert.equal(page.get('reset-mapping').disabled, true);
  assert.ok(!page.requests.some(request => /generate|send-message/.test(request.route)));
});

test('blocked existing mappings offer explicit recovery instead of implying automatic initialization', async () => {
  const page = await panel({ mapping: { ...mapped(), status: 'blocked', blockedReason: 'request_failed',
    requiresSync: true, syncVersion: 1, lastSyncedAt: '2026-12-11T05:49:36.000Z' } });
  assert.equal(page.get('mapping-status').textContent, '需确认同步');
  assert.equal(page.get('sync-context').disabled, true);
  assert.equal(page.get('reset-mapping').disabled, false);
  assert.match(page.get('mapping-help').textContent, /不会自动.*全量/);
  await page.get('sync-context').onclick();
  assert.equal(page.requests.filter(request => request.route === '/api/mapping/sync').length, 0);
});

test('request loading reflects only a real in-flight request and stops on unknown or terminal state', async () => {
  const page = await panel({ request: { status: 'running', startedAt: '2026-12-11T03:00:00Z', model: 'gemini-neon' } });
  assert.equal(page.get('request-spinner').hidden, false);
  assert.equal(page.get('activity-origin').textContent, '请求中');
  assert.match(page.get('activity').textContent, /Gemini Neon/);
  page.failState();
  await [...page.timers.values()].find(timer => timer.delay === 3000).callback();
  assert.equal(page.get('request-spinner').hidden, true);
  const idle = await panel({ request: { status: 'idle', startedAt: null, model: null } });
  assert.equal(idle.get('request-spinner').hidden, true);
});

test('request inspector displays exact byte and time measurements and no fake quota percentage', async () => {
  const page = await panel({ requestLog: [{
    id: 'synthetic-request', sequence: 1, status: 'succeeded', model: 'gemini-neon', thinking: 1,
    startedAt: '2026-12-11T06:44:00.000Z', completedAt: '2026-12-11T06:44:02.500Z',
    totalMs: 2500, firstResponseMs: 800, mode: 'continued', reason: 'matched_history',
    fullPromptBytes: 1239976, sentPromptBytes: 1433, hostBytes: 1280000, actualWireBytes: 3900,
    historyMessages: 235, newMessages: 1, historyImages: 1, newImages: 0,
    uploadedImageBytes: 0, responseBytes: 70, providerAttempts: 1, toolCalls: 0,
    remoteConversationId: 'remote-test', modelCompleted: true, wireEnded: true, syncVersion: 1,
  }] });
  const row = page.get('request-log').children[0];
  const diagnostic = findAll(row, el => el.className === 'request-diagnostics')[0];
  assert.equal(row.open, false);
  assert.ok(diagnostic);
  assert.equal(diagnostic.open, false);
  assert.deepEqual(findAll(diagnostic, el => el.tag === 'h4').map(el => el.textContent), ['传输与响应', '上下文']);
  const texts = findAll(page.get('request-log'), () => true).map(node => node.textContent).join('\n');
  assert.match(texts, /1\.4 KB/);
  assert.match(texts, /1\.22 MB/);
  assert.ok(findAll(row, el => el.title === '1,433 B').length);
  assert.match(texts, /2\.50 s/);
  assert.match(texts, /800 ms/);
  assert.match(texts, /增量/);
  assert.match(texts, /235/);
  assert.match(texts, /remote-test/);
  assert.doesNotMatch(texts, /历史图片|未测得/);
  assert.doesNotMatch(texts, /节省额度|省.*token|100%/i);
  assert.ok(!page.requests.some(request => /generate|send-message/.test(request.route)));
  row.open = true;
  diagnostic.open = true;
  page.state.requestLog[0].totalMs = 2600;
  await [...page.timers.values()].find(timer => timer.delay === 3000).callback();
  const updated = page.get('request-log').children[0];
  assert.equal(updated.open, true);
  assert.equal(findAll(updated, el => el.className === 'request-diagnostics')[0].open, true);
});
test('request diagnostics show applicable failure evidence and omit unknown fields', async () => {
  const page = await panel({ requestLog: [{
    id: 'synthetic-rejected-request', sequence: 1, status: 'failed', model: 'gemini-neon',
    fallback: 1, downgradeReason: 2, identityFailure: 'mode_mismatch', attributionModel: 'gemini-carbon',
  }] });
  const rows = () => new Map(findAll(page.get('request-log'), el => el.className === 'request-metrics')
    .flatMap(list => list.children)
    .map(row => row.children.map(node => node.textContent)));
  assert.equal(rows().get('上游回退'), '是');
  assert.equal(rows().get('降级原因码'), '2');
  assert.equal(rows().get('模型校验'), '模型模式不符');
  assert.equal(rows().get('归属模型'), 'Gemini Carbon');
  page.state.requestLog = [{ id: 'unknown-measurements', sequence: 2, status: 'blocked',
    identityFailure: '<unsafe-identity>', attributionModel: '<unsafe-model>', providerAttempts: 0,
    contextBlockReason: 'prefix_mismatch', expectedHistoryMessages: 320, historyMessages: 321,
    code: 'CONTEXT_SYNC_REQUIRED' }];
  await [...page.timers.values()].find(timer => timer.delay === 3000).callback();
  assert.equal(rows().get('上游请求'), '0 次');
  assert.equal(rows().get('已确认前缀 / 入站消息'), '320 / 321');
  assert.equal(rows().get('拦截原因'), '已确认历史内容有变化');
  assert.equal(rows().get('错误代码'), 'CONTEXT_SYNC_REQUIRED');
  assert.equal(rows().has('实际出站载荷'), false);
  assert.equal(rows().has('归属模型'), false);
  page.state.requestLog = [{ id: 'receipt-timeout', sequence: 3, status: 'failed', mode: 'context_check',
    reason: 'receipt_check', code: 'CONTEXT_CHECK_FAILED', causeCode: 'NATIVE_TURN_TIMEOUT', sentPromptBytes: 152, providerAttempts: 1 }];
  await [...page.timers.values()].find(timer => timer.delay === 3000).callback();
  assert.equal(rows().get('具体原因'), 'NATIVE_TURN_TIMEOUT');
  assert.match(page.get('request-log').children[0].children[0].children[0].children.at(-1).textContent, /回执检查/);
  page.state.requestLog = [{ id: 'explicit-no-fallback', sequence: 3, status: 'succeeded',
    fallback: 0, downgradeReason: 0, attributionModel: 'unknown' }];
  await [...page.timers.values()].find(timer => timer.delay === 3000).callback();
  assert.equal(findAll(page.get('request-log'), el => el.className === 'request-diagnostics').length, 0);
});
test('a complete resync reply without a reusable cursor never claims synchronization committed', async () => {
  const page = await panel({ lastReply: { conversationId:'conversation-fixture', model: 'gemini-neon', at: '2026-12-11T03:00:00Z',
    session: { mode: 'resynced', reusable: false, fullBytes: 10000, wireBytes: 11000 } } });
  assert.doesNotMatch(page.get('activity').textContent, /同步成功/);
  assert.match(page.get('activity').textContent, /未建立|未提交/);
});

test('a late status from cancelled OAuth cannot overwrite a newer login', async () => {
  const page = await panel();
  page.get('add-account').onclick();
  let pending = page.get('login-form').onsubmit({ preventDefault() {} });
  page.resolveLogin('login-A'); await pending;
  page.delayLoginStatus();
  const oldStatus = [...page.timers.values()].find(timer => timer.delay === 1800).callback();
  await page.get('close-login').onclick();
  page.get('add-account').onclick();
  pending = page.get('login-form').onsubmit({ preventDefault() {} });
  page.resolveLogin('login-B'); await pending;
  page.resolveLoginStatus(); await oldStatus;
  assert.match(page.get('open-login').href, /login-B/);
  assert.ok([...page.timers.values()].some(timer => timer.delay === 1800));
});

test('closing an OAuth dialog before start returns cancels and discards the late login', async () => {
  const page = await panel();
  page.get('add-account').onclick();
  const pending = page.get('login-form').onsubmit({ preventDefault() {} });
  await page.get('close-login').onclick();
  page.resolveLogin(); await pending;
  assert.equal(page.get('login-dialog').open, false);
  assert.equal(page.requests.filter(request => request.route === '/api/account/cancel-login').length, 1);
  assert.ok(![...page.timers.values()].some(timer => timer.delay === 1800));
  page.get('add-account').onclick();
  assert.equal(page.get('login-dialog').open, true);
  assert.ok(!page.get('open-login').href);
});

test('circuit banner and busy banner surface top-level retry and cancel controls accurately', async () => {
  const cleanPage = await panel();
  assert.equal(cleanPage.get('circuit-banner').hidden, true);
  assert.equal(cleanPage.get('retry').hidden, true);
  assert.equal(cleanPage.get('busy-banner').hidden, true);
  assert.equal(cleanPage.get('cancel').hidden, true);

  const errorPage = await panel({
    lastError: { code: 'MODEL_DOWNGRADE_REJECTED', at: '2026-12-11T03:00:00Z', conversationId: '11111111-1111-4111-8111-111111111111' },
    circuitCount: 1,
  });
  assert.equal(errorPage.get('circuit-banner').hidden, true);
  assert.equal(errorPage.get('retry').hidden, true);
  assert.doesNotMatch(errorPage.get('activity').textContent, /模型降级/);

  const ownError = await panel({ recovery: 'retry', lastError: { code: 'MODEL_DOWNGRADE_REJECTED', conversationId: 'conversation-fixture' } });
  assert.equal(ownError.get('retry').hidden, false);

  const busyPage = await panel({ host: { status: 'busy', canSwitch: false } });
  assert.equal(busyPage.get('busy-banner').hidden, false);
  assert.equal(busyPage.get('cancel').hidden, false);
  assert.equal(busyPage.get('mode-toggle').disabled, true);
  assert.equal(busyPage.get('apply-selection').disabled, true);
});

test('an interrupted first initialization requires explicit reset before replay', async () => {
  const page = await panel({
    lastError: { code: 'NATIVE_TURN_ABORTED', conversationId: 'conversation-fixture' },
    mapping: { ...mapped(), status: 'blocked', geminiConversationId: null, blockedReason: 'request_failed' },
  });
  assert.equal(page.get('retry').hidden, true);
  assert.match(page.get('circuit-message').textContent, /首次初始化.*取消映射/);
  assert.equal(page.get('sync-context').disabled, true);
  await page.get('retry').onclick();
  assert.ok(!page.requests.some(request => ['/api/retry', '/api/mapping/sync'].includes(request.route)));
  await page.get('reset-mapping').onclick();
  await page.get('confirm-reset-mapping').onclick();
  assert.equal(page.requests.find(request => request.route === '/api/mapping/reset').body.geminiConversationId, null);
});

test('recent response distinguishes continuation and full replay without claiming token savings', async () => {
  const recent = { conversationId:'conversation-fixture', model: 'gemini-neon', at: '2026-12-11T03:00:00Z', toolNames: [],
    session: { mode: 'continued', reusable: true, fullBytes: 10000, wireBytes: 750 } };
  const continued = await panel({ lastReply: recent });
  assert.match(continued.get('activity').textContent, /会话续接/);
  assert.match(continued.get('activity').textContent, /提示文本减少 92\.5%/);
  assert.doesNotMatch(continued.get('activity').textContent, /节省额度|省.*token/i);
  const full = await panel({ lastReply: { ...recent, session: { ...recent.session, mode: 'full' } } });
  assert.match(full.get('activity').textContent, /完整上下文/);
});

test('request log is the third independent tab and configuration retains only account configuration and mapping', async () => {
  const html = await fs.readFile(new URL('../panel/index.html', import.meta.url), 'utf8');
  assert.deepEqual([...html.matchAll(/<button id="tab-([^"]+)"/g)].map(match => match[1]),
    ['session', 'accounts', 'logs']);
  assert.deepEqual([...html.matchAll(/<div id="panel-([^"]+)"/g)].map(match => match[1]),
    ['session', 'accounts', 'logs']);
  const session = html.slice(html.indexOf('<div id="panel-session"'), html.indexOf('<div id="panel-accounts"'));
  assert.equal([...session.matchAll(/<section\b/g)].length, 2);
  assert.match(session, /configuration-card/);
  assert.match(session, /mapping-card/);
  assert.doesNotMatch(session, /id="request-card"/);
  const logs = html.slice(html.indexOf('<div id="panel-logs"'), html.indexOf('<footer'));
  assert.match(logs, /role="tabpanel" aria-labelledby="tab-logs" hidden/);
  assert.match(logs, /id="request-card"/);
  assert.match(logs, /id="activity-title">请求日志<\/h2>/);
  assert.match(logs, /id="request-log"/);
});

test('three tabs default to configuration, switch cleanly, dirty badge tracks draft edits, and takeover indicator reflects live mode', async () => {
  const page = await panel();
  assert.equal(page.get('panel-accounts').hidden, true);
  assert.equal(page.get('panel-session').hidden, false);
  assert.equal(page.get('panel-logs').hidden, true);
  assert.equal(page.get('tab-session').attributes['aria-selected'], 'true');
  assert.equal(page.get('tab-logs').attributes['aria-selected'], 'false');
  assert.equal(page.get('tab-logs').attributes.tabindex, '-1');
  assert.equal(page.get('dirty-badge').hidden, true);
  assert.equal(page.get('takeover-indicator').hidden, false);
  assert.match(page.get('takeover-text').textContent, /接管已开启/);

  page.get('tab-session').onclick();
  assert.equal(page.get('panel-session').hidden, false);
  assert.equal(page.get('panel-accounts').hidden, true);
  assert.equal(page.get('tab-session').attributes['aria-selected'], 'true');

  page.get('tab-accounts').onclick();
  assert.equal(page.get('panel-session').hidden, true);
  assert.equal(page.get('panel-accounts').hidden, false);
  assert.equal(page.get('panel-logs').hidden, true);
  assert.equal(page.get('tab-accounts').attributes['aria-selected'], 'true');

  const callsBeforeLogs = page.requests.length;
  page.get('tab-logs').onclick();
  assert.equal(page.get('panel-session').hidden, true);
  assert.equal(page.get('panel-accounts').hidden, true);
  assert.equal(page.get('panel-logs').hidden, false);
  assert.equal(page.get('tab-logs').attributes['aria-selected'], 'true');
  assert.equal(page.get('tab-logs').attributes.tabindex, '0');
  assert.equal(page.get('tab-accounts').attributes['aria-selected'], 'false');
  assert.equal(page.get('tab-accounts').attributes.tabindex, '-1');
  assert.equal(page.requests.length, callsBeforeLogs);

  page.get('tab-session').onclick();
  page.get('model').value = 'gemini-hydrogen';
  page.get('model').onchange();
  assert.equal(page.get('dirty-badge').hidden, false);
  assert.equal(page.get('apply-selection').disabled, false);

  await page.get('selection-form').onsubmit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.get('dirty-badge').hidden, true);
  assert.equal(page.get('apply-selection').disabled, true);
  assert.ok(page.requests.some(r => r.route === '/api/select' && r.body.model === 'gemini-hydrogen'));
});

test('arrow keys navigate between configuration, accounts and request logs with focus following selection', async () => {
  const page = await panel();
  for (const [from, key, to] of [
    ['session', 'ArrowRight', 'accounts'],
    ['accounts', 'ArrowRight', 'logs'],
    ['logs', 'ArrowLeft', 'accounts'],
    ['accounts', 'ArrowLeft', 'session'],
  ]) {
    let prevented = false;
    page.get(`tab-${from}`).listeners.keydown({ key, preventDefault() { prevented = true; } });
    assert.equal(page.get(`tab-${to}`).attributes['aria-selected'], 'true');
    assert.equal(page.get(`panel-${to}`).hidden, false);
    assert.equal(page.get(`tab-${to}`).focused, true);
    assert.equal(prevented, true);
  }
});

test('enabling toggle without saved config enters pending state and saves+enables on single submit', async () => {
  const page = await panel({ enabled: false, binding: null });
  assert.equal(page.get('takeover-indicator').hidden, true);
  assert.equal(page.get('mode-toggle').disabled, false);

  // Toggling on before config is saved must NOT call /api/mode yet
  page.get('mode-toggle').onclick();
  assert.equal(page.requests.filter(r => r.route === '/api/mode').length, 0);
  assert.equal(page.get('takeover-indicator').hidden, true);
  assert.equal(page.get('apply-selection').textContent, '保存并启用接管');

  await page.get('selection-form').onsubmit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  const routes = page.requests.map(r => r.route);
  assert.ok(routes.includes('/api/select'));
  assert.ok(page.requests.some(r => r.route === '/api/mode' && r.body.enabled === true));
  assert.equal(page.get('takeover-indicator').hidden, false);
  assert.match(page.get('takeover-text').textContent, /接管已开启/);
});

test('inline account quota fetches ready accounts once initially and refreshes per-card manually without switching execution account', async () => {
  const page = await panel();
  const initialQuotaCalls = page.requests.filter(r => r.route === '/api/account/quota');
  assert.deepEqual(initialQuotaCalls.map(r => r.body.accountId), ['account-fixture-a']);
  assert.ok(![...page.timers.values()].some(timer => timer.delay === 60000));

  // Subsequent 3s state poll must not re-fetch quotas
  await [...page.timers.values()].find(timer => timer.delay === 3000).callback();
  assert.equal(page.requests.filter(r => r.route === '/api/account/quota').length, 1);

  // Account card shows green collected time instead of stale-expired label, plus inline progress bar
  const freshnessEls = findAll(page.get('accounts-list'), el => el.className.startsWith('freshness '));
  assert.equal(freshnessEls.length, 2);
  assert.equal(freshnessEls[0].className, 'freshness ok');
  assert.match(freshnessEls[0].textContent, /^采集：/);
  assert.ok(!freshnessEls.some(el => el.textContent.includes('上次数据已过期')));

  const fills = findAll(page.get('accounts-list'), el => el.className.includes('quota-fill'));
  assert.deepEqual(fills.map(fill => fill.style.width), ['74.5%', '10%']);
  assert.notEqual(fills[0].style.backgroundColor, fills[1].style.backgroundColor);
  const texts = findAll(page.get('accounts-list'), el => el.tag === 'strong').map(el => el.textContent);
  assert.deepEqual(texts, ['剩余 74.5%', '剩余 10%', '比例未知', '比例未知']);
  const labels = findAll(page.get('accounts-list'), el => el.className === 'quota-label').map(el => el.textContent);
  assert.deepEqual(labels, ['5H', '7D', '5H', '7D']);
  const tagText = findAll(page.get('accounts-list'), el => el.className.includes('badge-tier')).map(el => el.textContent);
  assert.deepEqual(tagText, ['Pro', 'Free']);
  const actionRows = findAll(page.get('accounts-list'), el => el.className === 'account-actions');
  assert.deepEqual(actionRows.map(row => row.children.map(el => el.textContent)), [
    ['修改备注', '刷新额度', '重新授权', '移除账号'],
    ['修改备注', '刷新额度', '重新授权', '移除账号'],
  ]);

  for (const row of actionRows) {
    assert.deepEqual(row.children.map(el => el.className), [
      'account-note-btn', 'quota-refresh-btn', 'account-reauth-btn', 'account-remove-btn',
    ]);
  }
  // Clicking the second account's manual refresh button refreshes only that account and leaves binding intact
  const refreshButtons = findAll(page.get('accounts-list'), el => el.className === 'quota-refresh-btn');
  assert.equal(refreshButtons.length, 2);
  await refreshButtons[1].onclick();
  const allQuotaCalls = page.requests.filter(r => r.route === '/api/account/quota');
  assert.equal(allQuotaCalls.length, 2);
  assert.equal(allQuotaCalls[1].body.accountId, 'account-fixture-b');
  assert.equal(page.get('execution-account').value, 'account-fixture-a');
  assert.equal(page.requests.filter(r => r.route === '/api/select').length, 0);
});

test('real panel/format.mjs and panel/app.js compile cleanly as classic /bundle.js script', async () => {
  const [format, app] = await Promise.all([
    fs.readFile(new URL('../panel/format.mjs', import.meta.url), 'utf8'),
    fs.readFile(new URL('../panel/app.js', import.meta.url), 'utf8'),
  ]);
  const source = '(async function(){\n' + format.replace(/^export /gm, '') + '\n' +
    app.replace(/^import .*?;\s*/, '') + '\n})();\n';
  assert.ok(!/\b(?:import|export)\s/.test(source), 'bundled classic script must not contain import/export');
  new Function(source);
});


test('manual feedback expires, pauses for interaction and coalesces repeated checks', async () => {
  const page = await panel();
  const toast = page.get('notice');
  await page.get('check-updates').onclick();
  await page.get('check-updates').onclick();
  assert.equal(toast.hidden, false);
  assert.deepEqual([...page.timeouts.values()].map(t => t.delay), [3000]);
  toast.listeners.pointerenter();
  toast.listeners.focusin();
  toast.listeners.pointerleave();
  assert.equal(page.timeouts.size, 0);
  toast.listeners.focusout();
  [...page.timeouts.values()][0].callback();
  assert.equal(toast.hidden, true);
});

test('poll failures stay on the channel card and clear on recovery', async () => {
  const page = await panel();
  const poll = [...page.timers.values()].find(timer => timer.delay === 3000).callback;
  page.failState();
  await poll(); await poll();
  assert.equal(page.get('connection-error').hidden, false);
  assert.equal(page.timeouts.size, 0);
  page.failState(false);
  await poll();
  assert.equal(page.get('connection-error').hidden, true);
});

test('receipt failure banner opens scoped initialization confirmation without replay', async () => {
  const page = await panel({ recovery: 'initialize', lastError: { code: 'INVALID_TOOL_JSON', conversationId: 'conversation-fixture' },
    mapping: { ...mapped(), status: 'blocked', blockedReason: 'request_failed', contextCheckKind: 'receipt', canCheckContext: true } });
  assert.equal(page.get('retry').hidden, true);
  assert.equal(page.get('recover-context').hidden, false);
  assert.match(page.get('circuit-message').textContent, /全量/);
  await page.get('recover-context').onclick();
  assert.equal(page.get('initialize-context-dialog').open, true);
  assert.ok(!page.requests.some(r => r.route === '/api/mapping/initialize'));
  await page.get('confirm-initialize-context').onclick();
  assert.equal(page.requests.filter(r => r.route === '/api/mapping/initialize' && r.body.confirmed).length, 1);
  assert.ok(!page.requests.some(r => r.route === '/api/retry'));
});

test('receipt recovery remains available without volatile errors after restart', async () => {
  const page = await panel({ recovery:'verify', lastError:null, mapping:{ ...mapped(), status:'blocked',
    blockedReason:'request_failed', canCheckContext:true, contextCheckKind:'receipt' } });
  assert.equal(page.get('circuit-banner').hidden,false);
  assert.equal(page.get('retry').textContent,'校验并允许重试');
  await page.get('retry').onclick();
  assert.equal(page.requests.filter(r=>r.route==='/api/mapping/check' && r.body.recover===true).length,1);
});

test('new chat identifies other sessions even in native mode and cannot cancel all', async () => {
  for (const enabled of [false, true]) {
    const p = await panel({ conversationId:null, enabled, host:{status:'busy',canSwitch:false,busySessions:['90f0524b']} });
    assert.equal(p.get('busy-banner').hidden,false);
    assert.match(p.get('busy-message').textContent,/90f0524b/);
    assert.equal(p.get('cancel').hidden,true);
    await p.get('cancel').onclick();
    assert.ok(!p.requests.some(r=>r.route==='/api/cancel'));
    p.state.host={status:'idle',canSwitch:true};
    await [...p.timers.values()].find(t=>t.delay===3000).callback();
    assert.equal(p.get('busy-banner').hidden,true);
    assert.equal(p.get('mode-toggle').disabled,false);
  }
});

test('other conversations have an independent non-actionable reminder that clears on polling',async()=>{
  for(const conversationId of [null,'conversation-fixture']){
    const p=await panel({conversationId,otherFailures:['0874017f'],circuitCount:1});
    assert.equal(p.get('circuit-banner').hidden,true);
    assert.equal(p.get('other-failures').hidden,false);
    assert.match(p.get('other-failures').textContent,/0874017f/);
    assert.equal(p.get('retry').hidden,true);
    assert.equal(p.get('recover-context').hidden,true);
    p.state.otherFailures=[];
    await [...p.timers.values()].find(t=>t.delay===3000).callback();
    assert.equal(p.get('other-failures').hidden,true);
    assert.equal(p.get('other-failures').textContent,'');
  }
});

test('unconfirmed takeover offers explicit route renewal only when idle',async()=>{
  const p=await panel({host:{status:'idle',canSwitch:true,route:'unconfirmed'}});
  assert.match(p.get('takeover-text').textContent,/待确认/);
  assert.equal(p.get('renew-route').hidden,false);
  await p.get('renew-route').onclick();
  assert.ok(p.requests.some(x=>x.route==='/api/mode' && x.body.renew && x.body.enabled));
  assert.ok(!p.requests.some(x=>x.route==='/api/retry'));
});

test('unavailable account and busy host disable manual route renewal',async()=>{
  for (const state of [{binding:null,defaultBinding:null},{host:{status:'busy',canSwitch:false,route:'stale'}}]){
    const p=await panel(state);
    assert.equal(p.get('renew-route').disabled,true);
    await p.get('renew-route').onclick();
    assert.ok(!p.requests.some(x=>x.body?.renew));
  }
});

test('route evidence never presents a stale green state after polling fails',async()=>{
  const p=await panel({host:{status:'idle',canSwitch:true,route:'observed'}});
  assert.match(p.get('takeover-text').textContent,/近期收到宿主请求/);
  p.failState();
  const poll=[...p.timers.values()].find(t=>t.delay===3000);
  await poll.callback();
  assert.match(p.get('takeover-text').textContent,/待确认/);
  assert.equal(p.get('renew-route').disabled,true);
  p.failState(false);p.state.host.route='paused';
  await poll.callback();
  assert.match(p.get('takeover-text').textContent,/续接暂停/);
});

test('version badge checks hourly while visible and preserves a known update on failure',async()=>{
  const html=await fs.readFile(new URL('../panel/index.html',import.meta.url),'utf8');
  assert.match(html,/<button id="check-updates"[^>]*title="点击检测最新版本"[^>]*>[^]*?version-dot[^]*?v\d/);
  assert.doesNotMatch(html,/>检查更新<\/button>/);
  const p=await panel();
  const checks=()=>p.requests.filter(r=>r.route==='/api/updates/check');
  const badge=p.get('check-updates'),link=p.get('download-update');
  assert.equal(checks().length,1);
  assert.equal(badge.dataset.available,'false');
  p.state.update={status:'available',latest:'2.0.1'};
  const tick=[...p.timers.values()].find(t=>t.delay===15000).callback;
  p.advance(3599999);await tick();assert.equal(checks().length,1);
  p.advance(1);await tick();assert.equal(checks().length,2);
  assert.equal(badge.dataset.available,'true');
  assert.equal(link.hidden,false);
  assert.match(link.href,/2\.0\.1\.zip$/);
  p.state.update={status:'unavailable'};
  await badge.onclick();assert.equal(checks().at(-1).body.force,true);
  assert.equal(badge.dataset.available,'true');
  p.document.hidden=true;p.advance(3600001);await tick();
  assert.equal(checks().length,3);
  p.state.update={status:'current',latest:'2.0.0'};
  p.document.hidden=false;await p.document.visibilitychange();
  assert.equal(checks().length,4);
  assert.equal(badge.dataset.available,'false');
  assert.equal(link.hidden,true);
});

test('account card sort pins only the saved selection; refresh, switching and unbinding keep list order scoped',async()=>{
  const row=(label,remaining,day)=>({label,percentMeaning:'used',providerPercent:100-remaining,
    timestampMeaning:'window_refresh',providerTimestamp:'2030-01-0'+day+'T00:00:00Z'});
  const account=(id,tier,h,w,day)=>({id,note:id,status:'ready',subscription:{tier},quota:{
    updatedAt:'2026-01-0'+day+'T00:00:00Z',
    usageRows:[row('Weekly limit',w,5-day),row('Current usage',h,day)]}});
  const accounts=[{id:'D',note:'D',status:'needs_reauth'},account('A','free',90,15,2),
    account('B','ultra_neon',50,85,1),account('C','pro',5,10,3)];
  const p=await panel({accounts,binding:{accountId:'C',model:'gemini-neon',thinking:1}});
  const names=()=>findAll(p.get('accounts-list'),el=>el.className==='account-name').map(el=>el.textContent).join('');
  const sort=p.get('account-sort');
  const choose=key=>{sort.value=key;sort.onchange();return names();};
  const poll=[...p.timers.values()].find(t=>t.delay===3000).callback;
  assert.equal(names(),'CDAB');
  const direction=p.get('account-order');
  assert.equal(direction.disabled,true);
  direction.onclick();assert.equal(names(),'CDAB');
  for(const [key,ascending,descending] of [
    ['5h','CBAD','CABD'],['7d','CABD','CBAD'],['reset5h','CBAD','CABD'],
    ['reset7d','CABD','CBAD'],['collected','CBAD','CABD'],
  ]){
    assert.equal(choose(key),ascending);
    assert.equal(direction.disabled,false);
    assert.equal(direction.dataset.order,'asc');
    direction.onclick();assert.equal(names(),descending);
    assert.equal(direction.dataset.order,'desc');
    direction.onclick();assert.equal(names(),ascending);
  }
  direction.onclick();
  p.state.binding.accountId='A';await poll();
  assert.equal(names(),'ACBD');
  p.state.binding=null;await poll();
  assert.equal(names(),'CABD');
  assert.equal(choose('5h'),'ABCD');
  p.state.accounts[2].quota.usageRows[1].providerPercent=0;
  await poll();assert.equal(names(),'BACD');
  assert.equal(choose('default'),'DABC');
  assert.equal(direction.disabled,true);
  direction.onclick();assert.equal(names(),'DABC');
  assert.equal(direction.dataset.order,'asc');
  assert.equal(p.state.accounts.map(a=>a.id).join(''),'DABC');
  assert.ok(!p.requests.some(r=>r.route==='/api/select'||r.route==='/api/mode'));
});

test('remove dialog defaults to cancel and submits only the confirmed account once', async () => {
  const p = await panel();
  const dialog = p.get('remove-dialog');
  const confirm = p.get('confirm-remove');
  const remove = () => findAll(p.get('accounts-list'), el => el.className === 'account-remove-btn');
  const requests = () => p.requests.filter(item => item.route === '/api/account/remove');
  remove()[0].onclick();
  assert.equal(dialog.open, true);
  assert.equal(p.get('cancel-remove').focused, true);
  assert.match(p.get('remove-account-label').textContent, /fixture-a@example.invalid/);
  assert.equal(p.get('remove-current').hidden, false);
  assert.equal(requests().length, 0);
  p.get('cancel-remove').onclick();
  assert.equal(dialog.open, false);
  await confirm.onclick();
  assert.equal(requests().length, 0);
  remove()[1].onclick();
  assert.equal(p.get('remove-current').hidden, true);
  assert.match(p.get('remove-account-label').textContent, /fixture-b@example.invalid/);
  await Promise.all([confirm.onclick(), confirm.onclick()]);
  assert.deepEqual(requests().map(r => r.body.accountId), ['account-fixture-b']);
  assert.equal(dialog.open, false);
});

test('remove defaults to keeping mappings, warns on opt-out and resets each time',async()=>{
  const p=await panel();
  const open=()=>findAll(p.get('accounts-list'),el=>el.className==='account-remove-btn')[1].onclick();
  const keep=p.get('keep-mappings');
  open();
  assert.equal(keep.checked,true);
  assert.match(p.get('remove-cost').textContent,/增量追平/);
  keep.checked=false;keep.onchange();
  assert.match(p.get('remove-cost').textContent,/全量同步/);
  p.get('cancel-remove').onclick();
  open();
  assert.equal(keep.checked,true);
  await p.get('confirm-remove').onclick();
  open();
  keep.checked=false;keep.onchange();
  await p.get('confirm-remove').onclick();
  assert.deepEqual(p.requests.filter(r=>r.route==='/api/account/remove').map(r=>r.body.keepMappings),[true,false]);
});

test('re-added card refreshes independently of a previous authorization in flight',async()=>{
  const p=await panel();
  const find=cls=>findAll(p.get('accounts-list'),el=>el.className===cls)[0];
  p.delayQuota();
  const old=find('quota-refresh-btn').onclick();
  find('account-remove-btn').onclick();
  await p.get('confirm-remove').onclick();
  p.get('add-account').onclick();
  const pending=p.get('login-form').onsubmit({preventDefault(){}});
  p.resolveLogin(); await pending;
  p.delayLoginStatus();
  const complete=[...p.timers.values()].find(timer=>timer.delay===1800).callback();
  p.completeLoginStatus();await complete;
  p.failOldQuota();await old;
  assert.equal(p.requests.filter(r=>r.route==='/api/account/quota').length,3);
  assert.equal(p.get('notice').dataset.tone,'info');
});

test('model metadata error explains empty generation log and clears on host recovery',async()=>{
  const p=await panel({host:{status:'idle',canSwitch:true,route:'model_error',
    modelIssue:{operation:'loadCodeAssist',reason:'HTTP 502',attempts:2,at:Date.now()}}});
  assert.match(p.get('takeover-text').textContent,/模型加载失败/);
  assert.match(p.get('mode-help').textContent,/HTTP 502/);
  assert.match(p.get('model-issue').textContent,/loadCodeAssist/);
  assert.equal(p.get('model-issue').hidden,false);
  assert.equal(p.get('request-empty').hidden,false);
  assert.equal(p.get('renew-route').disabled,false);
  p.state.host.modelIssue=null;p.state.host.route='observed';
  await [...p.timers.values()].find(t=>t.delay===3000).callback();
  assert.equal(p.get('model-issue').hidden,true);
  assert.match(p.get('takeover-text').textContent,/近期收到/);
  assert.ok(!p.requests.some(r=>['/api/retry','/api/mapping/initialize'].includes(r.route)));
});

test('pending list is not presented as ready and a paused route remains visible during a model error',async()=>{
  const p=await panel({host:{status:'idle',canSwitch:true,route:'observed',catalogReady:false}});
  assert.match(p.get('takeover-text').textContent,/等待模型列表/);
  p.state.host.modelIssue={operation:'fetchAvailableModels',reason:'timeout',attempts:2,at:Date.now()};
  p.state.host.route='failed';
  await [...p.timers.values()].find(t=>t.delay===3000).callback();
  assert.match(p.get('mode-help').textContent,/暂停/);
  assert.match(p.get('mode-help').textContent,/超时/);
  assert.match(p.get('model-issue').textContent,/fetchAvailableModels/);
});

test('network dialog labels each endpoint and avoids claiming TUN or disclosing proxy details',async()=>{
  const page=await panel({network:{mode:'mixed',rows:[
    {url:'https://daily-cloudcode-pa.googleapis.com/',status:'good',mode:'system',ms:83},
    {url:'https://robinfrontend-pa.googleapis.com/',status:'slow',mode:'direct',ms:325},
  ]}});
  assert.equal(page.get('network-mode').textContent,'按地址分流');
  const [models,chat]=page.get('network-rows').children;
  assert.match(models.children[0].children[0].textContent,/宿主模型/);
  assert.match(chat.children[0].children[0].textContent,/Gemini/);
  assert.match(models.children[0].children[2].textContent,/系统代理/);
  assert.match(chat.children[0].children[2].textContent,/系统路由/);
});

test('global connection mode follows draft, cancel and save; request inspector shows actual reuse',async()=>{
  const page=await panel({requestLog:[{id:'log-transport',sequence:1,status:'succeeded',connection:'reused',mode:'continued'}]});
  const mode=page.get('connection-mode');
  assert.equal(mode.value,'standard');
  const edit=()=>{page.get('edit-selection').onclick();mode.value='reuse';mode.onchange();};
  edit();
  assert.equal(page.get('apply-selection').disabled,false);
  assert.match(page.get('connection-hint').textContent,/90 秒/);
  page.get('cancel-selection').onclick();
  assert.equal(mode.value,'standard');
  edit();
  await page.get('selection-form').onsubmit({preventDefault(){}});
  assert.equal(page.requests.filter(r=>r.route==='/api/select').at(-1).body.connectionMode,'reuse');
  assert.match(page.get('binding-connection').textContent,/HTTP\/2 连接池/);
  assert.match(findAll(page.get('request-log'),()=>true).map(n=>n.textContent).join(' '),/已复用/);
  assert.equal(page.requests.some(r=>r.route.includes('/mapping/')),false);
});

test('saving another setting never opts back into a global pool disabled in a different panel',async()=>{
  const p=await panel({connectionMode:'reuse'});
  p.get('edit-selection').onclick();
  p.get('thinking').value='2';p.get('thinking').onchange();
  p.state.connectionMode='standard';
  await [...p.timers.values()].find(t=>t.delay===3000).callback();
  assert.equal(p.get('connection-mode').value,'standard');
  await p.get('selection-form').onsubmit({preventDefault(){}});
  assert.equal(Object.hasOwn(p.requests.find(r=>r.route==='/api/select').body,'connectionMode'),false);
});

test('configuration summary shows the saved email, live tier, model and transport independently',async()=>{
  const p=await panel({connectionMode:'reuse'});
  const poll=()=>[...p.timers.values()].find(t=>t.delay===3000).callback();
  assert.equal(p.get('current-binding').hidden,false);
  assert.equal(p.get('binding-email').textContent,'fixture-a@example.invalid');
  assert.equal(p.get('binding-tier').textContent,'Pro');
  assert.match(p.get('binding-tier').className,/badge-tier-pro/);
  assert.equal(p.get('binding-model').textContent,'Gemini Neon · 标准');
  assert.equal(p.get('binding-connection').textContent,'HTTP/2 连接池');
  p.state.accounts[0].subscription.tier='ultra_neon';
  await poll();
  assert.equal(p.get('binding-tier').textContent,'Ultra');
  assert.match(p.get('binding-tier').className,/badge-tier-ultra/);
  p.state.binding={accountId:'account-fixture-b',model:'gemini-hydrogen',thinking:2};
  p.state.connectionMode='standard';
  await poll();
  assert.equal(p.get('binding-email').textContent,'fixture-b@example.invalid');
  assert.equal(p.get('binding-tier').textContent,'Free');
  assert.equal(p.get('binding-model').textContent,'Gemini Hydrogen · 深入');
  assert.equal(p.get('binding-connection').textContent,'标准连接');
  delete p.state.accounts[1].subscription;
  await poll();
  assert.equal(p.get('binding-tier').textContent,'套餐未知');
  p.state.binding=null;
  await poll();
  assert.equal(p.get('current-binding').hidden,true);
  assert.equal(p.get('binding-empty').hidden,false);
});

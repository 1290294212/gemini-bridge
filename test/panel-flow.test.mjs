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
  addEventListener() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
  focus() {}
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
      usageRows: [{ label: 'Current usage', providerPercent: 25.5, percentMeaning: 'used', timestampMeaning: 'window_refresh', providerTimestamp: '2026-12-12T00:00:00Z' }],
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
  const document = { hidden: false, getElementById: get, createElement: tag => new Element(tag), addEventListener() {} };
  const window = {
    sidecar: {
      conversationId: state.conversationId,
      async fetch(route, options) {
        const body = JSON.parse(options.body);
        requests.push({ route, body });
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
          state.binding = { accountId: body.accountId, model: body.model, thinking: body.thinking, revision: 2 };
          state.defaultBinding = state.binding;
        }
        if (route === '/api/mode') {
          state.enabled = !!body.enabled;
        }
        if (route === '/api/mapping/reset') {
          state.mapping = { ...state.mapping, status: 'unmapped', geminiConversationId: null, turns: 0, expiresAt: null };
        }
        if (route === '/api/mapping/sync') state.mapping = { ...state.mapping, syncPending: true };
        return { ok: true, json: async () => route === '/api/state' ? structuredClone(state) : {} };
      },
    },
  };
  let sequence = 0;
  const setInterval = (callback, delay) => { timers.set(++sequence, { callback, delay }); return sequence; };
  const clearInterval = id => timers.delete(id);
  const setTimeout = () => ++sequence;
  const clearTimeout = () => {};
  const source = (await fs.readFile(new URL('../panel/app.js', import.meta.url), 'utf8')).replace(/^import .*?;\s*/, '');
  const AsyncFunction = Object.getPrototypeOf(async function() {}).constructor;
  await new AsyncFunction(
    'window', 'document', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout',
    'quotaView', 'countdown', 'humanError', 'tierLabel', 'loginExpiryText',
    source,
  )(
    window, document, setInterval, clearInterval, setTimeout, clearTimeout,
    quotaView, countdown, humanError, tierLabel, loginExpiryText,
  );
  await new Promise(resolve => setImmediate(resolve));
  return {
    get, state, timers, requests,
    failState() { stateFails = true; },
    delayNextState() { delayedState = true; },
    resolveState() { stateResolve(); },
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
  assert.match(page.get('current-binding').textContent, /Gemini Hydrogen/);
});
test('sync version and confirmed times stay visible while manual context synchronization is queued', async () => {
  const progress = { ...mapped(), syncVersion: 3, initializedAt: '2026-12-11T02:00:00Z',
    lastSyncedAt: '2026-12-11T03:00:00Z', lastIncrementalAt: '2026-12-11T03:00:00Z',
    syncedMessageCount: 18, syncPending: false };
  const page = await panel({ mapping: progress });
  assert.equal(page.get('mapping-version').textContent, 'v3');
  assert.match(page.get('mapping-progress').textContent, /18/);
  assert.ok(page.get('mapping-last-sync').textContent !== '—');
  assert.equal(page.get('sync-context').disabled, false);
  await page.get('sync-context').onclick();
  assert.equal(page.get('mapping-version').textContent, 'v3');
  assert.equal(page.get('sync-context').disabled, true);
  assert.match(page.get('mapping-help').textContent, /下次发送.*完整同步/);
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
test('a complete resync reply without a reusable cursor never claims synchronization committed', async () => {
  const page = await panel({ lastReply: { model: 'gemini-neon', at: '2026-12-11T03:00:00Z',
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
  assert.equal(errorPage.get('circuit-banner').hidden, false);
  assert.equal(errorPage.get('retry').hidden, false);
  assert.match(errorPage.get('circuit-message').textContent, /模型/);
  assert.match(errorPage.get('circuit-message').textContent, /11111111/);

  const busyPage = await panel({ host: { status: 'busy', canSwitch: false } });
  assert.equal(busyPage.get('busy-banner').hidden, false);
  assert.equal(busyPage.get('cancel').hidden, false);
  assert.equal(busyPage.get('mode-toggle').disabled, true);
  assert.equal(busyPage.get('apply-selection').disabled, true);
});

test('recent response distinguishes continuation and full replay without claiming token savings', async () => {
  const recent = { model: 'gemini-neon', at: '2026-12-11T03:00:00Z', toolNames: [],
    session: { mode: 'continued', reusable: true, fullBytes: 10000, wireBytes: 750 } };
  const continued = await panel({ lastReply: recent });
  assert.match(continued.get('activity').textContent, /会话续接/);
  assert.match(continued.get('activity').textContent, /提示文本减少 93%/);
  assert.doesNotMatch(continued.get('activity').textContent, /节省额度|省.*token/i);
  const full = await panel({ lastReply: { ...recent, session: { ...recent.session, mode: 'full' } } });
  assert.match(full.get('activity').textContent, /完整上下文/);
});

test('tabs default to configuration, switch cleanly, dirty badge tracks draft edits, and takeover indicator reflects live mode', async () => {
  const page = await panel();
  assert.equal(page.get('panel-accounts').hidden, true);
  assert.equal(page.get('panel-session').hidden, false);
  assert.equal(page.get('tab-session').attributes['aria-selected'], 'true');
  assert.equal(page.get('dirty-badge').hidden, true);
  assert.equal(page.get('takeover-indicator').hidden, false);
  assert.match(page.get('takeover-text').textContent, /Gemini 接管会话中/);

  page.get('tab-session').onclick();
  assert.equal(page.get('panel-session').hidden, false);
  assert.equal(page.get('panel-accounts').hidden, true);
  assert.equal(page.get('tab-session').attributes['aria-selected'], 'true');

  page.get('tab-accounts').onclick();
  assert.equal(page.get('panel-session').hidden, true);
  assert.equal(page.get('panel-accounts').hidden, false);
  assert.equal(page.get('tab-accounts').attributes['aria-selected'], 'true');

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
  assert.match(page.get('takeover-text').textContent, /Gemini 接管会话中/);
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
  assert.equal(fills.length, 1);
  assert.equal(fills[0].style.width, '25.5%');
  const texts = findAll(page.get('accounts-list'), el => el.tag === 'strong').map(el => el.textContent);
  assert.ok(texts.includes('已用 25.5%'));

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

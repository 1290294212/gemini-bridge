import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { lengthDelimited, varint, varintField } from '../vendor/gemini-app2api/native-wire/protobuf.mjs';

const { createAccounts } = await import('../src/accounts.mjs').catch(() => ({}));
const SCOPES = [
  'openid', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/assistant', 'https://www.googleapis.com/auth/client_channel', 'https://www.googleapis.com/auth/gemini',
];
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  promise.catch(() => {});
  return { promise, resolve, reject };
};
const MOCK_ACCESS = 'ACCESS_A', MOCK_REFRESH = 'REFRESH_A', MOCK_NEW = 'ACCESS_NEW';
const tokens = (accessToken = MOCK_ACCESS, expiresInSeconds = 3600) => ({
  accessToken, refreshToken: `REFRESH_${accessToken}`, expiresInSeconds,
});
const identity = (subject = 'google-subject-A', extra = {}) => ({
  sub: subject, email: 'person@example.test', email_verified: true, name: 'Fixture Person', ...extra,
});
const floatField = (n, v) => {
  const bytes = Buffer.alloc(4); bytes.writeFloatLE(v);
  return Buffer.concat([varint(n * 8 + 5), bytes]);
};
function usagePayload({ fraction = 0.25, refreshAt = null, label = 'Pro usage' } = {}) {
  const row = Buffer.concat([
    ...(refreshAt ? [lengthDelimited(1, varintField(1, Math.floor(refreshAt / 1000)))] : []),
    ...(fraction === null ? [] : [floatField(2, fraction)]),
    lengthDelimited(3, Buffer.from(label)),
  ]);
  return lengthDelimited(3, Buffer.concat([varintField(1, 1), lengthDelimited(2, row)]));
}
async function fixture(t, options = {}) {
  assert.equal(typeof createAccounts, 'function', 'accounts factory must exist');
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'bridge-accounts-'));
  const h = {
    dataDir: path.join(root, 'private'), now: 1_800_000_000_000, users: new Map(),
    oauth: [], refreshCalls: 0, fetchCalls: [], usageCalls: 0, subscriptionCalls: 0,
    usage: { payload: usagePayload() }, subscription: { payload: varintField(21, 2) },
  };
  h.users.set('ACCESS_A', identity());
  h.users.set('ACCESS_NEW', identity());
  h.deps = {
    dataDir: h.dataDir, now: () => h.now,
    fetchImpl: async (url, request) => {
      h.fetchCalls.push({ url: String(url), request });
      assert.equal(String(url), 'https://openidconnect.googleapis.com/v1/userinfo', 'no unapproved network route');
      const token = request.headers.Authorization.slice('Bearer '.length);
      const data = h.users.get(token);
      if (data instanceof Error) throw data;
      return { ok: !!data, status: data ? 200 : 401, json: async () => data ?? { raw: 'CREDENTIAL_SECRET' } };
    },
    startLoopbackLogin: async (config, deps) => {
      const done = deferred(), state = `fixture_state_${h.oauth.length}_${'a'.repeat(32)}`;
      const redirectUri = 'http://localhost:45678';
      const authorizationUrl = new URL('https://accounts.google.com/o/oauth2/auth');
      authorizationUrl.search = new URLSearchParams({
        state, redirect_uri: redirectUri, scope: config.scopes.join(' '),
        code_challenge: 'fixture-pkce-challenge', code_challenge_method: 'S256',
      }).toString();
      const entry = { config, deps, done, state, closed: false, manualCalls: 0 };
      h.oauth.push(entry);
      return {
        authorizationUrl: authorizationUrl.href, redirectUri, done: done.promise,
        close: code => { entry.closed = true; done.reject(Object.assign(new Error('raw secret'), { code })); },
        completeCallbackUrl: async () => {
          entry.manualCalls++;
          const result = h.loginTokens ?? tokens();
          done.resolve(result);
          return result;
        },
      };
    },
    refreshNativeCredential: async (config, refreshToken, deps) => {
      h.refreshCalls++;
      h.refreshArgs = { config, refreshToken, deps };
      return h.refreshBehavior ? h.refreshBehavior() : tokens('ACCESS_NEW');
    },
    fetchGoogleUsageInfo: async () => {
      h.usageCalls++;
      return h.usageBehavior ? h.usageBehavior() : h.usage;
    },
    fetchGoogleSubscription: async () => {
      h.subscriptionCalls++;
      return h.subscriptionBehavior ? h.subscriptionBehavior() : h.subscription;
    },
    ...options,
  };
  h.accounts = await createAccounts(h.deps);
  t.after(async () => { await h.accounts.close(); await fs.rm(root, { recursive: true, force: true }); });
  return h;
}
const callback = (h, changes = {}) => {
  const session = h.oauth.at(-1);
  return `http://localhost:45678/?${new URLSearchParams({ state: session.state, code: 'fixture-auth-code', ...changes })}`;
};
async function finishLogin(h, options = {}) {
  const start = await h.accounts.startLogin(options);
  return h.accounts.completeLogin(start.loginId, callback(h));
}
async function waitForStatus(h, id, expected) {
  let latest;
  for (let attempt = 0; attempt < 1000; attempt++) {
    const result = await h.accounts.loginStatus(id);
    latest = result;
    if (result.status === expected) return result;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.fail(`Login did not reach ${expected}: ${JSON.stringify(latest)}`);
}
function assertNoSecrets(value) {
  const text = JSON.stringify(value);
  for (const secret of ['ACCESS_A', 'ACCESS_NEW', 'REFRESH_ACCESS_', 'REFRESH_A"', 'GOCSPX-', 'fixture-auth-code', 'CREDENTIAL_SECRET']) {
    assert.equal(text.includes(secret), false, `public data leaked ${secret}`);
  }
}

test('import verifies stable subject and verified email before saving any credentials', async t => {
  const h = await fixture(t);
  h.users.set('NO_VERIFY', identity('subject', { email_verified: false }));
  h.users.set('NO_SUB', identity('', {}));
  h.users.set('CONFLICT', identity('subject', { id: 'another-subject' }));
  for (const accessToken of ['NO_VERIFY', 'NO_SUB', 'CONFLICT']) {
    await assert.rejects(h.accounts.importCredential(tokens(accessToken)), { code: 'IDENTITY_NOT_VERIFIED' });
  }
  await assert.rejects(h.accounts.importCredential(tokens(), { expectedSubject: 'other' }), { code: 'ACCOUNT_IDENTITY_MISMATCH' });
  assert.deepEqual(await h.accounts.list(), []);
  assert.equal(h.fetchCalls.every(({ request }) => request.redirect === 'error'), true);
});

test('OIDC userinfo with only id and verified email cannot replace the required sub claim', async t => {
  const h = await fixture(t);
  h.users.set('ID_ONLY', {
    id: 'google-subject-A', email: 'person@example.test', email_verified: true, name: 'Fixture Person',
  });
  await assert.rejects(h.accounts.importCredential(tokens('ID_ONLY')), { code: 'IDENTITY_NOT_VERIFIED' });
  assert.deepEqual(await h.accounts.list(), []);
  assert.deepEqual(await fs.readdir(path.join(h.dataDir, 'accounts')), []);
});

test('imports normalize OAuth snake case and never use email as the deduplication identity', async t => {
  const h = await fixture(t);
  const a = await h.accounts.importCredential({ access_token: MOCK_ACCESS, refresh_token: MOCK_REFRESH, expires_in: 3600 }, { note: 'Personal' });
  h.users.set('SAME_EMAIL_OTHER_SUB', identity('google-subject-B'));
  const b = await h.accounts.importCredential(tokens('SAME_EMAIL_OTHER_SUB'));
  assert.notEqual(a.id, b.id);
  await assert.rejects(h.accounts.importCredential(tokens('ACCESS_NEW')), { code: 'ACCOUNT_ALREADY_EXISTS' });
  assert.equal((await h.accounts.list()).length, 2);
  assert.equal(a.note, 'Personal');
  assertNoSecrets(await h.accounts.list());
});

test('OAuth uses exact approved scopes and identity verification with full callback validation and one-time consumption', async t => {
  const h = await fixture(t);
  const start = await h.accounts.startLogin({ note: 'OAuth', loginHint: 'person@example.test' });
  assert.equal(new URL(start.authorizationUrl).searchParams.get('login_hint'), 'person@example.test');
  assert.deepEqual(h.oauth[0].config.scopes, SCOPES);
  assert.deepEqual(h.oauth[0].config.refreshScopes, SCOPES);
  assert.equal(h.oauth[0].config.forceConsent, true);
  assert.equal(h.oauth[0].config.loginTimeoutMs, 600_000);
  assert.equal(h.oauth[0].config.listenHost, '127.0.0.1');
  assert.equal(h.oauth[0].config.nativeLoopback, true);
  await assert.rejects(h.accounts.completeLogin(start.loginId, callback(h, { state: 'wrong' })), { code: 'INVALID_LOGIN_STATE' });
  await assert.rejects(h.accounts.completeLogin(start.loginId, callback(h).replace('localhost', 'example.test')), { code: 'INVALID_CALLBACK_URL' });
  await assert.rejects(h.accounts.completeLogin(start.loginId, 'code=fixture-auth-code'), { code: 'INVALID_CALLBACK_URL' });
  const completed = await h.accounts.completeLogin(start.loginId, callback(h));
  assert.equal(completed.status, 'completed');
  assert.equal(completed.account.subject, 'google-subject-A');
  await assert.rejects(h.accounts.completeLogin(start.loginId, callback(h)), { code: 'LOGIN_ALREADY_USED' });
  assert.equal(h.oauth[0].manualCalls, 1);
  assertNoSecrets(completed);
  assertNoSecrets(await h.accounts.loginStatus(start.loginId));
  assert.equal(JSON.stringify(await h.accounts.loginStatus(start.loginId)).includes('authorizationUrl'), false);
});

test('automatic loopback completion is persisted and duplicate OAuth only replaces an explicitly selected account', async t => {
  const h = await fixture(t);
  const existing = await h.accounts.importCredential(tokens(), { note: 'Keep note' });
  h.loginTokens = tokens('ACCESS_NEW');
  const duplicate = await finishLogin(h);
  assert.equal(duplicate.status, 'error');
  assert.equal(duplicate.errorCode, 'ACCOUNT_ALREADY_EXISTS');
  assert.equal(await h.accounts.getAccessToken(existing.id), 'ACCESS_A');
  const start = await h.accounts.startLogin({ replaceAccountId: existing.id });
  h.oauth.at(-1).done.resolve(tokens('ACCESS_NEW'));
  const completed = await waitForStatus(h, start.loginId, 'completed');
  assert.equal(completed.account.id, existing.id);
  assert.equal(completed.account.note, 'Keep note');
  assert.equal(await h.accounts.getAccessToken(existing.id), 'ACCESS_NEW');
  h.users.set('OTHER_PERSON', identity('other-google-subject'));
  h.loginTokens = tokens('OTHER_PERSON');
  const mismatch = await finishLogin(h, { replaceAccountId: existing.id });
  assert.equal(mismatch.errorCode, 'ACCOUNT_IDENTITY_MISMATCH');
  assert.equal(await h.accounts.getAccessToken(existing.id), 'ACCESS_NEW');
});

test('cancel and ten-minute expiry close the listener and prevent late completion', async t => {
  const h = await fixture(t);
  const start = await h.accounts.startLogin();
  const cancelled = await h.accounts.cancelLogin(start.loginId);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(h.oauth[0].closed, true);
  await assert.rejects(h.accounts.completeLogin(start.loginId, callback(h)), { code: 'LOGIN_ALREADY_USED' });
  const second = await h.accounts.startLogin();
  h.now += 600_000;
  assert.equal((await h.accounts.loginStatus(second.loginId)).status, 'expired');
  assert.equal(h.oauth[1].closed, true);
  h.oauth[1].done.resolve(tokens());
  assert.deepEqual(await h.accounts.list(), []);
});

test('simultaneous OAuth starts reserve the five-listener limit before awaiting startup', async t => {
  const h = await fixture(t), release = deferred();
  const nativeStart = h.deps.startLoopbackLogin;
  let starting = 0;
  h.deps.startLoopbackLogin = async (...args) => {
    starting++;
    await release.promise;
    return nativeStart(...args);
  };
  await h.accounts.close();
  h.accounts = await createAccounts(h.deps);
  const pending = Array.from({ length: 8 }, () => h.accounts.startLogin());
  const settled = Promise.allSettled(pending);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starting, 5);
  release.resolve();
  const results = await settled;
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 5);
  assert.equal(results.filter(result => result.status === 'rejected'
    && result.reason.code === 'TOO_MANY_LOGINS').length, 3);
  await h.accounts.close();
  assert.equal(h.oauth.length, 5);
  assert.equal(h.oauth.every(login => login.closed), true);
});

test('failed and closed pending OAuth startups release reservations and clean up late listeners', async t => {
  const h = await fixture(t);
  const nativeStart = h.deps.startLoopbackLogin;
  let shouldFail = true;
  h.deps.startLoopbackLogin = async (...args) => {
    if (shouldFail) throw new Error('CREDENTIAL_SECRET');
    return nativeStart(...args);
  };
  await h.accounts.close();
  h.accounts = await createAccounts(h.deps);
  for (let i = 0; i < 6; i++) await assert.rejects(h.accounts.startLogin(), { code: 'LOGIN_START_FAILED' });
  shouldFail = false;
  const accepted = await h.accounts.startLogin();
  await h.accounts.cancelLogin(accepted.loginId);
  const release = deferred(), started = deferred();
  h.deps.startLoopbackLogin = async (...args) => {
    started.resolve(); await release.promise; return nativeStart(...args);
  };
  await h.accounts.close();
  h.accounts = await createAccounts(h.deps);
  const pending = h.accounts.startLogin();
  await started.promise;
  await h.accounts.close();
  release.resolve();
  await assert.rejects(pending, { code: 'SERVICE_CLOSED' });
  assert.equal(h.oauth.at(-1).closed, true);
});

test('cancel during an atomic OAuth credential commit leaves no newly created account on disk', async t => {
  const h = await fixture(t), committing = deferred(), release = deferred();
  const originalRename = fs.rename;
  t.mock.method(fs, 'rename', async (source, target) => {
    if (target.startsWith(path.join(h.dataDir, 'accounts'))) {
      committing.resolve(); await release.promise;
    }
    return originalRename(source, target);
  });
  const start = await h.accounts.startLogin();
  const completing = h.accounts.completeLogin(start.loginId, callback(h));
  await committing.promise;
  await h.accounts.cancelLogin(start.loginId);
  release.resolve();
  assert.equal((await completing).status, 'cancelled');
  assert.deepEqual(await h.accounts.list(), []);
  await h.accounts.close();
  h.accounts = await createAccounts(h.deps);
  assert.deepEqual(await h.accounts.list(), []);
});

test('cancel during an OAuth replacement commit preserves the previously consented credentials', async t => {
  const h = await fixture(t);
  const existing = await h.accounts.importCredential(tokens());
  h.loginTokens = tokens('ACCESS_NEW');
  const committing = deferred(), release = deferred(), originalRename = fs.rename;
  let paused = false;
  t.mock.method(fs, 'rename', async (source, target) => {
    if (!paused && target.startsWith(path.join(h.dataDir, 'accounts'))) {
      paused = true; committing.resolve(); await release.promise;
    }
    return originalRename(source, target);
  });
  const start = await h.accounts.startLogin({ replaceAccountId: existing.id });
  const completing = h.accounts.completeLogin(start.loginId, callback(h));
  await committing.promise;
  await h.accounts.cancelLogin(start.loginId);
  release.resolve();
  assert.equal((await completing).status, 'cancelled');
  assert.equal(await h.accounts.getAccessToken(existing.id), 'ACCESS_A');
  await h.accounts.close();
  h.accounts = await createAccounts(h.deps);
  assert.equal(await h.accounts.getAccessToken(existing.id), 'ACCESS_A');
});

test('removal while explicit OAuth replacement is pending prevents the completed callback from recreating an account', async t => {
  const h = await fixture(t);
  const existing = await h.accounts.importCredential(tokens());
  const start = await h.accounts.startLogin({ replaceAccountId: existing.id });
  await h.accounts.remove(existing.id);
  h.oauth.at(-1).done.resolve(tokens('ACCESS_NEW'));
  const done = await waitForStatus(h, start.loginId, 'error');
  assert.equal(done.errorCode, 'ACCOUNT_NOT_FOUND');
  assert.deepEqual(await h.accounts.list(), []);
});

test('persisted credentials refresh with a 60-second expiry buffer and merge per-account concurrent calls', async t => {
  const h = await fixture(t);
  const account = await h.accounts.importCredential(tokens('ACCESS_A', 61), { note: 'Remember me' });
  h.now += 2000;
  await h.accounts.close();
  h.accounts = await createAccounts(h.deps);
  const gate = deferred();
  h.refreshBehavior = () => gate.promise;
  const pending = Array.from({ length: 8 }, () => h.accounts.getAccessToken(account.id));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.refreshCalls, 1);
  gate.resolve({ access_token: MOCK_NEW, expires_in: 3600 });
  assert.deepEqual(await Promise.all(pending), Array(8).fill('ACCESS_NEW'));
  assert.equal(h.refreshArgs.refreshToken, 'REFRESH_ACCESS_A');
  assert.deepEqual(h.refreshArgs.config.refreshScopes, SCOPES);
  assert.equal((await h.accounts.list())[0].note, 'Remember me');
  await h.accounts.close();
  h.accounts = await createAccounts(h.deps);
  assert.equal(await h.accounts.getAccessToken(account.id), 'ACCESS_NEW');
  assert.equal(h.refreshCalls, 1);
});

test('revoked refresh and changed refresh identity require reauthorization without leaking errors', async t => {
  const h = await fixture(t);
  const account = await h.accounts.importCredential(tokens('ACCESS_A', 1));
  h.refreshBehavior = () => { throw Object.assign(new Error('CREDENTIAL_SECRET ACCESS_A'), { code: 'invalid_grant' }); };
  await assert.rejects(h.accounts.getAccessToken(account.id), { code: 'ACCOUNT_REAUTH_REQUIRED' });
  assert.equal((await h.accounts.list())[0].status, 'needs_reauth');
  assertNoSecrets(await h.accounts.list());
  assert.equal(h.refreshCalls, 1);
  await assert.rejects(h.accounts.getAccessToken(account.id), { code: 'ACCOUNT_REAUTH_REQUIRED' });
  assert.equal(h.refreshCalls, 1);
  const other = await fixture(t);
  const b = await other.accounts.importCredential(tokens('ACCESS_A', 1));
  other.users.set('ACCESS_NEW', identity('unexpected-google-subject'));
  await assert.rejects(other.accounts.getAccessToken(b.id), { code: 'ACCOUNT_IDENTITY_MISMATCH' });
  assert.equal((await other.accounts.list())[0].status, 'needs_reauth');
});

test('transient refresh transport failures keep persisted credentials ready and permit a later retry', async t => {
  const h = await fixture(t);
  const account = await h.accounts.importCredential(tokens('ACCESS_A', 1));
  h.refreshBehavior = () => { throw Object.assign(new Error('CREDENTIAL_SECRET'), { code: 'ECONNRESET' }); };
  await assert.rejects(h.accounts.getAccessToken(account.id), { code: 'OAUTH_REFRESH_FAILED' });
  assert.equal((await h.accounts.list())[0].status, 'ready');
  const quotaFailure = await h.accounts.refreshQuota(account.id);
  assert.equal(quotaFailure.quota.errorCode, 'OAUTH_REFRESH_FAILED');
  assert.equal(quotaFailure.subscription.errorCode, 'OAUTH_REFRESH_FAILED');
  assert.equal((await h.accounts.list())[0].status, 'ready');
  await h.accounts.close();
  h.accounts = await createAccounts(h.deps);
  assert.equal((await h.accounts.list())[0].status, 'ready');
  h.refreshBehavior = null;
  assert.equal(await h.accounts.getAccessToken(account.id), 'ACCESS_NEW');
  assert.equal(h.refreshCalls, 3);
  assertNoSecrets(await h.accounts.list());
});

test('transient userinfo transport, server and body-read failures are retryable while auth rejection requires reauthorization', async t => {
  const h = await fixture(t);
  const account = await h.accounts.importCredential(tokens('ACCESS_A', 1));
  const nativeFetch = h.deps.fetchImpl;
  let failure = 'transport';
  h.deps.fetchImpl = async (...args) => {
    if (failure === 'transport') throw Object.assign(new Error('CREDENTIAL_SECRET'), { code: 'ECONNRESET' });
    if (failure === 'server') return { ok: false, status: 503 };
    if (failure === 'body') return {
      ok: true, status: 200,
      json: async () => { throw Object.assign(new Error('CREDENTIAL_SECRET'), { code: 'ECONNRESET' }); },
    };
    return nativeFetch(...args);
  };
  await h.accounts.close();
  h.accounts = await createAccounts(h.deps);
  await assert.rejects(h.accounts.getAccessToken(account.id), { code: 'IDENTITY_LOOKUP_FAILED' });
  assert.equal((await h.accounts.list())[0].status, 'ready');
  failure = 'server';
  await assert.rejects(h.accounts.getAccessToken(account.id), { code: 'IDENTITY_LOOKUP_FAILED' });
  assert.equal((await h.accounts.list())[0].status, 'ready');
  failure = 'body';
  await assert.rejects(h.accounts.getAccessToken(account.id), { code: 'IDENTITY_LOOKUP_FAILED' });
  assert.equal((await h.accounts.list())[0].status, 'ready');
  failure = null;
  assert.equal(await h.accounts.getAccessToken(account.id), 'ACCESS_NEW');
  const other = await fixture(t);
  const b = await other.accounts.importCredential(tokens('ACCESS_A', 1));
  other.users.delete('ACCESS_NEW');
  await assert.rejects(other.accounts.getAccessToken(b.id), { code: 'ACCOUNT_REAUTH_REQUIRED' });
  assert.equal((await other.accounts.list())[0].status, 'needs_reauth');
});

test('delete during refresh cannot resurrect credentials or an account after restart', async t => {
  const h = await fixture(t);
  const account = await h.accounts.importCredential(tokens('ACCESS_A', 1));
  const gate = deferred(); h.refreshBehavior = () => gate.promise;
  const pending = h.accounts.getAccessToken(account.id);
  await new Promise(resolve => setImmediate(resolve));
  await h.accounts.remove(account.id);
  gate.resolve(tokens('ACCESS_NEW'));
  await assert.rejects(pending, { code: 'ACCOUNT_NOT_FOUND' });
  assert.deepEqual(await h.accounts.list(), []);
  await h.accounts.close();
  h.accounts = await createAccounts(h.deps);
  assert.deepEqual(await h.accounts.list(), []);
});

test('rename changes only the local note and remove only deletes local files', async t => {
  const h = await fixture(t);
  const a = await h.accounts.importCredential(tokens());
  const renamed = await h.accounts.rename(a.id, 'New local note');
  assert.equal(renamed.note, 'New local note');
  assert.equal(renamed.email, a.email);
  assertNoSecrets(renamed);
  assert.equal(h.fetchCalls.length, 1);
  assert.equal((await h.accounts.remove(a.id)).removed, true);
  assert.equal(h.fetchCalls.length, 1);
  assert.deepEqual(await fs.readdir(path.join(h.dataDir, 'accounts')), []);
});

test('closing aborts active OAuth and does not allow late verification to persist credentials', async t => {
  const h = await fixture(t), identityGate = deferred(), started = deferred();
  const start = await h.accounts.startLogin();
  h.deps.fetchImpl = async () => {
    started.resolve(); return identityGate.promise;
  };
  await h.accounts.close();
  assert.equal(h.oauth[0].closed, true);
  h.accounts = await createAccounts(h.deps);
  const importing = h.accounts.importCredential(tokens());
  await started.promise;
  await h.accounts.close();
  identityGate.resolve({ ok: true, json: async () => identity() });
  await assert.rejects(importing, { code: 'SERVICE_CLOSED' });
  h.accounts = await createAccounts(h.deps);
  assert.deepEqual(await h.accounts.list(), []);
});

test('quota reads usage and subscription in parallel, retains USED direction, and throttles duplicate requests', async t => {
  const h = await fixture(t);
  const a = await h.accounts.importCredential(tokens());
  const usageGate = deferred(), subscriptionGate = deferred();
  h.usageBehavior = () => usageGate.promise;
  h.subscriptionBehavior = () => subscriptionGate.promise;
  const first = h.accounts.refreshQuota(a.id), second = h.accounts.refreshQuota(a.id);
  for (let i = 0; i < 100 && !h.subscriptionCalls; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.usageCalls, 1);
  assert.equal(h.subscriptionCalls, 1);
  usageGate.resolve(h.usage); subscriptionGate.resolve(h.subscription);
  const snapshot = await first;
  assert.deepEqual(await second, snapshot);
  assert.equal(snapshot.quota.usageRows[0].providerPercent, 25);
  assert.equal(snapshot.quota.usageRows[0].percentMeaning, 'used');
  assert.equal(snapshot.quota.usageRows[0].timestampMeaning, 'window_refresh');
  assert.equal(snapshot.quota.remainingPercent, null);
  assert.equal(snapshot.quota.freshness, 'fresh');
  assert.equal(snapshot.subscription.tier, 'pro');
  assert.equal(snapshot.subscription.membershipStatus, 'unknown');
  await h.accounts.refreshQuota(a.id);
  assert.equal(h.usageCalls, 1);
  assertNoSecrets(snapshot);
});

test('quota unknowns remain null and reaching a provider window timestamp never fabricates a full refill', async t => {
  const h = await fixture(t);
  const a = await h.accounts.importCredential(tokens());
  assert.equal(a.quota.freshness, 'unknown');
  assert.equal(a.quota.remainingPercent, null);
  h.usage = { payload: usagePayload({ fraction: null, refreshAt: h.now + 30_000 }) };
  h.subscription = { payload: Buffer.alloc(0) };
  const first = await h.accounts.refreshQuota(a.id);
  assert.equal(first.quota.usageRows[0].providerPercent, null);
  assert.equal(first.subscription.tier, 'unknown');
  h.now += 30_000;
  const later = (await h.accounts.list())[0];
  assert.equal(later.quota.freshness, 'stale');
  assert.equal(later.quota.staleReason, 'window_refresh_unconfirmed');
  assert.equal(later.quota.usageRows[0].providerPercent, null);
  assert.equal(later.quota.remainingPercent, null);
});

test('quota failures retain the last successful values, stale status and safe error across restarts', async t => {
  const h = await fixture(t);
  const a = await h.accounts.importCredential(tokens());
  const first = await h.accounts.refreshQuota(a.id);
  h.now += 60_000;
  h.usageBehavior = () => { throw new Error('ACCESS_A CREDENTIAL_SECRET'); };
  const failed = await h.accounts.refreshQuota(a.id);
  assert.deepEqual(failed.quota.usageRows, first.quota.usageRows);
  assert.equal(failed.quota.updatedAt, first.quota.updatedAt);
  assert.equal(failed.quota.stale, true);
  assert.equal(failed.quota.errorCode, 'QUOTA_REFRESH_FAILED');
  assert.notEqual(failed.quota.lastAttemptAt, first.quota.lastAttemptAt);
  assertNoSecrets(failed);
  await h.accounts.close();
  h.accounts = await createAccounts(h.deps);
  assert.equal((await h.accounts.list())[0].quota.stale, true);
  h.now += 180_000;
  assert.equal((await h.accounts.list())[0].subscription.freshness, 'stale');
});

test('quota snapshots stay account keyed and deletion during quota refresh cannot save old data', async t => {
  const h = await fixture(t);
  const a = await h.accounts.importCredential(tokens());
  h.users.set('ACCESS_B', identity('google-subject-B'));
  const b = await h.accounts.importCredential(tokens('ACCESS_B'));
  const gate = deferred(); h.usageBehavior = () => gate.promise;
  const pending = h.accounts.refreshQuota(a.id);
  for (let i = 0; i < 100 && !h.usageCalls; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal((await h.accounts.list()).find(account => account.id === b.id).quota.freshness, 'unknown');
  await h.accounts.remove(a.id);
  gate.resolve(h.usage);
  await assert.rejects(pending, { code: 'ACCOUNT_NOT_FOUND' });
  const remaining = await h.accounts.list();
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].id, b.id);
  assert.deepEqual(remaining[0].quota.usageRows, []);
});

test('quota expiry after 180 seconds and transient subscription failures preserve independent provenance', async t => {
  const h = await fixture(t);
  const a = await h.accounts.importCredential(tokens());
  const first = await h.accounts.refreshQuota(a.id);
  h.now += 180_000;
  assert.equal((await h.accounts.list())[0].quota.staleReason, 'ttl_expired');
  h.subscriptionBehavior = () => { throw new Error('CREDENTIAL_SECRET'); };
  const next = await h.accounts.refreshQuota(a.id);
  assert.equal(next.quota.freshness, 'fresh');
  assert.equal(next.subscription.freshness, 'stale');
  assert.equal(next.subscription.tier, 'pro');
  assert.equal(next.subscription.updatedAt, first.subscription.updatedAt);
  assert.equal(next.subscription.errorCode, 'SUBSCRIPTION_FETCH_FAILED');
  assert.equal(next.subscription.membershipStatus, 'unknown');
  assertNoSecrets(next);
});

test('detached identity survives restart, requires verified subject and restores no local authorization', async t => {
  const h = await fixture(t);
  const first = await h.accounts.importCredential(tokens(), { note: 'private-alias' });
  await h.accounts.remove(first.id, { keepMappings: true });
  assert.deepEqual(await h.accounts.list(), []);
  await assert.rejects(h.accounts.getAccessToken(first.id), { code:'ACCOUNT_NOT_FOUND' });
  assert.deepEqual(await fs.readdir(path.join(h.dataDir, 'accounts')), []);
  const marker = path.join(h.dataDir, 'recovery', 'accounts', first.id+'.json');
  const raw = await fs.readFile(marker, 'utf8');
  assertNoSecrets(raw);
  assert.doesNotMatch(raw, /google-subject|example.test|private-alias|tokens|usageRows/);
  await h.accounts.close();
  h.accounts = await createAccounts(h.deps);
  h.users.set('B', identity('other-subject'));
  const other = await h.accounts.importCredential(tokens('B'));
  assert.notEqual(other.id, first.id);
  h.users.set('INVALID', identity(undefined, { email_verified: false }));
  await assert.rejects(h.accounts.importCredential(tokens('INVALID')), {code:'IDENTITY_NOT_VERIFIED'});
  h.users.set(MOCK_NEW, identity(undefined, {email:'renamed@example.test'}));
  h.loginTokens = tokens(MOCK_NEW);
  const login = await finishLogin(h);
  assert.equal(login.status,'completed');
  assert.equal(login.account.id, first.id);
  assert.equal(login.account.note, '');
  assert.equal(await h.accounts.getAccessToken(first.id), MOCK_NEW);
  await h.accounts.remove(first.id, {keepMappings:false});
  await h.accounts.close();
  h.accounts = await createAccounts(h.deps);
  assert.notEqual((await h.accounts.importCredential(tokens())).id, first.id);
});

test('an old quota refresh cannot join or modify a re-added account', async t => {
  const h = await fixture(t);
  const first = await h.accounts.importCredential(tokens());
  const gate = deferred(), entered = deferred();
  h.usageBehavior = () => {entered.resolve(); return gate.promise;};
  const stale = h.accounts.refreshQuota(first.id);
  await entered.promise;
  await h.accounts.remove(first.id, {keepMappings:true});
  const next = await h.accounts.importCredential(tokens(MOCK_NEW));
  assert.equal(next.id, first.id);
  h.usageBehavior = null;
  const fresh = await h.accounts.refreshQuota(next.id);
  gate.resolve(h.usage);
  await assert.rejects(stale, {code:'ACCOUNT_NOT_FOUND'});
  assert.equal(fresh.quota.status, 'ok');
  assert.equal(h.usageCalls, 2);
});

test('cancelled recovery preserves the identity link for the next verified login',async t=>{
  const h=await fixture(t);
  const a=await h.accounts.importCredential(tokens());
  await h.accounts.remove(a.id,{keepMappings:true});
  const pending=await h.accounts.startLogin();
  await h.accounts.cancelLogin(pending.loginId);
  assert.deepEqual(await h.accounts.list(),[]);
  const completed=await finishLogin(h);
  assert.equal(completed.account.id,a.id);
});

test('an account added on an older version reconciles the previous identity on removal',async t=>{
  for(const keepMappings of [false,true]) {
    const h=await fixture(t);
    const a=await h.accounts.importCredential(tokens());
    const oldFile=path.join(h.dataDir,'accounts',a.id+'.json');
    const record=JSON.parse(await fs.readFile(oldFile));
    await h.accounts.remove(a.id,{keepMappings:true});await h.accounts.close();
    record.id='11111111-1111-4111-8111-111111111111';
    await fs.writeFile(path.join(h.dataDir,'accounts',record.id+'.json'),JSON.stringify(record));
    h.accounts=await createAccounts(h.deps);
    assert.deepEqual(await h.accounts.previousIds(record.id),[a.id]);
    await h.accounts.remove(record.id,{keepMappings});
    const restored=await h.accounts.importCredential(tokens());
    if(keepMappings)assert.equal(restored.id,record.id);
    else assert.ok(![record.id,a.id].includes(restored.id));
  }
});

test('ambiguous recovery markers never silently assign a new identity',async t=>{
  const h=await fixture(t);
  const a=await h.accounts.importCredential(tokens());
  await h.accounts.remove(a.id,{keepMappings:true});
  const marker=path.join(h.dataDir,'recovery','accounts',a.id+'.json');
  const saved=await fs.readFile(marker);
  await fs.writeFile(marker,'{}');
  await assert.rejects(h.accounts.importCredential(tokens()),{code:'CREDENTIAL_STORE_FAILED'});
  assert.deepEqual(await h.accounts.list(),[]);
  await fs.writeFile(marker,saved);
  assert.equal((await h.accounts.importCredential(tokens())).id,a.id);
});

test('usage and subscription use separate HTTP/2 requests with the shared route policy',async t=>{
  const seen=[];
  const routes={connector:async origin=>{seen.push(origin);return ()=>{throw Error('fixture');}}};
  const h=await fixture(t,{routes,fetchGoogleUsageInfo:undefined,fetchGoogleSubscription:undefined});
  const a=await h.accounts.importCredential(tokens());
  await h.accounts.refreshQuota(a.id);
  assert.deepEqual(seen,Array(2).fill('https://robinfrontend-pa.googleapis.com'));
});

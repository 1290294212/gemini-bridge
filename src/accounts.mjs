/**
 * Local account/OAuth service. Host must restrict every management method to its
 * authenticated POST API and enforce active-turn guards before removal/switching.
 * getAccessToken and importCredential are internal host capabilities, never UI routes.
 */
import path from 'node:path';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createVault } from './vault.mjs';
import { renderOAuthPage } from './oauth-page.mjs';
import {
  startLoopbackLogin as nativeStartLogin, refreshNativeCredential as nativeRefresh,
} from '../vendor/gemini-app2api/native-wire/oauth-loopback.mjs';
import { DEFAULT_OAUTH_PROFILE } from '../vendor/gemini-app2api/src/gateway/oauth-client-defaults.mjs';
import { outbound } from './outbound.mjs';
import { fetchGoogleUsageInfo as nativeUsage, QUOTA_ORIGIN } from '../vendor/gemini-app2api/src/gateway/quota-transport.mjs';
import { decodeUsageInfo, safeQuota, quotaFailureCode } from '../vendor/gemini-app2api/src/gateway/quota.mjs';
import { fetchGoogleSubscription as nativeSubscription, SUBSCRIPTION_ORIGIN } from '../vendor/gemini-app2api/src/gateway/subscription-transport.mjs';
import { decodeSubscription, safeSubscription, subscriptionFailureCode } from '../vendor/gemini-app2api/src/gateway/subscription.mjs';

export const OAUTH_SCOPES = Object.freeze([
  'openid', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/assistant', 'https://www.googleapis.com/auth/client_channel', 'https://www.googleapis.com/auth/gemini',
]);
const OAUTH = Object.freeze({
  clientId: DEFAULT_OAUTH_PROFILE.clientId, clientSecret: DEFAULT_OAUTH_PROFILE.clientSecret,
  scopes: OAUTH_SCOPES, refreshScopes: OAUTH_SCOPES, nativeLoopback: true,
  redirectHost: 'localhost', listenHost: '127.0.0.1', forceConsent: true, loginTimeoutMs: 600_000,
});
const LOGIN_TTL = 600_000, QUOTA_TTL = 180_000, QUOTA_THROTTLE = 60_000;
const fault = (code, status = 400) => Object.assign(new Error(code), { code, status });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const LOGIN_ERRORS = new Set([
  'ACCOUNT_ALREADY_EXISTS', 'ACCOUNT_IDENTITY_MISMATCH', 'ACCOUNT_NOT_FOUND', 'IDENTITY_NOT_VERIFIED',
  'IDENTITY_LOOKUP_FAILED', 'IDENTITY_AUTH_REJECTED', 'LOGIN_DECLINED', 'LOGIN_TIMEOUT', 'LOGIN_ABORTED', 'LOGIN_CANCELLED',
  'INVALID_CREDENTIAL', 'CREDENTIAL_STORE_FAILED', 'SERVICE_CLOSED', 'ACCOUNT_CHANGED',
]);
const TERMINAL_CREDENTIAL_ERRORS = new Set([
  'invalid_grant', 'access_denied', 'IDENTITY_AUTH_REJECTED', 'IDENTITY_NOT_VERIFIED',
  'ACCOUNT_IDENTITY_MISMATCH', 'ACCOUNT_REAUTH_REQUIRED',
]);
const stamp = ms => new Date(ms).toISOString();
const safeText = (value, max) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max) : '';
function noteValue(value) {
  if (typeof value !== 'string' || value.length > 500) throw fault('INVALID_ACCOUNT_NOTE');
  return safeText(value, 500).trim();
}
function tokenValue(value) {
  if (typeof value !== 'string' || !value || value.length > 65536 || /\s/.test(value)) throw fault('INVALID_CREDENTIAL');
  return value;
}
function normalizeTokens(input, now, previous = null) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fault('INVALID_CREDENTIAL');
  const accessToken = tokenValue(input.accessToken ?? input.access_token);
  const rawRefresh = input.refreshToken ?? input.refresh_token ?? previous?.refreshToken ?? null;
  const refreshToken = rawRefresh === null ? null : tokenValue(rawRefresh);
  let expiresAtMs = null;
  const explicit = input.expiresAtMs ?? input.expiresAt ?? input.expiry_date;
  if (explicit !== undefined && explicit !== null) {
    const value = typeof explicit === 'string' ? Date.parse(explicit) : explicit;
    if (!Number.isFinite(value) || value < 0) throw fault('INVALID_CREDENTIAL');
    expiresAtMs = value;
  } else {
    const seconds = input.expiresInSeconds ?? input.expires_in;
    if (seconds !== undefined && seconds !== null) {
      const value = Number(seconds);
      if (!Number.isFinite(value) || value < 0 || value > 31_536_000) throw fault('INVALID_CREDENTIAL');
      expiresAtMs = now + value * 1000;
    }
  }
  return { accessToken, refreshToken, expiresAtMs };
}
function verifiedIdentity(data) {
  const sub = data?.sub;
  if (typeof sub !== 'string' || !/^[A-Za-z0-9._:-]{1,255}$/.test(sub)
    || (data.sub !== undefined && data.id !== undefined && data.sub !== data.id)
    || (data.email_verified !== true && data.verified_email !== true)
    || typeof data.email !== 'string' || data.email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) {
    throw fault('IDENTITY_NOT_VERIFIED', 401);
  }
  return { subject: sub, email: data.email, emailVerified: true, name: safeText(data.name, 200) };
}
function equal(left, right) {
  const a = Buffer.from(left ?? ''), b = Buffer.from(right ?? '');
  return a.length === b.length && timingSafeEqual(a, b);
}
function freshness(value, now, { quota = false } = {}) {
  const observed = Date.parse(quota ? value.usageUpdatedAt ?? value.updatedAt : value.updatedAt);
  const known = Number.isFinite(observed);
  const ageMs = known ? Math.max(0, now - observed) : null;
  const windowReached = quota && value.usageRows.some(row =>
    row.timestampMeaning === 'window_refresh' && row.providerTimestamp && Date.parse(row.providerTimestamp) <= now);
  const staleReason = value.status === 'error' ? 'refresh_failed' : windowReached ? 'window_refresh_unconfirmed'
    : known && ageMs >= QUOTA_TTL ? 'ttl_expired' : null;
  const lastAttempt = Date.parse(value.lastAttemptAt);
  return {
    ...value, freshness: !known ? 'unknown' : staleReason ? 'stale' : 'fresh',
    stale: !!staleReason, staleReason, ageMs,
    nextRefreshAllowedAt: Number.isFinite(lastAttempt) ? stamp(lastAttempt + QUOTA_THROTTLE) : null,
  };
}

/**
 * All returned methods are async.
 * Test dependencies replace network/clock primitives; defaults are vendored Google transports.
 */
export async function createAccounts({
  dataDir, now = Date.now, routes = outbound, fetchImpl = routes.fetch,
  startLoopbackLogin = nativeStartLogin, refreshNativeCredential = nativeRefresh,
  fetchGoogleUsageInfo = async (token, options) => nativeUsage(token, {
    ...options, connect: await routes.connector(QUOTA_ORIGIN, options.signal),
  }),
  fetchGoogleSubscription = async (token, options) => nativeSubscription(token, {
    ...options, connect: await routes.connector(SUBSCRIPTION_ORIGIN, options.signal),
  }),
} = {}) {
  const vault = await createVault({ dataDir }), slots = new Map(), logins = new Map();
  // Separate from credentials so older builds see only active accounts. An
  // interrupted removal can leave both records; the active slot always wins.
  const recovery = await createVault({ dataDir: path.join(dataDir, 'recovery') });
  const identityHash = (id, subject) => createHash('sha256')
    .update(JSON.stringify(['google', id, subject])).digest('hex');
  async function recoveryIds(subject, currentId) {
    const matches = [];
    try {
      for (const marker of await recovery.load()) {
        if (marker.version !== 1 || !/^[a-f0-9]{64}$/.test(marker.digest)
          || Object.keys(marker).length !== 3) throw Error();
        if (marker.digest !== identityHash(marker.id, subject)) continue;
        if (marker.id === currentId) continue;
        if (slots.has(marker.id)) throw Error();
        matches.push(marker.id);
      }
    } catch { throw fault('CREDENTIAL_STORE_FAILED', 500); }
    return matches;
  }
  // A downgrade can assign a fresh local ID to a previously detached identity.
  // Only internal verified account records may supply aliases, never the panel.
  async function previousIds(id) {
    return recoveryIds(find(id).record.identity.subject, id);
  }
  const controller = new AbortController();
  const refreshFlights = new Map(), quotaFlights = new Map();
  let closed = false, mutationTail = Promise.resolve(), startingLogins = 0;
  const ensureOpen = () => { if (closed) throw fault('SERVICE_CLOSED', 503); };
  const find = id => {
    ensureOpen();
    const slot = typeof id === 'string' && UUID.test(id) ? slots.get(id) : null;
    if (!slot) throw fault('ACCOUNT_NOT_FOUND', 404);
    return slot;
  };
  const ensureSlot = (id, slot, epoch = slot.epoch) => {
    const current = find(id);
    if (current !== slot) throw fault('ACCOUNT_NOT_FOUND', 404);
    if (slot.epoch !== epoch) throw fault('ACCOUNT_CHANGED', 409);
    return slot;
  };
  function mutate(operation) {
    const result = mutationTail.then(() => { ensureOpen(); return operation(); });
    mutationTail = result.catch(() => {});
    return result;
  }
  async function persist(record) {
    try { await vault.write(record.id, record); }
    catch { throw fault('CREDENTIAL_STORE_FAILED', 500); }
  }
  const publicAccount = slot => {
    const r = slot.record;
    return {
      id: r.id, subject: r.identity.subject, email: r.identity.email, emailVerified: true,
      name: r.identity.name, note: r.note, status: r.status,
      createdAt: r.createdAt, updatedAt: r.updatedAt, storageProtection: { ...vault.storageProtection },
      quota: freshness(safeQuota(r.quota), now(), { quota: true }),
      subscription: freshness(safeSubscription(r.subscription), now()),
    };
  };
  for (const record of await vault.load()) {
    try {
      if (record.version !== 1 || !UUID.test(record.id) || !['ready', 'needs_reauth'].includes(record.status)) throw Error();
      const identity = verifiedIdentity({
        sub: record.identity?.subject, email: record.identity?.email,
        email_verified: record.identity?.emailVerified, name: record.identity?.name,
      });
      const normalized = normalizeTokens(record.tokens, now());
      if ([...slots.values()].some(slot => slot.record.identity.subject === identity.subject)) throw Error();
      slots.set(record.id, { epoch: 0, record: {
        version: 1, id: record.id, identity, tokens: normalized, note: noteValue(record.note),
        createdAt: stamp(Date.parse(record.createdAt)), updatedAt: stamp(Date.parse(record.updatedAt)), status: record.status,
        quota: safeQuota(record.quota), subscription: safeSubscription(record.subscription),
      } });
    } catch { throw fault('CREDENTIAL_STORE_INVALID', 500); }
  }
  async function lookupIdentity(accessToken) {
    let response, data;
    try {
      response = await fetchImpl('https://openidconnect.googleapis.com/v1/userinfo', {
        method: 'GET', headers: { Authorization: `Bearer ${accessToken}` }, redirect: 'error',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]),
      });
    } catch { throw fault(closed ? 'SERVICE_CLOSED' : 'IDENTITY_LOOKUP_FAILED', closed ? 503 : 502); }
    if (!response?.ok) {
      if ([401, 403].includes(response?.status)) throw fault('IDENTITY_AUTH_REJECTED', 401);
      throw fault('IDENTITY_LOOKUP_FAILED', 502);
    }
    try {
      const size = response.headers?.get?.('content-length');
      if (size && Number(size) > 65536) throw Error();
      data = await response.json();
    } catch { throw fault('IDENTITY_LOOKUP_FAILED', 502); }
    return verifiedIdentity(data);
  }
  async function saveVerified(input, { note, expectedSubject, replacement = null } = {}, checkActive = () => {}) {
    ensureOpen();
    const normalized = normalizeTokens(input, now());
    const identity = await lookupIdentity(normalized.accessToken);
    if (expectedSubject && identity.subject !== expectedSubject) throw fault('ACCOUNT_IDENTITY_MISMATCH', 401);
    return mutate(async () => {
      checkActive();
      const existing = [...slots.values()].find(slot => slot.record.identity.subject === identity.subject);
      if (replacement) {
        const slot = ensureSlot(replacement.id, replacement.slot, replacement.epoch);
        if (identity.subject !== slot.record.identity.subject) throw fault('ACCOUNT_IDENTITY_MISMATCH', 401);
        const record = {
          ...slot.record, identity, tokens: { ...normalized, refreshToken: normalized.refreshToken ?? slot.record.tokens.refreshToken },
          note: note === undefined ? slot.record.note : note, status: 'ready', updatedAt: stamp(now()),
        };
        await persist(record);
        try { checkActive(); }
        catch (error) {
          // Cancellation may arrive while an atomic write is in flight.
          // The serialized queue permits restoring the previous credential safely.
          await persist(slot.record);
          throw error;
        }
        slot.record = record; slot.epoch++;
        return publicAccount(slot);
      }
      if (existing) throw fault('ACCOUNT_ALREADY_EXISTS', 409);
      const matches = await recoveryIds(identity.subject);
      if (matches.length > 1) throw fault('CREDENTIAL_STORE_FAILED', 500);
      const id = matches[0] ?? randomUUID();
      checkActive();
      const record = {
        version: 1, id, identity, tokens: normalized, note: note ?? '', status: 'ready',
        createdAt: stamp(now()), updatedAt: stamp(now()), quota: safeQuota(null), subscription: safeSubscription(null),
      };
      await persist(record);
      try { checkActive(); }
      catch (error) {
        try { await vault.remove(record.id); }
        catch { throw fault('CREDENTIAL_STORE_FAILED', 500); }
        throw error;
      }
      const slot = { epoch: 0, record }; slots.set(record.id, slot);
      return publicAccount(slot);
    });
  }
  async function importCredential(input, { note = '', expectedSubject } = {}) {
    note = noteValue(note);
    if (expectedSubject !== undefined && (typeof expectedSubject !== 'string' || !expectedSubject)) throw fault('INVALID_EXPECTED_SUBJECT');
    return saveVerified(input, { note, expectedSubject });
  }

  function loginView(login) {
    return {
      loginId: login.id, status: login.status, expiresAt: stamp(login.expiresAt),
      ...(login.accountId && slots.has(login.accountId) ? { account: publicAccount(slots.get(login.accountId)) } : {}),
      ...(login.errorCode ? { errorCode: login.errorCode } : {}),
    };
  }
  function expireLogin(login) {
    if (['pending', 'processing'].includes(login.status) && now() >= login.expiresAt) {
      login.status = 'expired'; login.errorCode = 'LOGIN_TIMEOUT'; login.handle.close('LOGIN_TIMEOUT');
    }
  }
  function getLogin(id) {
    ensureOpen();
    const login = logins.get(id);
    if (!login) throw fault('LOGIN_NOT_FOUND', 404);
    expireLogin(login); return login;
  }
  async function startLogin({ note, loginHint, replaceAccountId } = {}) {
    ensureOpen();
    if (note !== undefined) note = noteValue(note);
    if (loginHint !== undefined && (typeof loginHint !== 'string' || loginHint.length > 320 || /[\s\u0000-\u001f]/.test(loginHint))) throw fault('INVALID_LOGIN_HINT');
    // Prune terminal records and cap listeners so authenticated callers cannot leak sockets.
    for (const [id, login] of logins) {
      expireLogin(login);
      if (!['pending', 'processing'].includes(login.status) && now() - login.expiresAt > LOGIN_TTL) logins.delete(id);
    }
    if (startingLogins + [...logins.values()].filter(login => ['pending', 'processing'].includes(login.status)).length >= 5) throw fault('TOO_MANY_LOGINS', 429);
    let replacement = null;
    if (replaceAccountId !== undefined) {
      const slot = find(replaceAccountId);
      replacement = { id: replaceAccountId, slot, epoch: slot.epoch };
    }
    let handle;
    startingLogins++;
    try { handle = await startLoopbackLogin(OAUTH, { fetchImpl, signal: controller.signal, renderCallbackPage: renderOAuthPage }); }
    catch { throw fault('LOGIN_START_FAILED', 502); }
    finally { startingLogins--; }
    if (closed) { handle.close(); throw fault('SERVICE_CLOSED', 503); }
    const id = randomUUID(), expiresAt = now() + LOGIN_TTL;
    const login = { id, status: 'pending', expiresAt, handle, errorCode: null };
    logins.set(id, login);
    const checkActive = () => {
      expireLogin(login);
      if (!['pending', 'processing'].includes(login.status)) throw fault(login.errorCode ?? 'LOGIN_ABORTED');
    };
    login.finished = handle.done.then(async input => {
      try {
        checkActive(); login.status = 'processing';
        const account = await saveVerified(input, {
          note, replacement, expectedSubject: replacement?.slot.record.identity.subject,
        }, checkActive);
        checkActive(); login.status = 'completed'; login.accountId = account.id;
      } catch (error) {
        if (['pending', 'processing'].includes(login.status)) {
          login.status = 'error'; login.errorCode = LOGIN_ERRORS.has(error?.code) ? error.code : 'LOGIN_FAILED';
        }
      }
    }, error => {
      if (['pending', 'processing'].includes(login.status)) {
        login.status = error?.code === 'LOGIN_TIMEOUT' ? 'expired' : 'error';
        login.errorCode = LOGIN_ERRORS.has(error?.code) ? error.code : 'LOGIN_FAILED';
      }
    });
    let authorization;
    try {
      authorization = new URL(handle.authorizationUrl);
      if (loginHint) authorization.searchParams.set('login_hint', loginHint);
    } catch {
      login.status = 'error'; login.errorCode = 'LOGIN_START_FAILED'; handle.close();
      throw fault('LOGIN_START_FAILED', 502);
    }
    // This URL is intentionally returned only here: host exposes startLogin via authenticated POST.
    return { loginId: id, authorizationUrl: authorization.href, expiresAt: stamp(expiresAt), status: 'pending' };
  }
  async function loginStatus(id) { return loginView(getLogin(id)); }
  async function completeLogin(id, callbackUrl) {
    const login = getLogin(id);
    if (login.status !== 'pending') throw fault('LOGIN_ALREADY_USED', 409);
    let callback, expected, state;
    try {
      if (typeof callbackUrl !== 'string' || callbackUrl.length > 4096) throw Error();
      callback = new URL(callbackUrl); expected = new URL(login.handle.redirectUri);
      state = new URL(login.handle.authorizationUrl).searchParams.get('state');
      if (callback.protocol !== 'http:' || callback.origin !== expected.origin
        || callback.pathname !== expected.pathname || callback.username || callback.password || callback.hash
        || callback.searchParams.getAll('state').length !== 1
        || callback.searchParams.getAll('code').length > 1
        || (!callback.searchParams.get('code') && !callback.searchParams.has('error'))) throw Error();
    } catch { throw fault('INVALID_CALLBACK_URL'); }
    if (!state || !equal(callback.searchParams.get('state'), state)) throw fault('INVALID_LOGIN_STATE');
    login.status = 'processing';
    try { await login.handle.completeCallbackUrl(callback.href); }
    catch {
      await login.finished;
      if (['pending', 'processing'].includes(login.status)) { login.status = 'error'; login.errorCode = 'LOGIN_FAILED'; }
      return loginView(login);
    }
    await login.finished;
    return loginView(login);
  }
  async function cancelLogin(id) {
    const login = getLogin(id);
    if (['pending', 'processing'].includes(login.status)) {
      login.status = 'cancelled'; login.errorCode = 'LOGIN_CANCELLED'; login.handle.close('LOGIN_CANCELLED');
    }
    return loginView(login);
  }
  async function list() { ensureOpen(); return [...slots.values()].map(publicAccount); }
  async function rename(id, note) {
    note = noteValue(note);
    return mutate(async () => {
      const slot = find(id), record = { ...slot.record, note, updatedAt: stamp(now()) };
      await persist(record); slot.record = record; return publicAccount(slot);
    });
  }
  async function remove(id, { keepMappings = false } = {}) {
    return mutate(async () => {
      const slot = find(id);
      try {
        if (keepMappings) {
          await recovery.write(id, { version: 1, id, digest: identityHash(id, slot.record.identity.subject) });
        } else await recovery.remove(id);
        for (const prior of await previousIds(id)) await recovery.remove(prior);
        await vault.remove(id);
      } catch { throw fault('CREDENTIAL_STORE_FAILED', 500); }
      slots.delete(id); slot.epoch++;
      // A fresh authorization can reuse the ID, never an earlier in-flight operation.
      refreshFlights.delete(id);
      quotaFlights.delete(id);
      for (const login of logins.values()) {
        if (login.accountId === id) login.accountId = null;
      }
      return { accountId: id, removed: true };
    });
  }
  async function markReauth(id, slot, epoch) {
    return mutate(async () => {
      ensureSlot(id, slot, epoch);
      const record = { ...slot.record, status: 'needs_reauth', updatedAt: stamp(now()) };
      await persist(record); slot.record = record;
    });
  }
  async function getAccessToken(id) {
    const slot = find(id);
    if (slot.record.status === 'needs_reauth') throw fault('ACCOUNT_REAUTH_REQUIRED', 401);
    if (slot.record.tokens.expiresAtMs !== null && slot.record.tokens.expiresAtMs > now() + 60_000) return slot.record.tokens.accessToken;
    if (refreshFlights.has(id)) return refreshFlights.get(id);
    const epoch = slot.epoch;
    const pending = (async () => {
      let next, identity;
      try {
        if (!slot.record.tokens.refreshToken) throw fault('ACCOUNT_REAUTH_REQUIRED', 401);
        const input = await refreshNativeCredential(OAUTH, slot.record.tokens.refreshToken, { fetchImpl, signal: controller.signal });
        ensureSlot(id, slot, epoch);
        next = normalizeTokens(input, now(), slot.record.tokens);
        identity = await lookupIdentity(next.accessToken);
        if (identity.subject !== slot.record.identity.subject) throw fault('ACCOUNT_IDENTITY_MISMATCH', 401);
      } catch (error) {
        ensureSlot(id, slot, epoch);
        if (TERMINAL_CREDENTIAL_ERRORS.has(error?.code)) {
          await markReauth(id, slot, epoch);
          throw fault(error.code === 'ACCOUNT_IDENTITY_MISMATCH' ? error.code : 'ACCOUNT_REAUTH_REQUIRED', 401);
        }
        throw fault(error?.code === 'IDENTITY_LOOKUP_FAILED' ? error.code : 'OAUTH_REFRESH_FAILED', 502);
      }
      return mutate(async () => {
        ensureSlot(id, slot, epoch);
        const record = { ...slot.record, tokens: next, identity, status: 'ready', updatedAt: stamp(now()) };
        await persist(record); slot.record = record; slot.epoch++;
        return next.accessToken;
      });
    })();
    refreshFlights.set(id, pending);
    try { return await pending; }
    finally { if (refreshFlights.get(id) === pending) refreshFlights.delete(id); }
  }
  async function refreshQuota(id) {
    const slot = find(id);
    if (quotaFlights.has(id)) return quotaFlights.get(id);
    const recent = Date.parse(slot.record.quota.lastAttemptAt);
    const snapshot = () => ({ accountId: id, quota: publicAccount(slot).quota, subscription: publicAccount(slot).subscription });
    if (Number.isFinite(recent) && now() - recent < QUOTA_THROTTLE) return snapshot();
    const pending = (async () => {
      const attempted = stamp(now());
      let accessToken;
      try { accessToken = await getAccessToken(id); }
      catch (error) {
        find(id);
        return mutate(async () => {
          ensureSlot(id, slot);
          const needsReauth = slot.record.status === 'needs_reauth' || error?.code === 'ACCOUNT_REAUTH_REQUIRED';
          const record = {
            ...slot.record,
            quota: safeQuota({ ...slot.record.quota, status: 'error', lastAttemptAt: attempted,
              errorCode: needsReauth ? 'ACCOUNT_LOGIN_REQUIRED' : quotaFailureCode(error) }),
            subscription: safeSubscription({ ...slot.record.subscription, status: 'error', lastAttemptAt: attempted,
              errorCode: needsReauth ? 'ACCOUNT_LOGIN_REQUIRED' : subscriptionFailureCode(error) }),
          };
          await persist(record); slot.record = record; return snapshot();
        });
      }
      const epoch = slot.epoch;
      const [usage, subscription] = await Promise.allSettled([
        Promise.resolve().then(() => fetchGoogleUsageInfo(accessToken, { signal: controller.signal }))
          .then(response => decodeUsageInfo(response.payload)),
        Promise.resolve().then(() => fetchGoogleSubscription(accessToken, { signal: controller.signal }))
          .then(response => decodeSubscription(response.payload)),
      ]);
      return mutate(async () => {
        ensureSlot(id, slot, epoch);
        const observed = stamp(now());
        const quota = usage.status === 'fulfilled'
          ? safeQuota({ source: 'official', provider: 'google-robin', status: 'ok', usageRows: usage.value.usageRows,
            updatedAt: observed, usageUpdatedAt: observed, lastAttemptAt: attempted })
          : safeQuota({ ...slot.record.quota, status: 'error', lastAttemptAt: attempted, errorCode: quotaFailureCode(usage.reason) });
        const tier = subscription.status === 'fulfilled'
          ? safeSubscription({ ...subscription.value, updatedAt: observed, lastAttemptAt: attempted })
          : safeSubscription({ ...slot.record.subscription, status: 'error', lastAttemptAt: attempted, errorCode: subscriptionFailureCode(subscription.reason) });
        const record = { ...slot.record, quota, subscription: tier };
        await persist(record); slot.record = record; return snapshot();
      });
    })();
    quotaFlights.set(id, pending);
    try { return await pending; }
    finally { if (quotaFlights.get(id) === pending) quotaFlights.delete(id); }
  }
  async function close() {
    if (closed) return;
    closed = true;
    for (const login of logins.values()) {
      if (['pending', 'processing'].includes(login.status)) {
        login.status = 'cancelled'; login.errorCode = 'LOGIN_CANCELLED'; login.handle.close('LOGIN_CANCELLED');
      }
    }
    controller.abort();
    await mutationTail;
  }
  return { list, previousIds, startLogin, loginStatus, completeLogin, cancelLogin, rename, remove, getAccessToken, importCredential, refreshQuota, close };
}

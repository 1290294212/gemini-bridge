import { createHash } from 'node:crypto';
import { MAX_CONTINUATION_BYTES, MAX_CONVERSATION_ID_LENGTH } from '../vendor/gemini-app2api/src/gateway/native-response-limits.mjs';

// Object key order is irrelevant; array order, text, types, IDs and all fields are exact.
const canonical = value => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
  : value !== null && typeof value === 'object'
    ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
    : JSON.stringify(value);
const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const copy = value => JSON.parse(JSON.stringify(value));
const HOST_VALIDATOR_ANNOTATION = 'c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=';
function hostAnnotated(assistant) {
  const projected = copy(assistant);
  for (const part of projected.parts) {
    if (part.functionCall && !Object.hasOwn(part, 'thoughtSignature')) part.thoughtSignature = HOST_VALIDATOR_ANNOTATION;
  }
  return projected;
}
function deltaSafe(messages, toolCalls) {
  const seen = new Set();
  return messages.every(message => {
    const role = message.role ?? 'user';
    if (!['user', 'model'].includes(role) || !message.parts?.length) return false;
    return message.parts.every(part => {
      const response = part.functionResponse;
      if (!response) return role === 'user' && !part.functionCall;
      if (Object.keys(part).some(key => key !== 'functionResponse')
        || !toolCalls.some(call => call.id === response.id && call.name === response.name) || seen.has(response.id)) return false;
      seen.add(response.id);
      return true;
    });
  });
}
const media = value => value && typeof value === 'object' && (Object.hasOwn(value, 'inlineData')
  || Object.hasOwn(value, 'fileData') || Object.values(value).some(media));
const validHandle = handle => typeof handle?.conversationId === 'string' && handle.conversationId.length > 0
  && handle.conversationId.length <= MAX_CONVERSATION_ID_LENGTH && Buffer.isBuffer(handle.bytes)
  && handle.bytes.length > 0 && handle.bytes.length <= MAX_CONTINUATION_BYTES;
const busy = () => { throw Object.assign(new Error('CONTINUATION_BUSY'), { code: 'CONTINUATION_BUSY', status: 409 }); };
const emptyProgress = () => ({ syncVersion: 0, initializedAt: null, lastSyncedAt: null,
  lastIncrementalAt: null, syncedMessageCount: 0 });
const mappingFailure = code => { throw Object.assign(new Error(code), { code, status: 409 }); };

/** RAM-only single-head cursors. No prompt, history or token is persisted to disk. */
export class ContinuationStore {
  #entries = new Map();
  #pending = new Map();
  #progress = new Map();
  constructor({ now = Date.now, maxEntries = 64, idleTtlMs = 20 * 60_000,
    maxAgeMs = 60 * 60_000, maxTurns = 64 } = {}) {
    for (const value of [maxEntries, idleTtlMs, maxAgeMs, maxTurns]) {
      if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('Invalid continuation limit');
    }
    this.now = now;
    this.maxEntries = maxEntries;
    this.idleTtlMs = idleTtlMs;
    this.maxAgeMs = maxAgeMs;
    this.maxTurns = maxTurns;
  }
  #expired(cursor, now = this.now()) {
    return now - cursor.lastUsedAt >= this.idleTtlMs || now - cursor.createdAt >= this.maxAgeMs
      || cursor.turns >= this.maxTurns;
  }
  markPending({ accountId, conversationId, model, thinking, geminiConversationId }) {
    const key = hash([accountId, conversationId, model, thinking]);
    if (this.#pending.has(key)) busy();
    const cursor = this.#entries.get(key);
    if (!cursor || this.#expired(cursor)) mappingFailure('MAPPING_NOT_FOUND');
    if (cursor.handle.conversationId !== geminiConversationId) mappingFailure('MAPPING_CHANGED');
    cursor.syncPending = true;
    return this.getMapping({ accountId, conversationId, model, thinking });
  }
  begin({ accountId, conversationId, model, thinking, hostContext }) {
    const key = hash([accountId, conversationId, model, thinking]);
    if (this.#pending.has(key)) busy();
    const now = this.now(), prior = this.#entries.get(key);
    this.#entries.delete(key); // A cursor is consumed once; errors cannot reuse a possibly advanced head.
    const { contents, ...context } = hostContext;
    const comparable = copy(context);
    // Observed per-request bookkeeping is forwarded in each delta, never silently omitted.
    if (comparable.labels) {
      for (const key of ['last_execution_id', 'request_id', 'last_step_index']) delete comparable.labels[key];
    }
    const contextHash = hash(comparable), unsupportedMedia = media(hostContext);
    const historyMatches = prior && contents.length > prior.prefixLength
      && prior.prefixHashes.includes(hash(contents.slice(0, prior.prefixLength)))
      && deltaSafe(contents.slice(prior.prefixLength), prior.toolCalls);
    const resync = prior?.syncPending === true && !this.#expired(prior, now) && !unsupportedMedia && historyMatches;
    let reason = !prior ? 'first_request'
      : this.#expired(prior, now) ? 'expired'
      : resync ? 'manual_sync'
      : prior.syncPending && !historyMatches ? 'history_changed'
      : prior.contextHash !== contextHash ? 'context_changed'
      : !historyMatches ? 'history_changed'
      : null;
    if (unsupportedMedia) reason = 'media';
    const ticket = {
      mode: resync ? 'resynced' : reason ? 'full' : 'continued', reason: reason ?? 'matched_history',
      ...(reason && !resync ? {} : {
        continuation: { expectedConvId: prior.handle.conversationId, bytes: Buffer.from(prior.handle.bytes) },
        ...(!resync ? { deltaContext: { context: context.labels ? { labels: copy(context.labels) } : {},
          contents: copy(contents.slice(prior.prefixLength)) } } : {}),
      }),
    };
    if (unsupportedMedia) return ticket;
    // Pending calls are never evicted to make room for another request.
    while (this.#entries.size + this.#pending.size >= this.maxEntries && this.#entries.size) {
      this.#entries.delete(this.#entries.keys().next().value);
    }
    if (this.#pending.size >= this.maxEntries) busy();
    this.#pending.set(key, {
      ticket, accountId, conversationId, model, thinking, contextHash, contents: copy(contents),
      prior: reason && !resync ? null : prior,
      createdAt: ticket.mode === 'full' ? now : prior.createdAt,
      turns: ticket.mode === 'full' ? 1 : prior.turns + 1,
    });
    return ticket;
  }
  commit(ticket, { handle, assistant }) {
    const found = [...this.#pending.entries()].find(([, entry]) => entry.ticket === ticket);
    if (!found) return false;
    const [key, pending] = found;
    this.#pending.delete(key);
    if (!validHandle(handle) || assistant?.role !== 'model' || !Array.isArray(assistant.parts)
      || ticket.continuation && handle.conversationId !== ticket.continuation.expectedConvId) return false;
    const now = this.now(), at = new Date(now).toISOString(), previous = this.#progress.get(key) ?? emptyProgress();
    this.#progress.delete(key);
    while (this.#progress.size >= this.maxEntries) {
      // Live leases own their progress. Evict retired references first.
      const retired = [...this.#progress.keys()].find(key => !this.#entries.has(key) && !this.#pending.has(key));
      this.#progress.delete(retired ?? this.#progress.keys().next().value);
    }
    this.#progress.set(key, {
      accountId: pending.accountId, conversationId: pending.conversationId,
      model: pending.model, thinking: pending.thinking,
      syncVersion: ticket.mode === 'continued' ? previous.syncVersion : Math.min(Number.MAX_SAFE_INTEGER, previous.syncVersion + 1),
      initializedAt: ticket.mode === 'continued' ? previous.initializedAt : at,
      lastSyncedAt: at,
      lastIncrementalAt: ticket.mode === 'continued' ? at : null,
      syncedMessageCount: pending.contents.length,
    });
    this.#entries.set(key, {
      accountId: pending.accountId, conversationId: pending.conversationId,
      model: pending.model, thinking: pending.thinking,
      contextHash: pending.contextHash, prefixLength: pending.contents.length + 1,
      prefixHashes: [...new Set([hash([...pending.contents, assistant]),
        hash([...pending.contents, hostAnnotated(assistant)])])],
      toolCalls: assistant.parts.filter(part => part.functionCall)
        .map(part => ({ id: part.functionCall.id, name: part.functionCall.name })),
      turns: pending.turns,
      createdAt: pending.createdAt, lastUsedAt: now, syncPending: false,
      handle: { conversationId: handle.conversationId, bytes: Buffer.from(handle.bytes) },
    });
    return true;
  }
  abort(ticket) {
    for (const [key, entry] of this.#pending) if (entry.ticket === ticket) this.#pending.delete(key);
  }
  getMapping({ accountId, conversationId, model, thinking }) {
    const key = hash([accountId, conversationId, model, thinking]);
    const pending = this.#pending.get(key), entry = this.#entries.get(key);
    const progress = this.#progress.get(key) ?? emptyProgress();
    const empty = { accountId, conversationId, model, thinking,
      status: 'unmapped', geminiConversationId: null, turns: 0, expiresAt: null,
      syncVersion: progress.syncVersion, initializedAt: progress.initializedAt,
      lastSyncedAt: progress.lastSyncedAt, lastIncrementalAt: progress.lastIncrementalAt,
      syncedMessageCount: progress.syncedMessageCount, syncPending: false };
    const cursor = pending ? pending.prior : entry;
    const expiresAt = cursor ? Math.min(cursor.lastUsedAt + this.idleTtlMs, cursor.createdAt + this.maxAgeMs) : null;
    if (!pending && (!cursor || this.now() >= expiresAt || cursor.turns >= this.maxTurns)) return empty;
    return { ...empty, status: pending ? 'busy' : 'mapped',
      geminiConversationId: cursor?.handle.conversationId ?? null, turns: cursor?.turns ?? 0,
      syncPending: cursor?.syncPending === true,
      expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString() };
  }
  revokePending() { this.#pending.clear(); }
  invalidate({ accountId, conversationId, model, thinking } = {}, { forgetProgress = false } = {}) {
    for (const collection of [this.#entries, this.#pending, ...(forgetProgress ? [this.#progress] : [])]) {
      for (const [key, entry] of collection) {
        if ((accountId === undefined || entry.accountId === accountId)
          && (conversationId === undefined || entry.conversationId === conversationId)
          && (model === undefined || entry.model === model)
          && (thinking === undefined || entry.thinking === thinking)) collection.delete(key);
      }
    }
  }
  clear() { this.#entries.clear(); this.#pending.clear(); this.#progress.clear(); }
}

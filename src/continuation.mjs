import { sectionIndex, sectionDelta } from './system-sections.mjs';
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
const HOST_BACKGROUND_TASK_HINT = '\nYOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS: A) either proceed to other relevant work (if any) or, B) simply update the user with a short message (that you have launched the command and will wait for it to finish) and end the turn.\n DO NOTHING ELSE.';
const HOST_BACKGROUND_TASK_HEADER = /^Tool is running as a background task with task id: [a-f0-9-]{36}\/task-(\d+)\nTask logs are available at: file:\/\/\/[^\r\n]*\/\.system_generated\/tasks\/task-\1\.log(?:\n|$)/i;
const HOST_SYSTEM_MESSAGE = '\n\n<SYSTEM_MESSAGE>';
const HOST_SYSTEM_MESSAGE_PREAMBLE = '\n\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.';
function hostAnnotated(assistant) {
  const projected = copy(assistant);
  for (const part of projected.parts) {
    if (part.functionCall && !Object.hasOwn(part, 'thoughtSignature')) part.thoughtSignature = HOST_VALIDATOR_ANNOTATION;
  }
  return projected;
}
function withoutBackgroundHint(part) {
  const reply = part?.functionResponse, output = reply?.response?.output;
  if (reply?.name !== 'run_command' || typeof output !== 'string') return part;
  const start = output.indexOf(HOST_BACKGROUND_TASK_HINT);
  if (start < 0 || start !== output.lastIndexOf(HOST_BACKGROUND_TASK_HINT)) return part;
  const end = start + HOST_BACKGROUND_TASK_HINT.length;
  if (end !== output.length && !output.startsWith(HOST_SYSTEM_MESSAGE, end)
    && !output.startsWith(HOST_SYSTEM_MESSAGE_PREAMBLE + HOST_SYSTEM_MESSAGE, end)) return part;
  const header = HOST_BACKGROUND_TASK_HEADER.exec(output.slice(0, start));
  if (!header) return part;
  return { ...part, functionResponse: { ...reply, response: {
    ...reply.response, output: output.slice(0, start) + output.slice(end),
  } } };
}
// The host can add or remove fixed annotations when it rebuilds model history.
// Compare their stable form while leaving all transmitted messages untouched.
function normalizeHistory(contents, normalizePart) {
  return contents.map(content => content?.role === 'model' && Array.isArray(content.parts)
    ? { ...content, parts: content.parts.map(normalizePart) } : content);
}
function semanticHistoryHash(contents) {
  return hash(normalizeHistory(contents, part => {
    if (part?.functionCall && part.thoughtSignature === HOST_VALIDATOR_ANNOTATION) {
      const { thoughtSignature, ...original } = part;
      return original;
    }
    return withoutBackgroundHint(part);
  }));
}
function matchesPrefix(contents, { prefixLength, prefixHashes, semanticPrefixHash }) {
  let prefix = contents.slice(0, prefixLength);
  if (prefixHashes.includes(hash(prefix))) return true;
  if (semanticPrefixHash && semanticHistoryHash(prefix) === semanticPrefixHash) return true;

  // Older checkpoints may already match the exact history without the hint.
  prefix = normalizeHistory(prefix, withoutBackgroundHint);
  if (prefixHashes.includes(hash(prefix))) return true;

  // Antigravity can annotate only the first call of a parallel response.
  // Try the original unannotated form against the saved digest, including
  // checkpoints written before support for this host representation.
  const assistant = prefix.at(-1);
  if (assistant?.role !== 'model' || !Array.isArray(assistant.parts)) return false;
  const callParts = assistant.parts.filter(part => part?.functionCall);
  if (callParts.length < 2 || callParts[0].thoughtSignature !== HOST_VALIDATOR_ANNOTATION) return false;
  const original = copy(assistant);
  delete original.parts.find(part => part?.functionCall).thoughtSignature;
  prefix[prefix.length - 1] = original;
  return prefixHashes.includes(hash(prefix));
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
const media = value => value && typeof value === 'object' && (Object.hasOwn(value, 'fileData')
  || Object.hasOwn(value, 'inlineData') && !/^[a-f0-9]{64}$/.test(value.inlineData?.sha256 ?? '')
  || Object.values(value).some(media));
export const validHandle = handle => typeof handle?.conversationId === 'string' && handle.conversationId.length > 0
  && handle.conversationId.length <= MAX_CONVERSATION_ID_LENGTH && Buffer.isBuffer(handle.bytes)
  && handle.bytes.length > 0 && handle.bytes.length <= MAX_CONTINUATION_BYTES;
const fail = code => { throw Object.assign(new Error(code), { code, status: 409 }); };
const emptyProgress = () => ({ syncVersion: 0, initializedAt: null, lastSyncedAt: null,
  lastIncrementalAt: null, syncedMessageCount: 0 });
const REASONS = new Set(['history_changed', 'request_failed', 'invalid_handle', 'unsupported_media', 'interrupted', 'invalid_assistant', 'context_check_failed']);
const DIGEST = /^[a-f0-9]{64}$/;
const RECEIPT = /^[a-f0-9]{32}$/;
const RECOVERABLE = new Set(['request_failed', 'interrupted', 'context_check_failed', 'history_changed']);
const canCheckRemote = entry => Boolean(validHandle(entry?.handle)
  && (entry.status !== 'blocked' || RECOVERABLE.has(entry.blockedReason)));
// An earlier receipt says nothing about the outcome of an interrupted generation.
const canResumeCheckpoint = entry => validHandle(entry.handle) && entry.prefixLength > 0
  && entry.prefixHashes.length > 0 && (entry.blockedReason === 'history_changed'
    || (entry.blockedReason === 'request_failed' && !entry.receipt));
const canContinue = entry => validHandle(entry.handle)
  && (entry.status === 'mapped' || entry.blockedReason === 'history_changed');
const MAX_FIELDS = 128, MAX_TOOL_CALLS = 256, MAX_RECORD_BYTES = 96 * 1024;
const safeString = (value, max = 256) => typeof value === 'string' && value.length > 0 && value.length <= max;
const scopeKey = ({ accountId, conversationId }) => {
  if (!safeString(accountId) || !safeString(conversationId)) throw new TypeError('Invalid continuation scope');
  return hash([accountId, conversationId]);
};
const plain = value => value !== null && typeof value === 'object'
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const dataProperties = value => Reflect.ownKeys(value).every(key => typeof key === 'string'
  && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value')
  && (Object.getOwnPropertyDescriptor(value, key).enumerable || Array.isArray(value) && key === 'length'));
const exactKeys = (value, keys) => plain(value) && dataProperties(value) && Object.keys(value).length === keys.length
  && keys.every(key => Object.hasOwn(value, key))
  && Reflect.ownKeys(value).length === keys.length;
function catchUpSafe(messages, toolCalls) {
  const pending = new Map(toolCalls.map(({ id, name }) => [id, name]));
  const seen = new Set(pending.keys());
  let canRespond = false;
  for (const { role = 'user', parts } of messages) {
    if (!['user', 'model'].includes(role) || !parts?.length) return false;
    const assistant = role === 'model' && parts.some(part => !part.functionResponse);
    if (assistant && pending.size) return false;
    for (const part of parts) {
      if (part.functionResponse) {
        const { id, name, response } = part.functionResponse;
        if (assistant || !exactKeys(part, ['functionResponse']) || !pending.has(id)
          || pending.get(id) !== name || !plain(response)) return false;
        pending.delete(id);
      } else if (role === 'user') {
        if (part.functionCall) return false;
      } else {
        const payload = Object.hasOwn(part, 'functionCall') ? 'functionCall' : 'text';
        if (Object.keys(part).some(key => ![payload, 'thought', 'thoughtSignature'].includes(key))
          || (Object.hasOwn(part, 'thought') && typeof part.thought !== 'boolean')
          || (Object.hasOwn(part, 'thoughtSignature') && typeof part.thoughtSignature !== 'string')) return false;
        if (payload === 'text') {
          if (typeof part.text !== 'string') return false;
        } else {
          const call = part.functionCall;
          if (!exactKeys(call, ['id', 'name', 'args']) || !safeString(call.id) || !safeString(call.name)
            || !plain(call.args) || seen.has(call.id)) return false;
          pending.set(call.id, call.name);
          seen.add(call.id);
        }
      }
    }
    canRespond = !assistant;
  }
  return (messages.length === 0 || canRespond) && pending.size === 0;
}
const denseArray = (value, limit) => Array.isArray(value) && value.length <= limit && Object.getPrototypeOf(value) === Array.prototype
  && dataProperties(value) && Reflect.ownKeys(value).length === value.length + 1
  && Array.from({ length: value.length }, (_, index) => Object.hasOwn(value, index)).every(Boolean);
const count = value => Number.isSafeInteger(value) && value >= 0;
const timestamp = value => value === null || typeof value === 'string' && value.length === 24
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
function fields(context) {
  const keys = Object.keys(context);
  if (keys.length > MAX_FIELDS || keys.some(key => !safeString(key, 128))) fail('CONTEXT_CHECKPOINT_LIMIT');
  const hashes = Object.fromEntries(keys.map(key => [key, hash(context[key])]));
  if (JSON.stringify(hashes).length > 32 * 1024) fail('CONTEXT_CHECKPOINT_LIMIT');
  return hashes;
}
function offeredCalls(assistant) {
  const calls = assistant.parts.filter(part => part.functionCall).map(part => ({ id: part.functionCall.id, name: part.functionCall.name }));
  if (calls.length > MAX_TOOL_CALLS || calls.some(call => !safeString(call.id) || !safeString(call.name))
    || new Set(calls.map(call => call.id)).size !== calls.length || JSON.stringify(calls).length > 32 * 1024) return null;
  return calls;
}
const recordKeys = ['accountId', 'conversationId', 'model', 'thinking', 'status', 'blockedReason',
  'syncPending', 'contextFieldHashes', 'prefixLength', 'prefixHashes', 'toolCalls', 'turns',
  'createdAt', 'lastUsedAt', 'handle', 'progress'];
function validateRecord(record) {
  const hasReceipt = plain(record) && Object.hasOwn(record, 'receipt');
  const hasSemantic = plain(record) && Object.hasOwn(record, 'semanticPrefixHash');
  const hasCatchUp = plain(record) && Object.hasOwn(record, 'catchUpPending');
  const hasRecovery = plain(record) && Object.hasOwn(record, 'verifiedRecovery');
  const hasInitialization = plain(record) && Object.hasOwn(record, 'initializePending');
  if (!exactKeys(record, [...recordKeys, ...(hasReceipt ? ['receipt'] : []), ...(hasSemantic ? ['semanticPrefixHash'] : []),
    ...(hasCatchUp ? ['catchUpPending'] : []), ...(hasInitialization ? ['initializePending'] : []), ...(hasRecovery ? ['verifiedRecovery'] : [])])
    || (hasRecovery && (record.verifiedRecovery !== true || !hasReceipt))
    || (hasCatchUp && (record.catchUpPending !== true || record.syncPending))
    || (hasInitialization && (record.initializePending !== true || record.syncPending))
    || (hasSemantic && (typeof record.semanticPrefixHash !== 'string' || !DIGEST.test(record.semanticPrefixHash)))
    || (hasReceipt && (typeof record.receipt !== 'string' || !RECEIPT.test(record.receipt)))
    || !safeString(record.accountId) || !safeString(record.conversationId)
    || !(record.model === null || safeString(record.model)) || !(record.thinking === null || count(record.thinking))
    || !['mapped', 'blocked'].includes(record.status) || !(record.blockedReason === null || REASONS.has(record.blockedReason))
    || (record.status === 'mapped' ? record.blockedReason !== null : record.blockedReason === null)
    || typeof record.syncPending !== 'boolean' || !plain(record.contextFieldHashes) || !dataProperties(record.contextFieldHashes)
    || Object.keys(record.contextFieldHashes).length > MAX_FIELDS
    || Object.entries(record.contextFieldHashes).some(([key, value]) => !safeString(key, 128) || typeof value !== 'string' || !DIGEST.test(value))
    || JSON.stringify(record.contextFieldHashes).length > 32 * 1024
    || !count(record.prefixLength) || !denseArray(record.prefixHashes, 2)
    || record.prefixHashes.some(value => typeof value !== 'string' || !DIGEST.test(value))
    || !denseArray(record.toolCalls, MAX_TOOL_CALLS)
    || record.toolCalls.some(call => !exactKeys(call, ['id', 'name']) || !safeString(call.id) || !safeString(call.name))
    || new Set(record.toolCalls.map(call => call.id)).size !== record.toolCalls.length
    || JSON.stringify(record.toolCalls).length > 32 * 1024
    || !count(record.turns) || !count(record.createdAt) || !count(record.lastUsedAt)
    || !exactKeys(record.progress, Object.keys(emptyProgress()))
    || !count(record.progress.syncVersion) || !count(record.progress.syncedMessageCount)
    || !timestamp(record.progress.initializedAt) || !timestamp(record.progress.lastSyncedAt) || !timestamp(record.progress.lastIncrementalAt)) return false;
  if (record.handle !== null) {
    if (!exactKeys(record.handle, ['conversationId', 'bytes']) || !safeString(record.handle.conversationId, MAX_CONVERSATION_ID_LENGTH)
      || typeof record.handle.bytes !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(record.handle.bytes)
      || record.handle.bytes.length > Math.ceil(MAX_CONTINUATION_BYTES / 3) * 4) return false;
    const bytes = Buffer.from(record.handle.bytes, 'base64');
    if (!bytes.length || bytes.length > MAX_CONTINUATION_BYTES || bytes.toString('base64') !== record.handle.bytes) return false;
  }
  return !(record.status === 'mapped' && (!record.handle || !record.prefixLength || !record.prefixHashes.length
      || !record.turns || !record.progress.syncVersion || record.progress.initializedAt === null
      || record.progress.lastSyncedAt === null
      || (record.prefixLength !== record.progress.syncedMessageCount + 1
        && !(hasReceipt && record.prefixLength === record.progress.syncedMessageCount))))
    && JSON.stringify(record).length <= MAX_RECORD_BYTES;
}

/** A known account+host conversation never becomes first-use through time, errors or restart. */
export class ContinuationStore {
  // Only a committed contextFieldHashes object becomes a future baseline.
  // The WeakMap never serializes instructions or changes the checkpoint schema.
  #sectionIndexes = new WeakMap();
  #entries = new Map();
  #pending = new Map();
  #progress = new Map();
  #checking = new Map();
  constructor({ now = Date.now, maxEntries = 256, snapshot } = {}) {
    if (typeof now !== 'function' || !Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 256) {
      throw new TypeError('Invalid continuation limit');
    }
    this.now = now;
    this.maxEntries = maxEntries;
    if (snapshot !== undefined) {
      try {
        if (!exactKeys(snapshot, ['version', 'records']) || snapshot.version !== 2 || !denseArray(snapshot.records, maxEntries)) throw new Error();
        for (const record of snapshot.records) {
          if (!validateRecord(record)) throw new Error();
          const key = scopeKey(record);
          if (this.#entries.has(key)) throw new Error();
          const entry = copy(record);
          if (entry.handle) entry.handle.bytes = Buffer.from(entry.handle.bytes, 'base64');
          // Older builds used this flag to authorize a full snapshot.
          if (entry.syncPending && canContinue(entry)) entry.catchUpPending = true;
          entry.syncPending = false;
          this.#entries.set(key, entry);
          this.#progress.set(key, { ...entry.progress, accountId: entry.accountId, conversationId: entry.conversationId });
        }
      } catch { fail('CONTINUATION_STORAGE_INVALID'); }
    }
  }
  #block(entry, reason) {
    entry.status = 'blocked'; entry.blockedReason = reason;
    delete entry.catchUpPending;
  }
  markCatchUp({ accountId, conversationId, geminiConversationId }, { pending = true } = {}) {
    const key = scopeKey({ accountId, conversationId });
    if (this.#pending.has(key) || this.#checking.has(key)) fail('CONTINUATION_BUSY');
    const entry = this.#entries.get(key);
    if (!entry) fail('MAPPING_NOT_FOUND');
    if ((entry.handle?.conversationId ?? null) !== geminiConversationId) fail('MAPPING_CHANGED');
    if (pending) {
      if (!canContinue(entry)) fail('CONTEXT_SYNC_REQUIRED');
      entry.catchUpPending = true;
    } else {
      delete entry.catchUpPending;
    }
    return this.getMapping({ accountId, conversationId });
  }
  markInitialization({ accountId, conversationId, geminiConversationId }, { pending = true } = {}) {
    const scope = { accountId, conversationId }, key = scopeKey(scope);
    if (this.#pending.has(key) || this.#checking.has(key)) fail('CONTINUATION_BUSY');
    const entry = this.#entries.get(key);
    if (!entry) fail('MAPPING_NOT_FOUND');
    if ((entry.handle?.conversationId ?? null) !== geminiConversationId) fail('MAPPING_CHANGED');
    if (pending) entry.initializePending = true;
    else delete entry.initializePending;
    return this.getMapping(scope);
  }
  contextCheck(scope) {
    const key = scopeKey(scope), entry = this.#entries.get(key);
    if (this.#pending.has(key) || this.#checking.has(key) || !canCheckRemote(entry)) return null;
    const check = { receipt: entry.receipt, expectedConvId: entry.handle.conversationId, bytes: Buffer.from(entry.handle.bytes) };
    this.#checking.set(key, check);
    return check;
  }
  finishContextCheck(scope, check, handle, recover = false) {
    const key = scopeKey(scope), entry = this.#entries.get(key);
    if (this.#checking.get(key) !== check) return false;
    this.#checking.delete(key);
    if (!canCheckRemote(entry) || this.#pending.has(key) || entry.receipt !== check.receipt
      || entry.handle?.conversationId !== check.expectedConvId || !entry.handle.bytes.equals(check.bytes)) return false;
    // Verify the diagnostic conversation without replacing the last
    // generation's handle or its recovery state with a check-only turn.
    if (!validHandle(handle) || handle.conversationId !== check.expectedConvId) return false;
    if (recover) {
      if (!entry.receipt || entry.status !== 'blocked' || entry.blockedReason !== 'request_failed'
        || entry.initializePending || !entry.prefixLength || !entry.prefixHashes.length) return false;
      entry.status = 'mapped';
      entry.verifiedRecovery = true;
      entry.blockedReason = null;
    }
    return true;
  }
  begin({ accountId, conversationId, model, thinking, hostContext, sectionUpdates = false }) {
    const key = scopeKey({ accountId, conversationId });
    if (this.#pending.has(key) || this.#checking.has(key)) fail('CONTINUATION_BUSY');
    if (!plain(hostContext) || !Array.isArray(hostContext.contents)) throw new TypeError('Invalid continuation context');
    const now = this.now(), prior = this.#entries.get(key);
    const { contents, ...context } = hostContext;
    const contextFieldHashes = fields(context), unsupportedMedia = media(hostContext);
    const initialize = prior?.initializePending === true;
    const prefixMatches = prior && !initialize && contents.length >= prior.prefixLength && matchesPrefix(contents, prior);
    const suffix = prefixMatches ? contents.slice(prior.prefixLength) : null;
    const ordinaryDelta = suffix && deltaSafe(suffix, prior.toolCalls);
    const hasHistoricalReply = suffix?.some(message => message.role === 'model'
      && message.parts?.some(part => part.text !== undefined || part.functionCall));
    const historicalGap = !ordinaryDelta && hasHistoricalReply === true && catchUpSafe(suffix, prior.toolCalls);
    if (prior && !initialize) {
      if (!canContinue(prior)) {
        fail(prior.blockedReason === 'unsupported_media' ? 'UNSUPPORTED_MEDIA_CONTINUATION' : 'CONTEXT_SYNC_REQUIRED');
      }
      if (unsupportedMedia) {
        this.#block(prior, 'unsupported_media'); fail('UNSUPPORTED_MEDIA_CONTINUATION');
      }
      const staged = prior.receipt && prior.prefixLength === prior.progress.syncedMessageCount;
      if ((!ordinaryDelta && !historicalGap) || (!suffix.length && !staged)) {
        this.#block(prior, 'history_changed');
        const contextBlockReason = contents.length < prior.prefixLength ? 'short_history'
          : !prefixMatches ? 'prefix_mismatch'
          : !ordinaryDelta && !historicalGap ? 'unmatched_tool_result' : 'empty_delta';
        throw Object.assign(new Error('CONTEXT_SYNC_REQUIRED'), {
          code: 'CONTEXT_SYNC_REQUIRED', status: 409, contextBlockReason,
          expectedHistoryMessages: prior.prefixLength, historyMessages: contents.length,
        });
      }
    }
    if (!prior && this.#entries.size >= this.maxEntries) fail('CONTINUATION_CAPACITY');
    const catchUp = prior?.catchUpPending || historicalGap;
    const mode = prior && !initialize ? 'continued' : 'full';
    const ticket = { mode, reason: initialize ? 'manual_sync' : catchUp ? 'account_catch_up' : prior ? 'matched_history' : 'first_request' };
    if (initialize) ticket.previousRemoteId = prior.handle?.conversationId ?? null;
    ticket.canStage = !unsupportedMedia;
    if (mode === 'continued') {
      ticket.continuation = { expectedConvId: prior.handle.conversationId, bytes: Buffer.from(prior.handle.bytes) };
      ticket.hasHistoricalGap = historicalGap;
      if (prior.toolCalls.length > 1) ticket.previousCallIds = prior.toolCalls.map(call => call.id);
      if (prior.verifiedRecovery) ticket.verifiedRecovery = true;
      ticket.stagedContext = Boolean(prior.receipt && prior.prefixLength === prior.progress.syncedMessageCount);
      ticket.deltaContext = {
        context: Object.fromEntries(Object.keys(context).filter(field => field === 'labels'
          || prior.contextFieldHashes[field] !== contextFieldHashes[field]).map(field => [field, copy(context[field])])),
        removedContextFields: Object.keys(prior.contextFieldHashes).filter(field => !Object.hasOwn(contextFieldHashes, field)),
        contents: copy(suffix),
      };
    }
    if (sectionUpdates && context.systemInstruction) {
      const previous = prior && this.#sectionIndexes.get(prior.contextFieldHashes);
      const unchanged = prior?.contextFieldHashes.systemInstruction === contextFieldHashes.systemInstruction;
      const next = unchanged && previous ? previous.index : sectionIndex(context.systemInstruction);
      if (next) this.#sectionIndexes.set(contextFieldHashes, { index: next, model, thinking });
      if (previous && !unchanged && mode === 'continued' && !ticket.verifiedRecovery
        && previous.model === model && previous.thinking === thinking) {
        ticket.systemSections = sectionDelta(previous.index, context.systemInstruction);
      }
    }
    const entry = prior ? { ...prior } : {
      accountId, conversationId, model: null, thinking: null, status: 'blocked', blockedReason: 'interrupted',
      syncPending: false, contextFieldHashes: {}, prefixLength: 0, prefixHashes: [], toolCalls: [], turns: 0,
      createdAt: now, lastUsedAt: now, handle: null, progress: this.#safeProgress(key),
    };
    entry.model = model ?? entry.model; entry.thinking = thinking ?? entry.thinking;
    delete entry.catchUpPending;
    delete entry.initializePending;
    this.#entries.set(key, entry);
    this.#pending.set(key, { ticket, entry, prior, contents: copy(contents), contextFieldHashes, media: unsupportedMedia });
    return ticket;
  }
  #safeProgress(key) {
    const progress = this.#progress.get(key);
    return progress ? Object.fromEntries(Object.keys(emptyProgress()).map(field => [field, progress[field]])) : emptyProgress();
  }
  #rememberProgress(key, entry) {
    this.#progress.set(key, { ...entry.progress, accountId: entry.accountId, conversationId: entry.conversationId });
    while (this.#progress.size > this.maxEntries) {
      const retired = [...this.#progress.keys()].find(item => !this.#entries.has(item));
      if (retired === undefined) break;
      this.#progress.delete(retired);
    }
  }
  // If persistence fails before delivery, the host never sees this assistant.
  // Keep the previous verified prefix, never an undelivered tool request.
  async commitAndFlush(ticket, result) {
    const pending = [...this.#pending.values()].find(item => item.ticket === ticket);
    if (!pending) return false;
    const { entry } = pending;
    const key = scopeKey(entry);
    const before = { ...entry };
    const retained = this.commit(ticket, result);
    try { await this.flush?.(); }
    catch (error) {
      if (this.#entries.get(key) === entry) {
        this.#block(before, 'request_failed');
        this.#entries.set(key, before);
        this.#rememberProgress(key, before);
      }
      throw error;
    }
    return retained;
  }
  commit(ticket, { handle, assistant, receipt, inlineReceipt }) {
    const found = [...this.#pending.entries()].find(([, pending]) => pending.ticket === ticket);
    if (!found) return false;
    const [key, pending] = found, { entry } = pending;
    this.#pending.delete(key);
    const staged = typeof receipt === 'string' && RECEIPT.test(receipt) && ticket.mode !== 'continued';
    const handleOK = validHandle(handle) && (!ticket.continuation || handle.conversationId === ticket.continuation.expectedConvId);
    if (inlineReceipt != null && (staged || ticket.mode !== 'full' || ticket.reason !== 'first_request'
      || typeof inlineReceipt !== 'string' || !RECEIPT.test(inlineReceipt) || !handleOK || pending.media || !pending.contents.length)) {
      this.#block(entry, 'invalid_handle'); return false;
    }
    if (staged && (!handleOK || pending.media || !pending.contents.length)) {
      this.#block(entry, 'invalid_handle'); return false;
    }
    if (!staged && (assistant?.role !== 'model' || !Array.isArray(assistant.parts) || !assistant.parts.length
      || assistant.parts.some(part => !plain(part)))) {
      this.#block(entry, 'invalid_assistant'); return false;
    }
    let calls, prefixHashes;
    try {
      calls = staged ? [] : offeredCalls(assistant);
      prefixHashes = staged ? [hash(pending.contents)]
        : [...new Set([hash([...pending.contents, assistant]), hash([...pending.contents, hostAnnotated(assistant)])])];
    } catch { this.#block(entry, 'invalid_assistant'); return false; }
    if (!calls) { this.#block(entry, 'invalid_assistant'); return false; }
    const now = this.now(), at = new Date(now).toISOString(), previous = entry.progress;
    entry.progress = {
      syncVersion: ticket.mode === 'continued' ? previous.syncVersion : Math.min(Number.MAX_SAFE_INTEGER, previous.syncVersion + 1),
      initializedAt: ticket.mode === 'continued' ? previous.initializedAt : at,
      lastSyncedAt: at, lastIncrementalAt: ticket.mode === 'continued' ? at : null,
      syncedMessageCount: pending.contents.length,
    };
    this.#rememberProgress(key, entry);
    if (handleOK) entry.handle = { conversationId: handle.conversationId, bytes: Buffer.from(handle.bytes) };
    entry.turns = Math.min(Number.MAX_SAFE_INTEGER, entry.turns + 1); entry.lastUsedAt = now;
    if (pending.media || !handleOK) {
      this.#block(entry, pending.media ? 'unsupported_media' : 'invalid_handle'); return false;
    }
    entry.contextFieldHashes = pending.contextFieldHashes;
    entry.prefixLength = pending.contents.length + (staged ? 0 : 1);
    entry.prefixHashes = prefixHashes;
    entry.semanticPrefixHash = semanticHistoryHash(staged ? pending.contents : [...pending.contents, assistant]);
    if (staged) entry.receipt = receipt;
    else if (inlineReceipt) entry.receipt = inlineReceipt;
    else if (ticket.mode !== 'continued') delete entry.receipt;
    delete entry.verifiedRecovery;
    entry.toolCalls = calls; entry.status = 'mapped'; entry.blockedReason = null;
    return true;
  }
  abort(ticket, { notSent = false, rejectedBeforeGeneration = false } = {}) {
    for (const [key, pending] of this.#pending) if (pending.ticket === ticket) {
      this.#pending.delete(key);
      if (!notSent && !rejectedBeforeGeneration) this.#block(pending.entry, 'request_failed');
      else if (pending.prior) this.#entries.set(key, pending.prior);
      else this.#entries.delete(key);
      return;
    }
  }
  getMapping({ accountId, conversationId, model, thinking }) {
    const key = scopeKey({ accountId, conversationId }), entry = this.#entries.get(key);
    const status = this.#pending.has(key) || this.#checking.has(key) ? 'busy' : entry?.status ?? 'unmapped';
    const canCheckContext = status !== 'busy' && canCheckRemote(entry);
    return { accountId, conversationId, model: model ?? entry?.model, thinking: thinking ?? entry?.thinking,
      status, geminiConversationId: entry?.handle?.conversationId ?? null,
      turns: entry?.turns ?? 0, expiresAt: null,
      ...(entry?.progress ?? this.#safeProgress(key)), syncPending: false,
      ...(entry?.initializePending ? { initializePending: true } : entry?.catchUpPending ? { catchUpPending: true } : {}),
      ...(status === 'blocked' ? { canRetry: canResumeCheckpoint(entry) } : {}),
      blockedReason: status === 'blocked' ? entry.blockedReason : null, requiresSync: status === 'blocked',
      ...(canCheckContext ? {
        canCheckContext: true,
        canAutoCheckContext: false,
        contextCheckKind: entry.receipt ? 'receipt' : 'connection',
      } : {}),
      ...(entry?.blockedReason === 'unsupported_media' ? { nonReusableReason: 'media', lastGeminiConversationId: entry.handle?.conversationId ?? null } : {}),
    };
  }
  revokePending() { for (const pending of [...this.#pending.values()]) this.abort(pending.ticket); }
  allowRetry({ accountId, conversationId } = {}) {
    const changed = [];
    for (const [key, entry] of this.#entries) {
      if ((accountId !== undefined && entry.accountId !== accountId)
        || (conversationId !== undefined && entry.conversationId !== conversationId)) continue;
      if (this.#pending.has(key) || this.#checking.has(key)) fail('CONTINUATION_BUSY');
      if (entry.status === 'blocked' && canResumeCheckpoint(entry)) {
        // Recheck the complete saved prefix and new tool results at the next send.
        // Explicit retry never advances the checkpoint or authorizes full context.
        changed.push([entry, entry.blockedReason]);
        entry.status = 'mapped'; entry.blockedReason = null;
      }
    }
    return () => {
      for (const [entry, reason] of changed) {
        entry.status = 'blocked'; entry.blockedReason = reason;
      }
    };
  }
  block({ accountId, conversationId } = {}, reason = 'request_failed') {
    if (!REASONS.has(reason)) throw new TypeError('Invalid continuation reason');
    for (const [key, entry] of this.#entries) if ((accountId === undefined || entry.accountId === accountId)
      && (conversationId === undefined || entry.conversationId === conversationId)) {
      this.#pending.delete(key); this.#block(entry, reason);
      this.#checking.delete(key);
    }
  }
  detachAccount(accountId, { keepMappings = true, previousIds = [] } = {}) {
    const ids = new Set([accountId, ...previousIds]);
    const affected = ([, entry]) => ids.has(entry.accountId);
    const entries = [...this.#entries].filter(affected);
    if (entries.some(([key]) => this.#pending.has(key) || this.#checking.has(key))) fail('CONTINUATION_BUSY');
    const progress = [...this.#progress].filter(affected);
    const clear = () => {
      for (const id of ids) this.invalidate({ accountId: id }, { forgetProgress: true });
    };
    clear();
    if (keepMappings) {
      // Current mappings take precedence over copies left by an older build.
      entries.sort(([,a], [,b]) => Number(b.accountId === accountId) - Number(a.accountId === accountId));
      for (const [, entry] of entries) {
        const saved = { ...entry, accountId };
        const key = scopeKey(saved);
        if (this.#entries.has(key)) continue;
        // A prior explicit reset must never spend quota after re-authorization.
        delete saved.initializePending;
        if (canContinue(saved)) saved.catchUpPending = true;
        this.#entries.set(key, saved);
        this.#rememberProgress(key, saved);
      }
    }
    return () => {
      clear();
      for (const [key, entry] of entries) this.#entries.set(key, entry);
      for (const [key, entry] of progress) this.#progress.set(key, entry);
    };
  }
  invalidate({ accountId, conversationId } = {}, { forgetProgress = false } = {}) {
    for (const collection of [this.#entries, ...(forgetProgress ? [this.#progress] : [])]) {
      for (const [key, entry] of collection) if ((accountId === undefined || entry.accountId === accountId)
        && (conversationId === undefined || entry.conversationId === conversationId)) {
        collection.delete(key); this.#pending.delete(key); this.#checking.delete(key);
      }
    }
  }
  exportState() {
    return { version: 2, records: [...this.#entries.entries()].map(([key, entry]) => ({
      ...copy({ ...entry, handle: null }),
      ...(this.#pending.has(key) ? { status: 'blocked', blockedReason: 'interrupted' } : {}),
      handle: entry.handle ? { conversationId: entry.handle.conversationId, bytes: entry.handle.bytes.toString('base64') } : null,
    })) };
  }
  clear() { this.#entries.clear(); this.#pending.clear(); this.#progress.clear(); this.#checking.clear(); }
}

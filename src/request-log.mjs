import { randomUUID } from 'node:crypto';
import { TOOL_JSON_REASONS } from '../vendor/gemini-app2api/src/tool-protocol.mjs';

const MAX_BYTES = 256 * 1024 * 1024, MAX_DURATION = 24 * 60 * 60 * 1000, MAX_COUNT = 1_000_000;
export const PUBLIC_CODES = new Set(`
  INVALID_REQUEST INVALID_CONVERSATION_ID INVALID_SELECTION INVALID_NATIVE_REQUEST
  CONVERSATION_ID_CONFLICT BINDING_REQUIRED HOST_BUSY HOST_STATUS_UNKNOWN
  HOST_RPC_FAILED HOST_CLOSING MODE_DISABLED ACCOUNT_LOCKED ACCOUNT_NOT_FOUND
  ACCOUNT_REAUTH_REQUIRED BACKEND_RETRY_REQUIRED BACKEND_FAILED REQUEST_ABORTED
  REQUEST_TOO_LARGE UNSUPPORTED_MEDIA TOO_MANY_IMAGES UNSUPPORTED_MODEL
  INVALID_THINKING_LEVEL INVALID_NATIVE_TOOLS UNSUPPORTED_TOOL_SCHEMA
  INVALID_NATIVE_RESPONSE UNDECLARED_TOOL INVALID_TOOL_ARGUMENTS
  INCOMPLETE_NATIVE_RESPONSE NATIVE_TURN_ABORTED NATIVE_TURN_FAILED
  INVALID_ACCOUNT_NOTE INVALID_LOGIN_HINT TOO_MANY_LOGINS LOGIN_NOT_FOUND
  LOGIN_ALREADY_USED INVALID_CALLBACK_URL INVALID_LOGIN_STATE LOGIN_START_FAILED
  LOGIN_FAILED ACCOUNT_ALREADY_EXISTS ACCOUNT_IDENTITY_MISMATCH
  IDENTITY_NOT_VERIFIED IDENTITY_LOOKUP_FAILED IDENTITY_AUTH_REJECTED
  LOGIN_DECLINED LOGIN_TIMEOUT LOGIN_ABORTED LOGIN_CANCELLED INVALID_CREDENTIAL
  CREDENTIAL_STORE_FAILED CREDENTIAL_STORE_INVALID SERVICE_CLOSED ACCOUNT_CHANGED
  QUOTA_REFRESH_FAILED QUOTA_THROTTLED METHOD_NOT_ALLOWED NOT_FOUND UNAUTHORIZED
  ORIGIN_FORBIDDEN INVALID_CONTENT_TYPE INTERNAL_ERROR HOST_ALREADY_RUNNING
  HOST_STORAGE_INVALID HOST_STORAGE_FAILED NATIVE_ENDPOINT_UNAVAILABLE
  HOST_RPC_CONFIG_INVALID HOST_RPC_TIMEOUT HOST_RPC_INVALID_RESPONSE
  HOST_RPC_RESPONSE_TOO_LARGE MODEL_DOWNGRADE_REJECTED NATIVE_TURN_TIMEOUT
  THINKING_MODE_MISMATCH INVALID_TOOL_JSON PROMPT_TOO_LARGE OAUTH_REFRESH_FAILED
  UNSUPPORTED_TOOL_CHOICE INVALID_ASSISTANT_MESSAGE TOOL_CHOICE_MISMATCH
  UNEXPECTED_PROVIDER_TOOL_CALL ADMIN_TOKEN_REQUIRED ADMIN_CONFIG_INVALID
  ADMIN_PRELOAD_UNAVAILABLE CONTINUATION_BUSY CONTINUATION_STALE_HANDLE
  MAPPING_SELECTION_CHANGED MAPPING_CHANGED MAPPING_NOT_FOUND
  CONTEXT_SYNC_REQUIRED UNSUPPORTED_MEDIA_CONTINUATION CONTINUATION_CAPACITY
  CONTEXT_CHECK_FAILED CONTEXT_CHECK_UNAVAILABLE
  CONTEXT_CHECKPOINT_LIMIT CONTINUATION_STORAGE_INVALID CONTINUATION_STORAGE_FAILED
  NATIVE_QUOTA_EXHAUSTED NATIVE_QUOTA_INSUFFICIENT NATIVE_RATE_LIMITED
  NATIVE_PERMISSION_OR_AUTH NATIVE_CREDENTIAL_REQUIRED NATIVE_AUTH_FAILED NATIVE_AUTH_REJECTED ACCOUNT_LOGIN_REQUIRED
  PROXY_RESOLUTION_FAILED PROXY_UNSUPPORTED NATIVE_UPSTREAM_UNAVAILABLE NATIVE_CONNECTION_FAILED NATIVE_STREAM_FAILED
  NATIVE_STREAM_RESET NATIVE_STREAM_CLOSED_EARLY NATIVE_HTTP_REJECTED
  NATIVE_INVALID_STATUS NATIVE_RECEIVE_LIMIT NATIVE_FRAME_REJECTED NATIVE_READER_BUSY
`.trim().split(/\s+/));
const bounded = (value, max, integer = true) => typeof value === 'number' && Number.isFinite(value)
  && (!integer || Number.isSafeInteger(value)) && value >= 0 && value <= max;
const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 256
  && !/[\u0000-\u001f\u007f]/.test(value);
const oneOf = values => value => values.includes(value);
const metricValidators = {
  connection: oneOf(['standard','new','reused']),
  mode: oneOf(['full', 'continued', 'resynced', 'context_check']),
  reason: oneOf(['first_request', 'matched_history', 'account_catch_up', 'manual_sync', 'no_host_session', 'receipt_check', 'connection_check']),
  contextSyncPromptBytes: value => bounded(value, MAX_BYTES),
  contextCheckPromptBytes: value => bounded(value, MAX_BYTES),
  receiptFailure: oneOf(['value', 'remote', 'checkpoint']),
  contextBlockReason: oneOf(['short_history', 'prefix_mismatch', 'unmatched_tool_result', 'empty_delta']),
  delivery: oneOf(['detached', 'reattached', 'written', 'undelivered']),
  expectedHistoryMessages: value => bounded(value, MAX_COUNT),
  fullPromptBytes: value => bounded(value, MAX_BYTES),
  sentPromptBytes: value => bounded(value, MAX_BYTES),
  hostBytes: value => bounded(value, MAX_BYTES),
  historyMessages: value => bounded(value, MAX_COUNT),
  newMessages: value => bounded(value, MAX_COUNT),
  historyImages: value => bounded(value, MAX_COUNT),
  newImages: value => bounded(value, MAX_COUNT),
  uploadedImageBytes: value => bounded(value, MAX_BYTES),
  actualWireBytes: value => bounded(value, MAX_BYTES),
  responseBytes: value => bounded(value, MAX_BYTES),
  firstResponseMs: value => bounded(value, MAX_DURATION, false),
  toolCalls: value => bounded(value, MAX_COUNT),
  providerAttempts: value => bounded(value, MAX_COUNT),
  remoteConversationId: identifier,
  observedMode: value => bounded(value, 64),
  observedThinking: value => bounded(value, 4),
  fallback: value => bounded(value, 1),
  downgradeReason: value => bounded(value, 0x7fffffff),
  identityFailure: oneOf(['mode_mismatch', 'attribution_mismatch', 'fallback', 'provider_reason', 'missing_identity']),
  attributionModel: oneOf(['gemini-neon', 'gemini-carbon', 'gemini-hydrogen', 'gemini-flash-lite', 'unknown']),
  wireEnded: value => typeof value === 'boolean',
  modelCompleted: value => typeof value === 'boolean',
  syncVersion: value => bounded(value, MAX_COUNT),
  code: value => typeof value === 'string' && value.length <= 80 && PUBLIC_CODES.has(value),
  causeCode: value => typeof value === 'string' && value.length <= 80 && PUBLIC_CODES.has(value),
  systemMode: oneOf(['sections','whole','omitted']),
  systemSavedBytes: value => bounded(value, MAX_BYTES),
  systemSentBytes: value => bounded(value, MAX_BYTES),
  deltaMessageBytes: value => bounded(value, MAX_BYTES),
  snapshotMode: oneOf(['inline','staged']),
  replyFormat: oneOf(['final','compact','legacy']),
  jsonRepair: oneOf(['attempted', 'succeeded']),
  jsonCursor: value => bounded(value, MAX_BYTES),
  jsonPayloadBytes: value => bounded(value, MAX_BYTES),
  jsonFraming: oneOf(['fenced', 'unframed']),
  toolProtocolReason: oneOf(TOOL_JSON_REASONS),
};

// Read only explicit own data properties. Never coerce objects or execute getters.
function own(value, key) {
  try {
    if (value === null || typeof value !== 'object') return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  } catch { return undefined; }
}
function applyMetrics(entry, patch) {
  for (const [key, valid] of Object.entries(metricValidators)) {
    const value = own(patch, key);
    if (value === null || valid(value)) entry[key] = value;
  }
}

/** Bounded process-local statistics only; no request or response content is retained. */
export class RequestLog {
  #entries = new Map();
  #sequence = 0;
  #now;
  #maxEntries;
  constructor({ now = Date.now, maxEntries = 100 } = {}) {
    if (typeof now !== 'function' || !bounded(maxEntries, 100) || maxEntries < 1) {
      throw new TypeError('Invalid request log options');
    }
    this.#now = now;
    this.#maxEntries = maxEntries;
  }
  #timestamp() {
    try {
      const value = this.#now();
      return bounded(value, 8_640_000_000_000_000) ? new Date(value).toISOString() : null;
    } catch { return null; }
  }
  start(input) {
    const id = randomUUID();
    const entry = Object.fromEntries(Object.keys(metricValidators).map(key => [key, null]));
    const accountId = own(input, 'accountId'), conversationId = own(input, 'conversationId');
    const model = own(input, 'model'), thinking = own(input, 'thinking');
    Object.assign(entry, {
      id, sequence: ++this.#sequence,
      accountId: identifier(accountId) ? accountId : null,
      conversationId: identifier(conversationId) ? conversationId : null,
      model: typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model) ? model : null,
      thinking: bounded(thinking, 4) ? thinking : null,
      status: 'running', startedAt: this.#timestamp(), completedAt: null, totalMs: null, providerAttempts: 0,
    });
    const hostBytes = own(input, 'hostBytes');
    if (bounded(hostBytes, MAX_BYTES)) entry.hostBytes = hostBytes;
    if (this.#entries.size >= this.#maxEntries) {
      const oldestFinished = [...this.#entries.values()].find(record => record.status !== 'running');
      this.#entries.delete(oldestFinished?.id ?? this.#entries.keys().next().value);
    }
    this.#entries.set(id, entry);
    return id;
  }
  update(id, patch) {
    const entry = this.#entries.get(id);
    if (entry?.status === 'running') applyMetrics(entry, patch);
  }
  finish(id, result) {
    const entry = this.#entries.get(id), status = own(result, 'status');
    if (!entry || entry.status !== 'running' || !['succeeded', 'failed', 'blocked'].includes(status)) return;
    applyMetrics(entry, result);
    entry.status = status;
    entry.completedAt = this.#timestamp();
    const elapsed = Date.parse(entry.completedAt) - Date.parse(entry.startedAt);
    if (bounded(elapsed, MAX_DURATION, false)) entry.totalMs = elapsed;
  }
  list(options = {}) {
    const accountId = own(options, 'accountId'), conversationId = own(options, 'conversationId');
    if (accountId !== undefined && !identifier(accountId) || conversationId !== undefined && !identifier(conversationId)) return [];
    const requested = own(options, 'limit');
    const limit = bounded(requested, Number.MAX_SAFE_INTEGER) ? Math.min(requested, 20) : 20;
    return [...this.#entries.values()].reverse()
      .filter(entry => (accountId === undefined || entry.accountId === accountId)
        && (conversationId === undefined || entry.conversationId === conversationId))
      .slice(0, limit).map(entry => ({ ...entry }));
  }
}

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRpc } from './rpc.mjs';
import { MODELS } from './gemini.mjs';
import { TOOL_JSON_REASONS } from '../vendor/gemini-app2api/src/tool-protocol.mjs';
import { createPersistentContinuationStore } from './session-persistence.mjs';
import { RequestLog } from './request-log.mjs';

const execFileAsync = promisify(execFile);
const CID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const METADATA_METHODS = new Set([
  'loadCodeAssist', 'fetchAvailableModels', 'fetchUserInfo', 'fetchAdminControls',
  'retrieveUserQuotaSummary', 'fetchUserFlowStatus',
]);
const GENERATION_METHODS = new Set(['generateContent', 'streamGenerateContent']);
export const fault = (code, status = 400) => Object.assign(new Error(code), { code, status });
const PUBLIC_CODES = new Set(`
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
  CONTINUATION_STORAGE_INVALID CONTINUATION_STORAGE_FAILED
  CONTEXT_CHECKPOINT_LIMIT
  CONTEXT_CHECK_FAILED CONTEXT_CHECK_UNAVAILABLE
`.trim().split(/\s+/));

export function publicError(error) {
  const code = PUBLIC_CODES.has(error?.code) ? error.code : 'INTERNAL_ERROR';
  const status = code === 'INTERNAL_ERROR' ? 500
    : Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
      ? error.status : 400;
  const messages = {
    HOST_BUSY: '宿主回合仍在执行，请等待完成或取消。',
    HOST_STATUS_UNKNOWN: '无法确认宿主空闲，请稍后重试。',
    BINDING_REQUIRED: '请先为当前会话选择账号和模型。',
    BACKEND_RETRY_REQUIRED: '上次请求失败，自动重试已暂停。请在 Gemini Bridge for Antigravity 面板点击“允许重试”，再回到对话框继续。',
    NATIVE_TURN_TIMEOUT: 'Gemini 请求超时，未收到完整回复。请在 Gemini Bridge for Antigravity 面板检查状态。',
    CONTINUATION_STALE_HANDLE: 'Gemini 会话续接已失效，已停止发送。请手动同步上下文或取消映射，不会自动全量初始化。',
    CONTINUATION_BUSY: '同一会话的 Gemini 请求仍在执行，请等待完成。',
    CONTEXT_SYNC_REQUIRED: '当前会话无法确认安全续接，未发送任何全量上下文。请手动同步上下文或取消映射。',
    CONTEXT_CHECK_FAILED: '未能核对远端上下文回执。请检查远端上下文或手动重新同步。',
    CONTEXT_CHECK_UNAVAILABLE: '当前映射没有可用于核对的远端回执。',
    UNSUPPORTED_MEDIA_CONTINUATION: '当前媒体无法确认续接，未自动重新初始化。请手动同步上下文。',
    CONTINUATION_CAPACITY: '本地会话映射容量已满，已停止新建，不会自动丢弃已有映射。',
    CONTINUATION_STORAGE_INVALID: '本地会话映射记录无法校验，已停止，未自动重新初始化。',
    CONTINUATION_STORAGE_FAILED: '本地会话映射保存失败，已停止发送。请检查本机存储后重试。',
    UNAUTHORIZED: '管理请求未通过认证。',
    MAPPING_SELECTION_CHANGED: '账号或模型配置已改变，请刷新当前映射后重试。',
    MAPPING_CHANGED: '当前 Gemini 会话映射已改变，请刷新后重试。',
    MAPPING_NOT_FOUND: '当前没有可重建的 Gemini 会话映射。',
  };
  const causeCode = code === 'BACKEND_RETRY_REQUIRED' && PUBLIC_CODES.has(error?.causeCode)
    && error.causeCode !== 'BACKEND_RETRY_REQUIRED' ? error.causeCode : undefined;
  const toolProtocolReason = (code === 'INVALID_TOOL_JSON' || causeCode === 'INVALID_TOOL_JSON')
    && TOOL_JSON_REASONS.includes(error?.toolProtocolReason) ? error.toolProtocolReason : undefined;
  return {
    status,
    body: { error: { code, message: messages[code] ?? '操作未完成，请检查状态后重试。',
      ...(causeCode ? { causeCode } : {}),
      ...(toolProtocolReason ? { toolProtocolReason } : {}) } },
  };
}

export function json(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(value));
}

function safeSession(value) {
  if (!value || !['full', 'continued', 'resynced'].includes(value.mode)
    || !Number.isSafeInteger(value.fullBytes) || value.fullBytes < 0 || value.fullBytes > 4 * 1024 * 1024
    || !Number.isSafeInteger(value.wireBytes) || value.wireBytes < 0 || value.wireBytes > 4 * 1024 * 1024) return undefined;
  const reason = ['first_request', 'expired', 'context_changed', 'history_changed', 'media',
    'matched_history', 'no_host_session', 'manual_sync'].includes(value.reason) ? value.reason : 'first_request';
  return { mode: value.mode, reason, reusable: value.reusable === true,
    fullBytes: value.fullBytes, wireBytes: value.wireBytes };
}

const safeIso = value => typeof value === 'string' && value.length <= 32
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value ? value : null;
const safeCount = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
function safeMapping({ accountId, conversationId, model, thinking }, value) {
  const remoteId = typeof value?.geminiConversationId === 'string' && value.geminiConversationId.length > 0
    && value.geminiConversationId.length <= 256 ? value.geminiConversationId : null;
  const status = value?.status === 'busy' ? 'busy'
    : value?.status === 'blocked' ? 'blocked'
    : value?.status === 'mapped' && remoteId !== null ? 'mapped' : 'unmapped';
  const live = status !== 'unmapped';
  const expiresAt = live ? safeIso(value?.expiresAt) : null;
  const mediaProgress = value?.nonReusableReason === 'media' && safeCount(value?.syncVersion) > 0
    && safeIso(value?.lastSyncedAt) !== null;
  const lastRemoteId = typeof value?.lastGeminiConversationId === 'string'
    && value.lastGeminiConversationId.length > 0 && value.lastGeminiConversationId.length <= 256
    ? value.lastGeminiConversationId : null;
  return { accountId, conversationId, model, thinking, status,
    geminiConversationId: live ? remoteId : null,
    turns: live ? safeCount(value?.turns) : 0, expiresAt,
    syncVersion: safeCount(value?.syncVersion),
    initializedAt: safeIso(value?.initializedAt), lastSyncedAt: safeIso(value?.lastSyncedAt),
    lastIncrementalAt: safeIso(value?.lastIncrementalAt), syncedMessageCount: safeCount(value?.syncedMessageCount),
    syncPending: live && remoteId !== null && value?.syncPending === true,
    ...(status === 'blocked' ? {
      requiresSync: true,
      blockedReason: ['history_changed', 'request_failed', 'invalid_handle', 'unsupported_media', 'interrupted', 'invalid_assistant', 'context_check_failed']
        .includes(value?.blockedReason) ? value.blockedReason : 'request_failed',
      syncPending: value?.syncPending === true,
    } : {}),
    ...(value?.canCheckContext === true ? { canCheckContext: true, canAutoCheckContext: value.canAutoCheckContext === true } : {}),
    ...(mediaProgress ? { nonReusableReason: 'media', lastGeminiConversationId: lastRemoteId } : {}) };
}

export async function readJson(req, max = 65536) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw fault('INVALID_CONTENT_TYPE', 415);
  }
  const length = req.headers['content-length'];
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > max)) {
    throw fault('REQUEST_TOO_LARGE', 413);
  }
  let size = 0;
  const parts = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw fault('REQUEST_TOO_LARGE', 413);
    parts.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error();
    return body;
  } catch { throw fault('INVALID_REQUEST'); }
}

export function validateNativeUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:'
      || !/^(?:daily-)?cloudcode-pa\.googleapis\.com$/.test(url.hostname)
      || url.username || url.password || url.port || url.pathname !== '/'
      || url.search || url.hash) throw Error();
    return url.origin;
  } catch { throw fault('NATIVE_ENDPOINT_UNAVAILABLE', 503); }
}

async function parentCommand(parentPid, platform, runCommand) {
  const options = { maxBuffer: 262144, timeout: 3000 };
  if (platform === 'win32') {
    const powershell = path.win32.join(process.env.SystemRoot || 'C:\\Windows',
      'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const visited = new Set();
    let pid = parentPid;
    // agy-node.cmd can appear between the Sidecar and its owning language server.
    // Follow only the actual chain through known command wrappers.
    for (let depth = 0; depth < 4; depth++) {
      if (!Number.isSafeInteger(pid) || pid < 1 || visited.has(pid)) break;
      visited.add(pid);
      const query = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction Stop | Select-Object Name,ParentProcessId,CommandLine | ConvertTo-Json -Compress`;
      const { stdout } = await runCommand(powershell,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', query],
        { ...options, windowsHide: true, timeout: 15000 });
      const processInfo = JSON.parse(stdout.trim());
      const name = processInfo?.Name;
      if (typeof name !== 'string') break;
      if (/^language_server(?:_windows_(?:x64|arm64))?\.exe$/i.test(name)) return processInfo.CommandLine;
      if (name.toLowerCase() !== 'cmd.exe') break;
      pid = processInfo.ParentProcessId;
    }
    throw Error();
  }
  const { stdout } = await runCommand('ps', ['-p', String(parentPid), '-o', 'command='], options);
  return stdout;
}

export async function discoverNativeUrl({
  parentPid = process.ppid, readParentCommand, platform = process.platform, runCommand = execFileAsync,
} = {}) {
  try {
    if (!Number.isSafeInteger(parentPid) || parentPid < 1) throw Error();
    const command = readParentCommand ? await readParentCommand(parentPid)
      : await parentCommand(parentPid, platform, runCommand);
    const match = command.match(/(?:^|\s)(?:"--cloud_code_endpoint=([^"\s]+)"|--cloud_code_endpoint(?:=|\s+)(?:"([^"\s]+)"|'([^'\s]+)'|([^\s"']+)))(?=\s|$)/);
    return validateNativeUrl(match?.slice(1).find(value => value !== undefined));
  } catch { throw fault('NATIVE_ENDPOINT_UNAVAILABLE', 503); }
}

async function atomicWrite(file, value) {
  const temporary = file + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, file);
  } catch {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw fault('HOST_STORAGE_FAILED', 500);
  }
}

async function ownerLock(dataDir) {
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  await fs.chmod(dataDir, 0o700);
  const file = path.join(dataDir, 'owner.lock');
  const nonce = randomBytes(24).toString('hex');
  const ownRecord = JSON.stringify({ pid: process.pid, nonce });
  const isAlive = pid => {
    try { process.kill(pid, 0); return true; }
    catch (error) { return error.code !== 'ESRCH'; }
  };
  async function readOwner(target) {
    const raw = await fs.readFile(target, 'utf8');
    let record;
    try {
      record = JSON.parse(raw);
      if (!Number.isInteger(record.pid) || record.pid < 1 || typeof record.nonce !== 'string') throw Error();
    } catch { throw fault('HOST_STORAGE_INVALID', 500); }
    return { raw, record };
  }
  async function releaseRecords(records) {
    for (const record of records) {
      try {
        if (await fs.readFile(record.file, 'utf8') === record.raw) await fs.unlink(record.file);
      } catch { /* A changed lock belongs to someone else. */ }
    }
  }
  async function recoveryGuard() {
    const guard = path.join(dataDir, 'owner-recovery.lock');
    try {
      await fs.writeFile(guard, ownRecord, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      // A crash in this short recovery critical section requires manual guard
      // cleanup after confirming both PIDs are dead. Never race its removal.
      if (error.code === 'EEXIST') throw fault('HOST_ALREADY_RUNNING', 409);
      throw fault('HOST_STORAGE_FAILED', 500);
    }
    return () => releaseRecords([{ file: guard, raw: ownRecord }]);
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fs.writeFile(file, ownRecord, { flag: 'wx', mode: 0o600 });
      return async () => {
        try {
          const value = JSON.parse(await fs.readFile(file, 'utf8'));
          if (value.pid === process.pid && value.nonce === nonce) await fs.unlink(file);
        } catch { /* Another owner must never have its lock removed. */ }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw fault('HOST_STORAGE_FAILED', 500);
    }
    let owner;
    try {
      owner = await readOwner(file);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (isAlive(owner.record.pid)) throw fault('HOST_ALREADY_RUNNING', 409);
    const releaseRecovery = await recoveryGuard();
    try {
      let current;
      try { current = await readOwner(file); }
      catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (current.raw !== owner.raw) continue;
      if (isAlive(current.record.pid)) throw fault('HOST_ALREADY_RUNNING', 409);
      await fs.unlink(file);
      // Keep the recovery claim through acquisition. A fresh starter may win
      // this wx; it must never have its new live owner file removed.
      try {
        await fs.writeFile(file, ownRecord, { flag: 'wx', mode: 0o600 });
        return () => releaseRecords([{ file, raw: ownRecord }]);
      } catch (error) {
        if (error.code !== 'EEXIST') throw fault('HOST_STORAGE_FAILED', 500);
      }
    } finally { await releaseRecovery(); }
  }
  throw fault('HOST_ALREADY_RUNNING', 409);
}

const PUBLIC_ACCOUNT_FIELDS = [
  'id', 'subject', 'email', 'emailVerified', 'name', 'note', 'status', 'createdAt',
  'updatedAt', 'storageProtection', 'quota', 'subscription',
];
const safeAccount = account => Object.fromEntries(PUBLIC_ACCOUNT_FIELDS
  .filter(key => account[key] !== undefined).map(key => [key, account[key]]));
function cidValue(value) {
  if (typeof value !== 'string' || !CID.test(value)) throw fault('INVALID_CONVERSATION_ID');
  return value.toLowerCase();
}

/** Dependencies may be services or factories; factories run only after the owner lock. */
export async function createHost({
  dataDir, accounts, gemini, models = MODELS, rpc = createRpc(), nativeUrl,
  fetchImpl = fetch, timeoutMs = 180000, now = Date.now, readParentCommand,
} = {}) {
  if (typeof dataDir !== 'string' || !accounts || !gemini) {
    throw fault('HOST_STORAGE_INVALID', 500);
  }
  const unlock = await ownerLock(dataDir);
  let proxy;
  try {
    nativeUrl = validateNativeUrl(nativeUrl ?? await discoverNativeUrl({ readParentCommand }));
    if (typeof accounts === 'function') accounts = await accounts({ dataDir });
    if (typeof gemini === 'function') {
      gemini = await gemini({ getAccessToken: accounts.getAccessToken, timeoutMs,
        continuationStore: await createPersistentContinuationStore({ dataDir }) });
    }
    const file = path.join(dataDir, 'host-state.json');
    let persisted = {};
    try {
      persisted = JSON.parse(await fs.readFile(file, 'utf8'));
      if (persisted.version !== 1 || !persisted.bindings
        || typeof persisted.bindings !== 'object' || Array.isArray(persisted.bindings)) throw Error();
    } catch (error) {
      if (error.code !== 'ENOENT') throw fault('HOST_STORAGE_INVALID', 500);
    }
    const bindings = new Map(), owned = new Set(), active = new Map();
    const circuits = new Set(), replies = new Map(), errors = new Map();
    const requestLog = new RequestLog({ now });
    const locks = new Map(), loginAccounts = new Map();
    let defaultBinding = null, enabled = false, closing = false, closePromise;
    let restoreStatus = 'pending', tail = Promise.resolve();
    const modelIds = new Set(models.map(model => model.id));
    function selection(input) {
      if (!input || typeof input.accountId !== 'string' || !CID.test(input.accountId)
        || !modelIds.has(input.model) || ![0, 1, 2, 4].includes(input.thinking)) {
        throw fault('INVALID_SELECTION');
      }
      return { accountId: input.accountId, model: input.model, thinking: input.thinking };
    }
    for (const [cid, binding] of Object.entries(persisted.bindings ?? {})) {
      cidValue(cid);
      const parsed = selection(binding);
      if (!Number.isSafeInteger(binding.revision) || binding.revision < 1) {
        throw fault('HOST_STORAGE_INVALID', 500);
      }
      bindings.set(cid, { ...parsed, revision: binding.revision });
    }
    if (persisted.defaultBinding) {
      const parsed = selection(persisted.defaultBinding);
      const revision = Number.isSafeInteger(persisted.defaultBinding.revision) && persisted.defaultBinding.revision >= 1
        ? persisted.defaultBinding.revision : 1;
      defaultBinding = { ...parsed, revision };
    } else if (bindings.size) {
      defaultBinding = [...bindings.values()].sort((a, b) => b.revision - a.revision)[0];
    }
    bindings.clear();
    const persist = () => atomicWrite(file, {
      version: 1, nativeUrl, defaultBinding, bindings: {}, restoreStatus,
    });
    function ensureOpen() {
      if (closing) throw fault('HOST_CLOSING', 503);
    }
    function serialize(operation) {
      const result = tail.then(() => { ensureOpen(); return operation(); });
      tail = result.catch(() => {});
      return result;
    }
    async function invoke(method, ...args) {
      try { return await rpc[method](...args); }
      catch { throw fault('HOST_RPC_FAILED', 503); }
    }
    async function status(cid) {
      try {
        const value = await rpc.getStatus(cid);
        if (![1, 2, 3, 4].includes(value)) return 'unknown';
        if (value === 1) {
          if (!active.get(cid)) owned.delete(cid);
          return 'idle';
        }
        return 'busy';
      } catch { return 'unknown'; }
    }
    async function idle(cid) {
      if (active.get(cid)) throw fault('HOST_BUSY', 409);
      const current = await status(cid);
      if (current !== 'idle') {
        throw fault(current === 'busy' ? 'HOST_BUSY' : 'HOST_STATUS_UNKNOWN', 409);
      }
    }
    async function loadedSummaries() {
      let visible;
      try {
        visible = await rpc.list();
        if (!Array.isArray(visible)) throw Error();
      } catch { throw fault('HOST_STATUS_UNKNOWN', 409); }
      return visible.map(summary => ({
        ...summary, conversationId: cidValue(summary.conversationId),
      }));
    }
    function summaryIdle(summary) {
      if (summary.notFullyIdle || [2, 3, 4].includes(summary.status)) throw fault('HOST_BUSY', 409);
      if (summary.status !== 1) throw fault('HOST_STATUS_UNKNOWN', 409);
    }
    async function allIdle(currentCid = null) {
      const visible = await loadedSummaries();
      // Persisted selections are not ownership of a currently loaded host turn.
      const ids = new Set([...owned, ...active.keys()]);
      if (currentCid) ids.add(currentCid);
      for (const summary of visible) {
        ids.add(summary.conversationId);
        summaryIdle(summary);
      }
      for (const id of ids) await idle(id);
    }
    async function account(id, requireReady = true) {
      const found = (await accounts.list()).find(value => value.id === id);
      if (!found) throw fault('ACCOUNT_NOT_FOUND', 404);
      if (requireReady && found.status !== 'ready') throw fault('ACCOUNT_REAUTH_REQUIRED', 409);
      return found;
    }
    async function unlockLogins() {
      for (const [loginId, id] of loginAccounts) {
        try {
          const current = await accounts.loginStatus(loginId);
          if (!['pending', 'processing'].includes(current?.status)) {
            loginAccounts.delete(loginId);
            if (locks.get(id) === loginId) locks.delete(id);
          }
        } catch { /* Keep the account locked while the flow state is unknown. */ }
      }
    }
    async function checkUnlocked(id) {
      await unlockLogins();
      if (locks.has(id)) throw fault('ACCOUNT_LOCKED', 409);
    }
    async function referencesIdle(id) {
      if (defaultBinding?.accountId !== id && !owned.size && !active.size) return;
      await allIdle();
    }
    async function globalStatus() {
      if (active.size > 0) return 'busy';
      try {
        const visible = await loadedSummaries();
        for (const summary of visible) {
          if (summary.notFullyIdle || [2, 3, 4].includes(summary.status)) return 'busy';
          if (summary.status !== 1) return 'unknown';
        }
        return 'idle';
      } catch { return 'unknown'; }
    }
    function latestEntry(map, preferredCid) {
      if (preferredCid && map.has(preferredCid)) return map.get(preferredCid);
      let latest = null;
      for (const entry of map.values()) {
        if (!latest || String(entry.at ?? '') >= String(latest.at ?? '')) latest = entry;
      }
      return latest;
    }
    async function state({ conversationId = null } = {}) {
      ensureOpen();
      if (conversationId !== null) conversationId = cidValue(conversationId);
      await unlockLogins();
      const current = conversationId ? await status(conversationId) : await globalStatus();
      const accountRows = (await accounts.list()).map(safeAccount), binding = defaultBinding;
      const mapping = binding && conversationId ? safeMapping({ ...binding, conversationId },
        gemini.getMapping?.({ accountId: binding.accountId, conversationId,
          model: binding.model, thinking: binding.thinking })) : null;
      if (mapping && active.has(conversationId)) mapping.status = 'busy';
      const request = active.get(conversationId);
      return {
        enabled, closing, conversationId,
        binding,
        defaultBinding: binding, accounts: accountRows, models, mapping,
        request: request ? { status: 'running', startedAt: request.startedAt, model: request.binding.model }
          : { status: 'idle', startedAt: null, model: null },
        host: {
          status: current,
          canSwitch: current === 'idle' && active.size === 0
            && !locks.has(defaultBinding?.accountId),
          restoreStatus,
        },
        lastReply: latestEntry(replies, conversationId),
        lastError: latestEntry(errors, conversationId),
        circuitCount: circuits.size,
        requestLog: binding && conversationId
          ? requestLog.list({ accountId: binding.accountId, conversationId }) : [],
      };
    }

    // Recover a previous dead proxy route before an enable is possible. Startup is OFF.
    await invoke('setEndpoint', nativeUrl);
    restoreStatus = 'restored';
    await persist();
    const capability = '/' + randomBytes(24).toString('hex');
    proxy = http.createServer(async (req, res) => {
      let cid, controller, requestId, started = false, disconnected = false;
      const abort = () => { disconnected = true; controller?.abort(); };
      const assertConnected = () => {
        if (disconnected || req.aborted || res.destroyed) throw fault('REQUEST_ABORTED', 499);
      };
      req.on('aborted', abort);
      res.on('close', () => { if (!res.writableEnded) abort(); });
      try {
        ensureOpen();
        const url = new URL(req.url, 'http://127.0.0.1');
        if (!url.pathname.startsWith(capability + '/')) throw fault('NOT_FOUND', 404);
        if (req.method !== 'POST') throw fault('METHOD_NOT_ALLOWED', 405);
        const route = url.pathname.slice(capability.length).match(/^\/v1internal:([A-Za-z]+)$/)?.[1];
        if (!GENERATION_METHODS.has(route) && !METADATA_METHODS.has(route)) throw fault('NOT_FOUND', 404);
        const body = await readJson(req, 4 * 1024 * 1024);
        if (METADATA_METHODS.has(route)) {
          const headers = {};
          for (const name of ['authorization', 'content-type', 'x-goog-api-client', 'x-goog-user-project', 'user-agent']) {
            if (typeof req.headers[name] === 'string') headers[name] = req.headers[name];
          }
          let response;
          try {
            response = await fetchImpl(nativeUrl + '/v1internal:' + route + url.search, {
              method: 'POST', headers, body: JSON.stringify(body), redirect: 'error',
              signal: AbortSignal.timeout(20000),
            });
          } catch { throw fault('BACKEND_FAILED', 502); }
          const chunks = [];
          let size = 0;
          for await (const chunk of response.body ?? []) {
            size += chunk.length;
            if (size > 4 * 1024 * 1024) throw fault('BACKEND_FAILED', 502);
            chunks.push(chunk);
          }
          res.writeHead(response.status, {
            'content-type': response.headers.get('content-type') ?? 'application/json',
            'cache-control': 'no-store',
          });
          res.end(Buffer.concat(chunks));
          return;
        }
        cid = cidValue(body.request?.labels?.cascade_id);
        const candidates = [body.labels?.cascade_id, body.request?.conversationId, body.conversationId]
          .filter(value => value !== undefined);
        if (candidates.some(value => typeof value !== 'string' || value.toLowerCase() !== cid)) {
          throw fault('CONVERSATION_ID_CONFLICT');
        }
        let binding;
        // The route switch, selection and beginning of a generation share this queue.
        // Provider I/O runs outside the queue, under an immutable per-CID binding.
        await serialize(async () => {
          assertConnected();
          if (!enabled) throw fault('MODE_DISABLED', 409);
          binding = defaultBinding;
          if (!binding) throw fault('BINDING_REQUIRED', 409);
          requestId = requestLog.start({ ...binding, conversationId: cid, hostBytes: Buffer.byteLength(JSON.stringify(body.request)) });
          if (circuits.has(cid)) throw Object.assign(fault('BACKEND_RETRY_REQUIRED', 409), {
            causeCode: errors.get(cid)?.code,
            toolProtocolReason: errors.get(cid)?.toolProtocolReason,
          });
          await checkUnlocked(binding.accountId);
          await account(binding.accountId);
          ensureOpen();
          assertConnected();
          if (active.get(cid)) throw fault('HOST_BUSY', 409);
          controller = new AbortController();
          active.set(cid, { controller, binding, startedAt: new Date(now()).toISOString() });
          owned.add(cid);
          started = true;
        });
        let result;
        try {
          assertConnected();
          result = await gemini.generate(binding.accountId, body.request, {
            model: binding.model, thinking: binding.thinking, conversationId: cid,
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]),
            onRequestMetrics: metrics => requestLog.update(requestId, metrics),
          });
          if (controller.signal.aborted) throw fault('REQUEST_ABORTED', 499);
        } catch (error) {
          const code = PUBLIC_CODES.has(error?.code) ? error.code
            : controller.signal.aborted ? 'REQUEST_ABORTED' : 'BACKEND_FAILED';
          const mapping = gemini.getMapping?.({ ...binding, conversationId: cid });
          // A stopped host invocation may attempt a new turn from a verified
          // receipt. Ordinary backend failures still require explicit retry.
          if (!(controller.signal.aborted && mapping?.canAutoCheckContext)) circuits.add(cid);
          else circuits.delete(cid);
          const reason = error?.nativeEvidence?.toolProtocolReason;
          errors.set(cid, { code, at: new Date(now()).toISOString(), conversationId: cid,
            ...(TOOL_JSON_REASONS.includes(reason) ? { toolProtocolReason: reason } : {}) });
          throw Object.assign(fault(code, controller.signal.aborted ? 499 : 502), { toolProtocolReason: reason });
        }
        const toolNames = (result.response?.candidates ?? [])
          .flatMap(candidate => (candidate.content?.parts ?? [])
            .filter(part => part.functionCall).map(part => part.functionCall.name))
          .filter(name => typeof name === 'string' && /^[A-Za-z0-9_.:/-]{1,200}$/.test(name));
        replies.set(cid, {
          source: 'gemini', accountId: binding.accountId, model: result.model,
          at: new Date(now()).toISOString(), toolNames, conversationId: cid,
          ...(safeSession(result.session) ? { session: safeSession(result.session) } : {}),
        });
        requestLog.finish(requestId, { status: 'succeeded', toolCalls: toolNames.length });
        circuits.delete(cid);
        errors.delete(cid);
        const envelope = { response: result.response, traceId: '', metadata: {} };
        if (route === 'streamGenerateContent') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
          res.end('data: ' + JSON.stringify(envelope) + '\n\n');
        } else json(res, 200, envelope);
      } catch (error) {
        requestLog.finish(requestId, {
          status: ['BACKEND_RETRY_REQUIRED', 'CONTEXT_SYNC_REQUIRED', 'UNSUPPORTED_MEDIA_CONTINUATION',
            'CONTINUATION_CAPACITY', 'CONTEXT_CHECKPOINT_LIMIT', 'HOST_BUSY'].includes(error?.code) ? 'blocked' : 'failed',
          code: PUBLIC_CODES.has(error?.code) ? error.code : 'INTERNAL_ERROR',
          toolProtocolReason: errors.get(cid)?.toolProtocolReason,
        });
        const safe = publicError(error);
        if (!res.headersSent && !res.destroyed) json(res, safe.status, safe.body);
        else if (!res.destroyed) res.end();
      } finally {
        req.removeListener('aborted', abort);
        if (started) active.delete(cid);
      }
    });
    proxy.requestTimeout = 190000;
    proxy.headersTimeout = 10000;
    await new Promise((resolve, reject) => {
      proxy.once('error', reject);
      proxy.listen(0, '127.0.0.1', resolve);
    });
    const proxyUrl = 'http://127.0.0.1:' + proxy.address().port + capability;

    async function changeMapping(input, operation) {
      const conversationId = cidValue(input?.conversationId), expected = selection(input);
      const geminiConversationId = input.geminiConversationId;
      if (geminiConversationId !== null && (typeof geminiConversationId !== 'string' || !geminiConversationId.length
        || geminiConversationId.length > 256)) throw fault('INVALID_REQUEST');
      await serialize(async () => {
        if (!defaultBinding || Object.keys(expected).some(key => defaultBinding[key] !== expected[key])) {
          throw fault('MAPPING_SELECTION_CHANGED', 409);
        }
        await checkUnlocked(expected.accountId);
        await account(expected.accountId);
        for (const summary of await loadedSummaries()) {
          if (summary.conversationId === conversationId) summaryIdle(summary);
        }
        await idle(conversationId);
        ensureOpen();
        const query = { ...expected, conversationId }, mapping = gemini.getMapping?.(query);
        if (mapping?.status === 'busy') throw fault('HOST_BUSY', 409);
        if (!['mapped', 'blocked'].includes(mapping?.status)) throw fault('MAPPING_NOT_FOUND', 409);
        if (mapping.geminiConversationId !== geminiConversationId) throw fault('MAPPING_CHANGED', 409);
        if (operation === 'check') {
          if (mapping.canCheckContext !== true || typeof gemini.checkContext !== 'function') {
            throw fault('CONTEXT_CHECK_UNAVAILABLE', 409);
          }
          const requestId = requestLog.start(query);
          const controller = new AbortController();
          active.set(conversationId, { controller, binding: defaultBinding, contextCheck: true, startedAt: new Date(now()).toISOString() });
          try {
            await gemini.checkContext({ ...query, signal: controller.signal,
              onRequestMetrics: metrics => requestLog.update(requestId, metrics) });
            requestLog.finish(requestId, { status: 'succeeded', toolCalls: 0 });
          } catch (error) {
            requestLog.finish(requestId, { status: 'failed', code: error?.code });
            circuits.add(conversationId);
            errors.set(conversationId, { code: 'CONTEXT_CHECK_FAILED', at: new Date(now()).toISOString(), conversationId });
            throw error;
          } finally { active.delete(conversationId); }
        } else if (operation === 'sync') {
          if (typeof gemini.requestContextSync !== 'function') throw fault('MAPPING_NOT_FOUND', 409);
          gemini.requestContextSync({ ...query, geminiConversationId });
        } else gemini.clearContinuations?.(query);
        await gemini.flushContinuations?.();
        circuits.delete(conversationId);
        errors.delete(conversationId);
      });
      return state({ conversationId });
    }

    return Object.freeze({
      proxyUrl, state,
      async mode({ enabled: next, conversationId = null }) {
        if (conversationId !== null) conversationId = cidValue(conversationId);
        if (typeof next !== 'boolean') throw fault('INVALID_REQUEST');
        await serialize(async () => {
          if (next === enabled) return;
          if (next) {
            const binding = defaultBinding;
            if (!binding) throw fault('BINDING_REQUIRED', 409);
            await checkUnlocked(binding.accountId);
            await account(binding.accountId);
            await accounts.getAccessToken(binding.accountId);
          }
          await allIdle(conversationId);
          gemini.revokePendingContinuations?.();
          await invoke('setEndpoint', next ? proxyUrl : nativeUrl);
          enabled = next;
          restoreStatus = next ? 'routed' : 'restored';
          await persist();
        });
        return state({ conversationId });
      },
      async select(input) {
        const conversationId = input.conversationId != null ? cidValue(input.conversationId) : null;
        const binding = selection(input);
        await serialize(async () => {
          await checkUnlocked(binding.accountId);
          await account(binding.accountId);
          await accounts.getAccessToken(binding.accountId);
          // Token refresh can await network I/O. Recheck host idle after it completes.
          await allIdle(conversationId);
          gemini.revokePendingContinuations?.();
          const previous = defaultBinding;
          defaultBinding = { ...binding, revision: (previous?.revision ?? 0) + 1 };
          bindings.clear();
          try { await persist(); }
          catch (error) {
            defaultBinding = previous;
            throw error;
          }
        });
        return state({ conversationId });
      },
      async setDefault(input) {
        const binding = selection(input);
        await serialize(async () => {
          await checkUnlocked(binding.accountId);
          await account(binding.accountId);
          gemini.revokePendingContinuations?.();
          const previous = defaultBinding;
          defaultBinding = { ...binding, revision: (previous?.revision ?? 0) + 1 };
          try { await persist(); }
          catch (error) { defaultBinding = previous; throw error; }
        });
        return state({ conversationId: input.conversationId ?? null });
      },
      async resetMapping(input) { return changeMapping(input, 'reset'); },
      async syncContext(input) { return changeMapping(input, 'sync'); },
      async checkContext(input) { return changeMapping(input, 'check'); },
      async retry({ conversationId = null } = {}) {
        if (conversationId !== null) conversationId = cidValue(conversationId);
        await serialize(async () => {
          if (!defaultBinding && !circuits.size) throw fault('BINDING_REQUIRED', 409);
          const checkIds = new Set(active.keys());
          if (conversationId) checkIds.add(conversationId);
          for (const summary of await loadedSummaries()) {
            if (circuits.has(summary.conversationId) || active.has(summary.conversationId)) {
              summaryIdle(summary);
              checkIds.add(summary.conversationId);
            }
          }
          for (const id of checkIds) await idle(id);
          if (defaultBinding) {
            gemini.retryContinuations?.({ accountId: defaultBinding.accountId,
              ...(conversationId ? { conversationId } : {}) });
            await gemini.flushContinuations?.();
            if (conversationId) {
              const mapping = gemini.getMapping?.({ ...defaultBinding, conversationId });
              if (mapping?.status === 'blocked' && !mapping.syncPending && !mapping.canAutoCheckContext) {
                throw fault('CONTEXT_SYNC_REQUIRED', 409);
              }
            }
          }
          circuits.clear();
          errors.clear();
        });
        return state({ conversationId });
      },
      async cancel({ conversationId = null } = {}) {
        if (conversationId !== null) conversationId = cidValue(conversationId);
        await serialize(async () => {
          const targets = conversationId && owned.has(conversationId) ? [conversationId] : [...owned];
          if (!targets.length) throw fault('BINDING_REQUIRED', 409);
          let rpcError = null;
          for (const cid of targets) {
            gemini.blockContinuations?.({ accountId: active.get(cid)?.binding.accountId ?? defaultBinding?.accountId,
              conversationId: cid }, 'request_failed');
            try { await invoke('cancel', cid); }
            catch (error) { rpcError ??= error; }
            finally { active.get(cid)?.controller.abort(); }
          }
          await gemini.flushContinuations?.();
          if (rpcError) throw rpcError;
        });
        return state({ conversationId });
      },
      async startLogin(input = {}) {
        return serialize(async () => {
          const id = input.replaceAccountId;
          if (id !== undefined) {
            await checkUnlocked(id);
            await account(id, false);
            await referencesIdle(id);
            locks.set(id, 'starting');
          }
          try {
            const flow = await accounts.startLogin(input);
            const url = new URL(flow.authorizationUrl);
            if (url.protocol !== 'https:' || url.hostname !== 'accounts.google.com'
              || url.username || url.password || url.port) throw fault('LOGIN_START_FAILED', 502);
            if (id) {
              locks.set(id, flow.loginId);
              loginAccounts.set(flow.loginId, id);
            }
            return flow;
          } catch (error) { if (id) locks.delete(id); throw error; }
        });
      },
      async loginStatus({ loginId }) {
        ensureOpen();
        const result = await accounts.loginStatus(loginId);
        await unlockLogins();
        return result;
      },
      async completeLogin({ loginId, callbackUrl }) {
        ensureOpen();
        const result = await accounts.completeLogin(loginId, callbackUrl);
        await unlockLogins();
        return result;
      },
      async cancelLogin({ loginId }) {
        ensureOpen();
        const result = await accounts.cancelLogin(loginId);
        await unlockLogins();
        return result;
      },
      async rename({ accountId, note }) {
        ensureOpen();
        return accounts.rename(accountId, note);
      },
      async remove({ accountId }) {
        return serialize(async () => {
          await checkUnlocked(accountId);
          await referencesIdle(accountId);
          gemini.clearContinuations?.({ accountId }, { forgetProgress: true });
          await gemini.flushContinuations?.();
          locks.set(accountId, 'remove');
          try {
            const result = await accounts.remove(accountId);
            if (defaultBinding?.accountId === accountId) {
              defaultBinding = null;
              owned.clear();
              circuits.clear();
              replies.clear();
              errors.clear();
            }
            await persist();
            return result;
          } finally { locks.delete(accountId); }
        });
      },
      async quota({ accountId }) {
        ensureOpen();
        return accounts.refreshQuota(accountId);
      },
      close() {
        if (closePromise) return closePromise;
        closing = true;
        for (const item of active.values()) if (item.contextCheck) item.controller.abort();
        gemini.revokePendingContinuations?.();
        closePromise = (async () => {
          let storageStatus = 'saved';
          const flush = async () => {
            try { await gemini.flushContinuations?.(); }
            catch { storageStatus = 'failed'; }
          };
          await tail;
          gemini.revokePendingContinuations?.();
          await flush();
          const cancellation = [];
          for (const cid of owned) {
            if (active.has(cid) || await status(cid) !== 'idle') {
              try {
                await rpc.cancel(cid);
                cancellation.push({ conversationId: cid, status: 'cancelled' });
              } catch { cancellation.push({ conversationId: cid, status: 'failed' }); }
            }
          }
          for (const item of active.values()) item.controller.abort();
          try {
            await rpc.setEndpoint(nativeUrl);
            restoreStatus = 'restored';
            enabled = false;
          } catch { restoreStatus = 'failed'; }
          await persist().catch(() => {});
          await new Promise(resolve => {
            proxy.close(resolve);
            proxy.closeIdleConnections?.();
            setTimeout(() => proxy.closeAllConnections?.(), 100).unref();
          });
          await accounts.close().catch(() => {});
          await flush();
          await unlock();
          return { restoreStatus, cancellation, storageStatus };
        })();
        return closePromise;
      },
    });
  } catch (error) {
    if (proxy) await new Promise(resolve => proxy.close(resolve));
    await accounts.close?.().catch(() => {});
    await unlock();
    throw error;
  }
}

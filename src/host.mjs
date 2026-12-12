import { outbound } from './outbound.mjs';
import { readMetadata, modelRead } from './host-metadata.mjs';
import { routeMonitor, scheduleRouteCheck as schedule } from './route-monitor.mjs';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRpc } from './rpc.mjs';
import { MODELS } from './gemini.mjs';
import { TOOL_JSON_REASONS } from '../vendor/gemini-app2api/src/tool-protocol.mjs';
import { createPersistentContinuationStore } from './session-persistence.mjs';
import { PUBLIC_CODES, RequestLog } from './request-log.mjs';

const execFileAsync = promisify(execFile);
const CID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const METADATA_METHODS = new Set([
  'loadCodeAssist', 'fetchAvailableModels', 'fetchUserInfo', 'fetchAdminControls',
  'retrieveUserQuotaSummary', 'fetchUserFlowStatus',
]);
const GENERATION_METHODS = new Set(['generateContent', 'streamGenerateContent']);
export const fault = (code, status = 400) => Object.assign(new Error(code), { code, status });
export function publicError(error) {
  const code = PUBLIC_CODES.has(error?.code) ? error.code : 'INTERNAL_ERROR';
  const status = code === 'INTERNAL_ERROR' ? 500
    : Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
      ? error.status : 400;
  const recovery = code === 'BACKEND_RETRY_REQUIRED' && ['initialize', 'retry', 'wait', 'verify'].includes(error.recovery)
    ? error.recovery : undefined;
  const messages = {
    HOST_BUSY: '宿主回合仍在执行，请等待完成或取消。',
    HOST_STATUS_UNKNOWN: '无法确认宿主空闲，请稍后重试。',
    BINDING_REQUIRED: '请先为当前会话选择账号和模型。',
    BACKEND_RETRY_REQUIRED: recovery === 'verify'
      ? '自动重试已暂停。请在原会话的 Gemini Bridge 面板点击“校验并允许重试”，通过后核对已完成的操作再继续。'
      : recovery === 'initialize'
      ? '上次请求结果无法确认。请在原会话的 Gemini Bridge 面板查看“初始化远端上下文”。确认后下次发送会全量同步，消耗较多额度。'
      : recovery === 'wait' ? '当前会话正在处理请求，请等待完成后查看 Gemini Bridge 面板。'
      : '上次请求失败，自动重试已暂停。请在 Gemini Bridge for Antigravity 面板点击“允许重试”，再回到对话框继续。',
    PROXY_RESOLUTION_FAILED: '无法读取系统代理设置，请稍后重新检测网络。',
    PROXY_UNSUPPORTED: '当前代理方式暂不支持，请查看网络连通性详情。',
    NATIVE_TURN_TIMEOUT: 'Gemini 请求超时，未收到完整回复。请在 Gemini Bridge for Antigravity 面板检查状态。',
    NATIVE_RATE_LIMITED: 'Gemini 当前限流，请稍后再试并查看账号额度。',
    NATIVE_QUOTA_EXHAUSTED: 'Gemini 账号当前额度不足，请查看窗口刷新时间。',
    NATIVE_QUOTA_INSUFFICIENT: 'Gemini 账号当前额度不足，请查看窗口刷新时间。',
    NATIVE_AUTH_REJECTED: 'Gemini 拒绝了当前账号授权，请检查账号状态。',
    CONTINUATION_STALE_HANDLE: 'Gemini 会话续接已失效。若要重新建立会话，请先取消映射。',
    CONTINUATION_BUSY: '同一会话的 Gemini 请求仍在执行，请等待完成。',
    CONTEXT_SYNC_REQUIRED: '当前请求无法确认续接，已保留映射和同步进度。宿主历史恢复匹配后可继续增量。',
    CONTEXT_CHECK_FAILED: '远端检查未通过，已保留原映射和同步进度。',
    CONTEXT_CHECK_UNAVAILABLE: '当前映射缺少可用于检查的续接凭据。',
    PROMPT_TOO_LARGE: '本次要发送的上下文超过限制。请缩小本轮输入。',
    UNSUPPORTED_MEDIA_CONTINUATION: '当前媒体无法确认续接，已保留原映射。',
    CONTINUATION_CAPACITY: '本地会话映射容量已满，已停止新建，不会自动丢弃已有映射。',
    CONTINUATION_STORAGE_INVALID: '本地会话映射记录无法校验，已停止，未自动重新初始化。',
    CONTINUATION_STORAGE_FAILED: '本地会话映射保存失败，已停止发送。请检查本机存储后重试。',
    UNAUTHORIZED: '管理请求未通过认证。',
    MAPPING_SELECTION_CHANGED: '账号或模型配置已改变，请刷新当前映射后重试。',
    MAPPING_CHANGED: '当前 Gemini 会话映射已改变，请刷新后重试。',
    MAPPING_NOT_FOUND: '当前没有可重建的 Gemini 会话映射。',
  };
  const causeCode = ['BACKEND_RETRY_REQUIRED', 'CONTEXT_CHECK_FAILED'].includes(code)
    && PUBLIC_CODES.has(error?.causeCode) && error.causeCode !== code ? error.causeCode : undefined;
  const toolProtocolReason = (code === 'INVALID_TOOL_JSON' || causeCode === 'INVALID_TOOL_JSON')
    && TOOL_JSON_REASONS.includes(error?.toolProtocolReason) ? error.toolProtocolReason : undefined;
  return {
    status,
    body: { error: { code, message: messages[code] ?? '操作未完成，请检查状态后重试。',
      ...(recovery ? { recovery } : {}),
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
    || !Number.isSafeInteger(value.fullBytes) || value.fullBytes < 0 || value.fullBytes > 256 * 1024 * 1024
    || !Number.isSafeInteger(value.wireBytes) || value.wireBytes < 0 || value.wireBytes > 4 * 1024 * 1024) return undefined;
  const reason = ['first_request', 'expired', 'context_changed', 'history_changed', 'media',
    'matched_history', 'account_catch_up', 'no_host_session', 'manual_sync'].includes(value.reason) ? value.reason : 'first_request';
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
    ...(live && remoteId !== null && value?.catchUpPending === true ? { catchUpPending: true } : {}),
    ...(live && value?.initializePending === true ? { initializePending: true } : {}),
    ...(status === 'blocked' ? {
      requiresSync: true,
      blockedReason: ['history_changed', 'request_failed', 'invalid_handle', 'unsupported_media', 'interrupted', 'invalid_assistant', 'context_check_failed']
        .includes(value?.blockedReason) ? value.blockedReason : 'request_failed',
      syncPending: value?.syncPending === true,
    } : {}),
    ...(value?.canCheckContext === true ? { canCheckContext: true, canAutoCheckContext: value.canAutoCheckContext === true,
      ...(['receipt', 'connection'].includes(value.contextCheckKind) ? { contextCheckKind: value.contextCheckKind } : {}) } : {}),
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
  dataDir, accounts, gemini, models = MODELS, rpc = createRpc(), nativeUrl, routePipe,
  fetchImpl = outbound.fetch, timeoutMs = 180000, reconnectMs = 0, now = Date.now, readParentCommand, scheduleRouteCheck = schedule,
} = {}) {
  if (typeof dataDir !== 'string' || !accounts || !gemini) {
    throw fault('HOST_STORAGE_INVALID', 500);
  }
  if (!Number.isInteger(reconnectMs) || reconnectMs < 0 || reconnectMs > 10000) throw new TypeError('Invalid reconnect window');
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
    let connectionMode = persisted.connectionMode === 'reuse' ? 'reuse' : 'standard';
    const bindings = new Map(), owned = new Set(), active = new Map();
    const circuits = new Map(), replies = new Map(), errors = new Map();
    const scope = (accountId, cid) => `${accountId}/${cid}`;
    const requestLog = new RequestLog({ now });
    const locks = new Map(), loginAccounts = new Map();
    let defaultBinding = null, enabled = false, closing = false, closePromise;
    const monitor = routeMonitor(now);
    const metadataRequests = new Set();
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
      version: 1, nativeUrl, defaultBinding, bindings: {}, restoreStatus, connectionMode,
      ...(routePipe && restoreStatus === 'routed' ? { routePipe } : {}),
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
    async function status(cid, { allowUnloaded = false } = {}) {
      try {
        const value = await rpc.getStatus(cid);
        if (![1, 2, 3, 4].includes(value)) return 'unknown';
        if (value === 1) {
          if (!active.get(cid)) owned.delete(cid);
          return 'idle';
        }
        return 'busy';
      } catch (error) {
        if (allowUnloaded && error?.code === 'HOST_CONVERSATION_NOT_FOUND' && !active.has(cid)) {
          owned.delete(cid);
          return 'idle';
        }
        return 'unknown';
      }
    }
    async function idle(cid, options) {
      if (active.get(cid)) throw fault('HOST_BUSY', 409);
      const current = await status(cid, options);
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
    const summaryBusy = summary => summary.notFullyIdle || [2, 3, 4].includes(summary.status);
    function summaryIdle(summary) {
      if (summaryBusy(summary)) throw fault('HOST_BUSY', 409);
      if (summary.status !== 1) throw fault('HOST_STATUS_UNKNOWN', 409);
    }
    async function allIdle(currentCid = null, waitingId = null, live = () => true) {
      if (active.size) throw fault('HOST_BUSY', 409);
      const visible = await loadedSummaries();
      const ids = new Set();
      if (currentCid) ids.add(currentCid);
      for (const summary of visible) {
        if (summary.conversationId === waitingId) continue;
        ids.add(summary.conversationId);
        summaryIdle(summary);
      }
      for (const id of ids) {
        if (!live() || closing) throw fault('HOST_CLOSING',503);
        await idle(id);
      }
      // An old owned conversation can be unloaded. Only an explicit host
      // NotFound outside the current and visible set retires this ownership.
      for (const id of owned) if (id !== waitingId && !ids.has(id)) {
        if (!live() || closing) throw fault('HOST_CLOSING',503);
        await idle(id, { allowUnloaded: true });
      }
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
      const busy = ids => ({ status: 'busy', busySessions: ids.slice(0, 4).map(id => id.slice(0, 8)) });
      if (active.size) return busy([...active.keys()]);
      try {
        const visible = await loadedSummaries();
        const blockers = visible.filter(summaryBusy).map(summary => summary.conversationId);
        if (blockers.length) return busy(blockers);
        return { status: visible.every(summary => summary.status === 1) ? 'idle' : 'unknown' };
      } catch { return { status: 'unknown' }; }
    }
    function recoveryFor(binding, conversationId) {
      const mapping = gemini.getMapping?.({ ...binding, conversationId });
      if (mapping?.status === 'busy') return 'wait';
      if (mapping?.status === 'blocked' && mapping.blockedReason === 'request_failed'
        && mapping.canCheckContext && mapping.contextCheckKind === 'receipt'
        && mapping.geminiConversationId && !mapping.initializePending) return 'verify';
      return mapping?.status === 'blocked' && mapping.canRetry !== true ? 'initialize' : 'retry';
    }
    async function state({ conversationId = null } = {}) {
      ensureOpen();
      if (conversationId !== null) conversationId = cidValue(conversationId);
      await unlockLogins();
      const current = conversationId ? { status: await status(conversationId) } : await globalStatus();
      const accountRows = (await accounts.list()).map(safeAccount), binding = defaultBinding;
      const mapping = binding && conversationId ? safeMapping({ ...binding, conversationId },
        gemini.getMapping?.({ accountId: binding.accountId, conversationId,
          model: binding.model, thinking: binding.thinking })) : null;
      if (mapping && active.has(conversationId)) mapping.status = 'busy';
      const request = active.get(conversationId);
      const key = binding && conversationId ? scope(binding.accountId, conversationId) : null;
      const paused = [...circuits.values()].filter(entry => entry.accountId === binding?.accountId);
      return {
        enabled, closing, conversationId, connectionMode,
        binding,
        defaultBinding: binding, accounts: accountRows, models, mapping,
        request: request ? { status: 'running', startedAt: request.startedAt, model: request.binding.model }
          : { status: 'idle', startedAt: null, model: null },
        host: {
          ...current,
          canSwitch: current.status === 'idle' && active.size === 0
            && !locks.has(defaultBinding?.accountId),
          restoreStatus, route: monitor.status(), routeLastSeen: monitor.lastSeen(),
          modelIssue: monitor.modelIssue(), catalogReady: monitor.catalogReady(),
        },
        lastReply: replies.get(key) ?? null,
        lastError: errors.get(key) ?? null,
        otherFailures: paused.filter(entry => entry.conversationId !== conversationId)
          .slice(-4).reverse().map(entry => entry.conversationId.slice(0, 8)),
        recovery: binding && conversationId && !mapping?.initializePending
          && (circuits.has(scope(binding.accountId, conversationId)) || mapping?.blockedReason === 'request_failed')
          ? recoveryFor(binding, conversationId) : null,
        circuitCount: paused.length,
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
      let cid, requestId, scopeKey, turn, ownsTurn = false, disconnected = false;
      function abort() {
        disconnected = true;
        if (turn?.client !== res) return;
        turn.client = null;
        if (!turn.fingerprint || turn.reattached || turn.controller.signal.aborted) return turn.controller.abort();
        requestLog.update(requestId, { delivery: 'detached' });
        turn.timer = setTimeout(() => turn.controller.abort(), reconnectMs).unref();
      }
      const assertConnected = () => {
        if (disconnected || req.aborted || res.destroyed) throw fault('REQUEST_ABORTED', 499);
      };
      req.once('aborted', abort);
      res.once('close', () => { if (!res.writableEnded) abort(); });
      try {
        ensureOpen();
        const url = new URL(req.url, 'http://127.0.0.1');
        if (!url.pathname.startsWith(capability + '/')) throw fault('NOT_FOUND', 404);
        if (req.method !== 'POST') throw fault('METHOD_NOT_ALLOWED', 405);
        const route = url.pathname.slice(capability.length).match(/^\/v1internal:([A-Za-z]+)$/)?.[1];
        if (!GENERATION_METHODS.has(route) && !METADATA_METHODS.has(route)) throw fault('NOT_FOUND', 404);
        const finishRead = modelRead(route) ? monitor.beginRead(route) : null;
        const body = await readJson(req, 4 * 1024 * 1024);
        if (METADATA_METHODS.has(route)) {
          const headers = {};
          for (const name of ['authorization', 'content-type', 'x-goog-api-client', 'x-goog-user-project', 'user-agent']) {
            if (typeof req.headers[name] === 'string') headers[name] = req.headers[name];
          }
          const controller = new AbortController();
          const cancel = () => controller.abort();
          metadataRequests.add(controller);
          res.once('close', cancel);
          try {
            assertConnected();
            const result = await readMetadata({ fetchImpl, route, headers, body,
              url: nativeUrl + '/v1internal:' + route + url.search, signal: controller.signal });
            assertConnected();
            controller.signal.throwIfAborted();
            finishRead?.(result);
            if (!result.bytes) throw fault('BACKEND_FAILED', 502);
            res.writeHead(result.status, { 'content-type': result.contentType, 'cache-control': 'no-store' });
            res.end(result.bytes);
          } finally {
            res.removeListener('close', cancel);
            metadataRequests.delete(controller);
          }
          return;
        }
        cid = cidValue(body.request?.labels?.cascade_id);
        monitor.observe();
        const candidates = [body.labels?.cascade_id, body.request?.conversationId, body.conversationId]
          .filter(value => value !== undefined);
        if (candidates.some(value => typeof value !== 'string' || value.toLowerCase() !== cid)) {
          throw fault('CONVERSATION_ID_CONFLICT');
        }
        let binding;
        // The host increments the transport attempt ID and may append a local
        // status step on retry. Its inner request_id and model input stay fixed.
        let fingerprint = null;
        const labels = body.request?.labels;
        if (reconnectMs && typeof labels?.request_id === 'string' && labels.request_id.length > 0 && labels.request_id.length <= 256) {
          const { requestId: _attempt, request, ...envelope } = body;
          const { last_step_index: _localStep, ...stableLabels } = labels;
          fingerprint = createHash('sha256').update(JSON.stringify([
            route, url.search, envelope, { ...request, labels: stableLabels },
          ])).digest('hex');
        }
        // The route switch, selection and beginning of a generation share this queue.
        // Provider I/O runs outside the queue, under an immutable per-CID binding.
        await serialize(async () => {
          assertConnected();
          if (!enabled) throw fault('MODE_DISABLED', 409);
          binding = defaultBinding;
          if (!binding) throw fault('BINDING_REQUIRED', 409);
          scopeKey = scope(binding.accountId, cid);
          const inFlight = active.get(cid);
          if (inFlight?.fingerprint && fingerprint === inFlight.fingerprint && inFlight.binding === binding
            && inFlight.timer && !inFlight.reattached && !inFlight.controller.signal.aborted) {
            await checkUnlocked(binding.accountId);
            assertConnected();
            if (inFlight.controller.signal.aborted || active.get(cid) !== inFlight) throw fault('HOST_BUSY', 409);
            clearTimeout(inFlight.timer);
            inFlight.timer = null;
            turn = inFlight;
            requestId = turn.requestId;
            turn.client = res;
            turn.reattached = true;
            requestLog.update(requestId, { delivery: 'reattached' });
            return;
          }
          requestId = requestLog.start({ ...binding, conversationId: cid, hostBytes: Buffer.byteLength(JSON.stringify(body.request)) });
          if (circuits.has(scopeKey)) throw Object.assign(fault('BACKEND_RETRY_REQUIRED', 409), {
            recovery: recoveryFor(binding, cid),
            causeCode: errors.get(scopeKey)?.code,
            toolProtocolReason: errors.get(scopeKey)?.toolProtocolReason,
          });
          await checkUnlocked(binding.accountId);
          await account(binding.accountId);
          ensureOpen();
          assertConnected();
          if (active.get(cid)) throw fault('HOST_BUSY', 409);
          turn = { controller: new AbortController(), binding, startedAt: new Date(now()).toISOString(),
            fingerprint, client: res, requestId };
          active.set(cid, turn);
          owned.add(cid);
          ownsTurn = true;
        });
        // The original handler is the sole producer and writes to the current
        // attachment. A detached client never receives another copy.
        if (!ownsTurn) return;
        const { controller } = turn;
        let result;
        try {
          assertConnected();
          result = await gemini.generate(binding.accountId, body.request, {
            model: binding.model, thinking: binding.thinking, conversationId: cid, connectionMode,
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]),
            onRequestMetrics: metrics => requestLog.update(requestId, metrics),
          });
          if (controller.signal.aborted) throw fault('REQUEST_ABORTED', 499);
        } catch (error) {
          const code = PUBLIC_CODES.has(error?.code) ? error.code
            : controller.signal.aborted ? 'REQUEST_ABORTED' : 'BACKEND_FAILED';
          const notSent = error?.notSent === true;
          if (!notSent) circuits.set(scopeKey, { accountId: binding.accountId, conversationId: cid });
          const reason = error?.nativeEvidence?.toolProtocolReason;
          errors.set(scopeKey, { code, at: new Date(now()).toISOString(), conversationId: cid,
            ...(notSent ? { notSent: true } : {}),
            ...(TOOL_JSON_REASONS.includes(reason) ? { toolProtocolReason: reason } : {}) });
          const status = controller.signal.aborted ? 499
            : notSent && Number.isInteger(error.status) ? error.status : 502;
          throw Object.assign(fault(code, status), { toolProtocolReason: reason });
        }
        const toolNames = (result.response?.candidates ?? [])
          .flatMap(candidate => (candidate.content?.parts ?? [])
            .filter(part => part.functionCall).map(part => part.functionCall.name))
          .filter(name => typeof name === 'string' && /^[A-Za-z0-9_.:/-]{1,200}$/.test(name));
        replies.set(scopeKey, {
          source: 'gemini', accountId: binding.accountId, model: result.model,
          at: new Date(now()).toISOString(), toolNames, conversationId: cid,
          ...(safeSession(result.session) ? { session: safeSession(result.session) } : {}),
        });
        circuits.delete(scopeKey);
        errors.delete(scopeKey);
        const recipient = turn.client;
        if (!recipient || recipient.destroyed) {
          // Validation completed but delivery cannot be proven. Never replay a
          // tool reply by treating a subsequent generation as a fresh attempt.
          requestLog.finish(requestId, { status: 'succeeded', toolCalls: toolNames.length, delivery: 'undelivered' });
          return;
        }
        const envelope = { response: result.response, traceId: '', metadata: {} };
        if (turn.fingerprint) {
          recipient.once('finish', () => requestLog.finish(requestId,
            { status: 'succeeded', toolCalls: toolNames.length, delivery: 'written' }));
          recipient.once('close', () => requestLog.finish(requestId,
            { status: 'succeeded', toolCalls: toolNames.length, delivery: 'undelivered' }));
        } else requestLog.finish(requestId, { status: 'succeeded', toolCalls: toolNames.length });
        if (route === 'streamGenerateContent') {
          recipient.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
          recipient.end('data: ' + JSON.stringify(envelope) + '\n\n');
        } else json(recipient, 200, envelope);
      } catch (error) {
        requestLog.finish(requestId, {
          status: ['BACKEND_RETRY_REQUIRED', 'CONTEXT_SYNC_REQUIRED', 'UNSUPPORTED_MEDIA_CONTINUATION',
            'CONTINUATION_CAPACITY', 'CONTEXT_CHECKPOINT_LIMIT', 'HOST_BUSY'].includes(error?.code) ? 'blocked' : 'failed',
          code: PUBLIC_CODES.has(error?.code) ? error.code : 'INTERNAL_ERROR',
          toolProtocolReason: errors.get(scopeKey)?.toolProtocolReason,
        });
        const safe = publicError(error);
        const recipient = ownsTurn ? turn.client : res;
        if (recipient && !recipient.destroyed) {
          if (!recipient.headersSent) json(recipient, safe.status, safe.body);
          else recipient.end();
        }
      } finally {
        req.removeListener('aborted', abort);
        if (ownsTurn) {
          clearTimeout(turn.timer);
          turn.client = null;
          active.delete(cid);
        }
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
          const recover = input.recover === true;
          if (recover && recoveryFor(expected, conversationId) !== 'verify') throw fault('MAPPING_CHANGED', 409);
          if (mapping.canCheckContext !== true || typeof gemini.checkContext !== 'function') {
            throw fault('CONTEXT_CHECK_UNAVAILABLE', 409);
          }
          const requestId = requestLog.start(query);
          const controller = new AbortController();
          active.set(conversationId, { controller, binding: defaultBinding, contextCheck: true, startedAt: new Date(now()).toISOString() });
          try {
            await gemini.checkContext({ ...query, connectionMode, ...(recover ? { recover: true } : {}), signal: controller.signal,
              onRequestMetrics: metrics => requestLog.update(requestId, metrics) });
            if (recover) {
              ensureOpen();
              const restored = gemini.getMapping(query);
              if (restored.status !== 'mapped' || restored.geminiConversationId !== geminiConversationId)
                throw fault('CONTEXT_SYNC_REQUIRED', 409);
              const key = scope(expected.accountId, conversationId);
              circuits.delete(key);
              errors.delete(key);
            }
            requestLog.finish(requestId, { status: 'succeeded', toolCalls: 0 });
          } catch (error) {
            requestLog.finish(requestId, { status: 'failed', code: error?.code, causeCode: error?.causeCode });
            throw error;
          } finally { active.delete(conversationId); }
          return;
        }
        if (operation === 'initialize') {
          if (typeof gemini.requestContextInitialization !== 'function') throw fault('MAPPING_NOT_FOUND', 409);
          if (!mapping.initializePending) {
            const target = { ...query, geminiConversationId };
            gemini.requestContextInitialization(target);
            try { await gemini.flushContinuations?.(); }
            catch (error) {
              gemini.requestContextInitialization(target, { pending: false });
              throw error;
            }
          }
        } else if (operation === 'sync') {
          if (mapping.initializePending) throw fault('MAPPING_CHANGED', 409);
          if (typeof gemini.requestContextCatchUp !== 'function') throw fault('MAPPING_NOT_FOUND', 409);
          if (!mapping.catchUpPending) {
            const target = { ...query, geminiConversationId };
            gemini.requestContextCatchUp(target);
            try { await gemini.flushContinuations?.(); }
            catch (error) {
              gemini.requestContextCatchUp(target, { pending: false });
              throw error;
            }
          }
        } else {
          gemini.clearContinuations?.(query);
          await gemini.flushContinuations?.();
        }
        const key = scope(expected.accountId, conversationId);
        circuits.delete(key);
        errors.delete(key);
      });
      return state({ conversationId });
    }

    async function setRoute(next) {
      ensureOpen();
      if (next) monitor.start();
      try { await invoke('setEndpoint', next ? proxyUrl : nativeUrl); }
      catch (error) {
        if (enabled) monitor.fail();
        else monitor.stop();
        throw error;
      }
      if (!next) {
        monitor.stop();
        gemini.clearConnections?.();
        for (const request of metadataRequests) request.abort();
      }
    }
    async function renewalPreflight(cid = null) {
      if (!defaultBinding) throw fault('BINDING_REQUIRED', 409);
      await checkUnlocked(defaultBinding.accountId);
      await account(defaultBinding.accountId);
      await allIdle(cid);
    }
    let checking = false;
    const stopChecks = scheduleRouteCheck(async () => {
      if (!enabled || closing || checking || active.size || monitor.status() !== 'stale') return;
      checking = true;
      try {
        await serialize(async () => {
          if (!enabled || active.size || monitor.status() !== 'stale') return;
          await renewalPreflight();
          if (closing || active.size || monitor.status() !== 'stale') return;
          await setRoute(true);
        });
      } catch (error) {
        if (!closing && enabled && error.code !== 'HOST_BUSY') monitor.fail();
      } finally { checking = false; }
    });

    return Object.freeze({
      proxyUrl, state, nativeUrl,
      async preflight({conversationId,invocationNum,live=()=>true}) {
        const id = cidValue(conversationId);
        if (!Number.isSafeInteger(invocationNum) || invocationNum < 0) return false;
        const deadline = Date.now()+15000;
        return serialize(async()=>{
          if (!enabled) return true;
          if (!defaultBinding || !live() || closing || active.size) return false;
          const route = monitor.status();
          if (['failed','paused','unconfirmed','off'].includes(route)) return false;
          if (invocationNum > 0 && route === 'observed') return true;
          const awaitTraffic = async ownsRenewal => {
            while (!closing && live() && Date.now() < deadline) {
              const status = monitor.status();
              if (status === 'observed') return true;
              if (status !== 'pending' && status !== 'model_error') return false;
              await new Promise(resolve => setTimeout(resolve, 50));
            }
            if (ownsRenewal && ['pending', 'model_error'].includes(monitor.status())) monitor.fail();
            return false;
          };
          // An idle renewal may already be awaiting its first metadata request.
          if (invocationNum > 0 && route === 'pending') return awaitTraffic(false);
          await checkUnlocked(defaultBinding.accountId);
          await account(defaultBinding.accountId);
          // This conversation is waiting in the pre-invocation hook and cannot
          // generate until we return. Do not change routes during any other turn.
          try { await allIdle(null, id, () => live() && Date.now()<deadline); }
          catch { return false; }
          if (active.size || closing || !live() || Date.now()>=deadline) return false;
          if (invocationNum > 0 && monitor.status() === 'observed') return true;
          await setRoute(true);
          return awaitTraffic(true);
        });
      },
      async mode({ enabled: next, conversationId = null, renew = false }) {
        if (conversationId !== null) conversationId = cidValue(conversationId);
        if (typeof next !== 'boolean') throw fault('INVALID_REQUEST');
        await serialize(async () => {
          if (renew === true) {
            if (!next || !enabled) throw fault('MODE_DISABLED',409);
            await renewalPreflight(conversationId);
            await setRoute(true);
            return;
          }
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
          if (next) {
            // Make the guard durable before routing. If activation fails, undo
            // the intent while the serialized queue still excludes new turns.
            restoreStatus = 'routed';
            try {
              await persist();
              await setRoute(true);
              enabled = true;
            } catch (error) {
              restoreStatus = 'restored';
              await persist().catch(() => {});
              throw error;
            }
          } else {
            await setRoute(false);
            enabled = false;
            restoreStatus = 'restored';
            await persist();
          }
        });
        return state({ conversationId });
      },
      async select(input) {
        if (input.connectionMode !== undefined && !['standard','reuse'].includes(input.connectionMode)) {
          throw fault('INVALID_SELECTION');
        }
        const conversationId = input.conversationId != null ? cidValue(input.conversationId) : null;
        const binding = selection(input);
        await serialize(async () => {
          await checkUnlocked(binding.accountId);
          await account(binding.accountId);
          await accounts.getAccessToken(binding.accountId);
          // Token refresh can await network I/O. Recheck host idle after it completes.
          await allIdle(conversationId);
          gemini.revokePendingContinuations?.();
          const previous = defaultBinding, previousMode = connectionMode;
          const switchedAccount = previous && previous.accountId !== binding.accountId && conversationId;
          const target = switchedAccount ? gemini.getMapping?.({ ...binding, conversationId }) : null;
          const catchUp = target?.geminiConversationId && typeof gemini.requestContextCatchUp === 'function'
            && (target.status === 'mapped' || target.blockedReason === 'history_changed') && {
            ...binding, conversationId, geminiConversationId: target.geminiConversationId,
          };
          const catchUpChanged = catchUp && !target.catchUpPending;
          if (catchUpChanged) gemini.requestContextCatchUp(catchUp);
          defaultBinding = { ...binding, revision: (previous?.revision ?? 0) + 1 };
          connectionMode = input.connectionMode ?? previousMode;
          bindings.clear();
          try {
            if (catchUpChanged) await gemini.flushContinuations?.();
            await persist();
          }
          catch (error) {
            defaultBinding = previous;
            connectionMode = previousMode;
            if (catchUpChanged) {
              gemini.requestContextCatchUp(catchUp, { pending: false });
              await gemini.flushContinuations?.();
            }
            throw error;
          }
          if (connectionMode !== previousMode || (previous && previous.accountId !== binding.accountId)) gemini.clearConnections?.();
          if (catchUp) {
            const key = scope(binding.accountId, conversationId);
            circuits.delete(key);
            errors.delete(key);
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
          if (previous && previous.accountId !== binding.accountId) gemini.clearConnections?.();
        });
        return state({ conversationId: input.conversationId ?? null });
      },
      async resetMapping(input) { return changeMapping(input, 'reset'); },
      async syncContext(input) { return changeMapping(input, 'sync'); },
      async initializeContext(input) {
        if (input?.confirmed !== true) throw fault('INVALID_REQUEST');
        return changeMapping(input, 'initialize');
      },
      async checkContext(input) { return changeMapping(input, 'check'); },
      async retry({ conversationId = null } = {}) {
        if (conversationId !== null) conversationId = cidValue(conversationId);
        await serialize(async () => {
          if (!defaultBinding) throw fault('BINDING_REQUIRED', 409);
          const { accountId } = defaultBinding;
          const checkIds = new Set(conversationId ? [conversationId]
            : [...circuits.values()].filter(entry => entry.accountId === accountId).map(entry => entry.conversationId));
          for (const summary of await loadedSummaries()) {
            if (checkIds.has(summary.conversationId)) {
              summaryIdle(summary);
            }
          }
          for (const id of checkIds) await idle(id);
          // Preflight every targeted conversation before changing any checkpoint or lock.
          for (const id of checkIds) {
            if (recoveryFor(defaultBinding, id) !== 'retry') throw fault('CONTEXT_SYNC_REQUIRED', 409);
          }
          const undo = [];
          try {
            for (const id of checkIds) undo.push(gemini.retryContinuations?.({ accountId, conversationId: id }));
            await gemini.flushContinuations?.();
          } catch (error) {
            for (const rollback of undo) if (typeof rollback === 'function') rollback();
            throw error;
          }
          for (const id of checkIds) {
            const key = scope(accountId, id);
            circuits.delete(key);
            errors.delete(key);
          }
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
            gemini.clearConnections?.({ accountId: id });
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
      async remove({ accountId, keepMappings = false }) {
        // Clients predating the checkbox promised deletion of local mappings.
        if (typeof keepMappings !== 'boolean') throw fault('INVALID_REQUEST');
        return serialize(async () => {
          await checkUnlocked(accountId);
          await account(accountId, false);
          await referencesIdle(accountId);
          locks.set(accountId, 'remove');
          const previous = defaultBinding;
          let undo, result;
          try {
            const previousIds = await accounts.previousIds?.(accountId) ?? [];
            if (gemini.detachAccount) undo = gemini.detachAccount(accountId, { keepMappings, previousIds });
            else if (!keepMappings) gemini.clearContinuations?.({ accountId }, { forgetProgress: true });
            await gemini.flushContinuations?.();
            if (previous?.accountId === accountId) {
              defaultBinding = null;
              await persist();
            }
            result = await accounts.remove(accountId, { keepMappings });
          } catch (error) {
            if (undo) undo();
            const restoreBinding = previous !== defaultBinding;
            defaultBinding = previous;
            if (undo) await gemini.flushContinuations?.();
            if (restoreBinding) await persist();
            throw error;
          } finally { locks.delete(accountId); }
          if (previous?.accountId === accountId) owned.clear();
          for (const entries of [circuits, replies, errors]) {
            for (const key of entries.keys()) if (key.startsWith(accountId + '/')) entries.delete(key);
          }
          return result;
        });
      },
      async quota({ accountId }) {
        ensureOpen();
        return accounts.refreshQuota(accountId);
      },
      close() {
        if (closePromise) return closePromise;
        closing = true;
        stopChecks();
        gemini.closeConnections?.();
        for (const request of metadataRequests) request.abort();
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

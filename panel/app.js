import { quotaView, countdown, humanError, tierLabel, loginExpiryText } from './format.mjs';

const $ = id => document.getElementById(id);
const conversationId = window.sidecar?.conversationId || null;
let state, working = false, editingSelection = false, initialized = false, bindingRevision = '';
let pendingEnable = false, modeEdited = false;
let lastAccountsKey = '', login = null, editAccountId = '', removeAccountId = '';
let localPoll, loginPoll, copyTimer;
let loginEpoch = 0;
let activeTab = 'session';
let loadEpoch = 0;
let selectionExpanded = false;
let lastRequestLogKey = '';
const tabNames = ['session', 'accounts', 'logs'];
const initialQuotaRequested = new Set();
const refreshingAccounts = new Map();
let displayedQuota = new Map();

const date = value => Number.isFinite(Date.parse(value))
  ? new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value)) : '未知';
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const name = account => account?.note || account?.name || account?.email || '未选择账号';
const accountById = id => state?.accounts.find(account => account.id === id);
const modelName = id => state?.models.find(model => model.id === id)?.name || id || 'Gemini';
const codeOf = error => error?.code || 'INTERNAL_ERROR';

let lastContextCheck;
function checkKey(mapping) {
  return JSON.stringify([mapping?.accountId, mapping?.conversationId, mapping?.geminiConversationId, mapping?.syncVersion, mapping?.lastSyncedAt, mapping?.contextCheckKind]);
}

let noticeTimer, noticeHovered = false, noticeFocused = false;
function scheduleNotice() {
  clearTimeout(noticeTimer);
  const toast = $('notice');
  if (!toast.hidden && !noticeHovered && !noticeFocused) {
    noticeTimer = setTimeout(() => notice(''), toast.dataset.tone === 'error' ? 6000 : 3000);
  }
}
function notice(message, error = false) {
  if ($('notice-text').textContent !== message) $('notice-text').textContent = message;
  $('notice').dataset.tone = error ? 'error' : 'info';
  $('notice').classList.toggle('error', error);
  $('notice').hidden = !message;
  if (!message) noticeHovered = noticeFocused = false;
  scheduleNotice();
}

let nextUpdateCheck = 0;
async function checkUpdates(force = false) {
  const button = $('check-updates'), link = $('download-update');
  if (button.disabled || (!force && (document.hidden || Date.now() < nextUpdateCheck))) return;
  button.disabled = true;
  button.setAttribute('aria-busy','true');
  nextUpdateCheck = Date.now() + 3600000;
  try {
    const update = await api('/api/updates/check', { force });
    const version = typeof update.latest === 'string' && /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(update.latest)
      ? update.latest : null;
    if (!version || !['available', 'current'].includes(update.status)) throw Error();
    if (Number.isFinite(update.nextCheckAt)) nextUpdateCheck = update.nextCheckAt;
    link.hidden = update.status !== 'available';
    button.dataset.available = String(!link.hidden);
    button.setAttribute('aria-label', button.textContent.trim() + (link.hidden ? '' : '，发现新版 v' + version) + '，点击检测最新版本');
    if (link.hidden) link.removeAttribute('href');
    else {
      link.href = `https://github.com/1290294212/gemini-bridge-for-antigravity/releases/download/v${version}/gemini-bridge-for-antigravity-${version}.zip`;
      link.textContent = `下载 v${version}`;
    }
    if (force) notice(link.hidden ? '暂无更新的正式版。' : '发现新版 v' + version + '，点击下载链接获取安装包。');
  } catch {
    if (force) notice('暂时无法检查更新，请稍后再试。', true);
  } finally { button.disabled = false; button.setAttribute('aria-busy','false'); }
}

function switchTab(tab) {
  activeTab = tabNames.includes(tab) ? tab : 'session';
  for (const name of tabNames) {
    const selected = activeTab === name;
    $(`tab-${name}`).classList.toggle('active', selected);
    $(`tab-${name}`).setAttribute('aria-selected', String(selected));
    $(`tab-${name}`).setAttribute('tabindex', selected ? '0' : '-1');
    $(`panel-${name}`).hidden = !selected;
  }
}

async function api(route, body = {}) {
  if (!window.sidecar?.fetch) throw Object.assign(new Error('Panel connection required'), { code: 'UNAUTHORIZED' });
  const response = await window.sidecar.fetch(route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  let value;
  try { value = await response.json(); } catch { throw Object.assign(new Error(), { code: 'INTERNAL_ERROR' }); }
  if (!response.ok) throw Object.assign(new Error(), {
    code: value?.error?.code || 'INTERNAL_ERROR', causeCode: value?.error?.causeCode,
  });
  return value;
}

async function action(callback, message, dialogId) {
  if (working) return;
  if (dialogId) $(`${dialogId}-error`).hidden = true;
  working = true; renderButtons();
  try {
    const result = await callback();
    const feedback = typeof result === 'string' ? result : message;
    if (feedback) notice(feedback);
    await load();
  } catch (error) {
    const code = codeOf(error);
    const cause = code === 'CONTEXT_CHECK_FAILED' && error.causeCode ? ' ' + humanError(error.causeCode) : '';
    const detail = humanError(code) + cause;
    if (dialogId && $(`${dialogId}-dialog`).open) {
      $(`${dialogId}-error`).textContent = detail;
      $(`${dialogId}-error`).hidden = false;
    } else notice(detail, true);
  }
  finally { working = false; renderButtons(); }
}

function option(select, value, label) {
  const element = document.createElement('option');
  element.value = value; element.textContent = label; select.append(element);
}

function activeBinding() {
  return state?.binding || state?.defaultBinding || null;
}

function currentMapping() {
  const saved = activeBinding(), mapping = state?.mapping;
  return saved && conversationId && mapping?.accountId === saved.accountId
    && mapping.conversationId === conversationId && mapping.model === saved.model
    && mapping.thinking === saved.thinking ? mapping : null;
}

function canResetMapping() {
  const mapping = currentMapping();
  return !working && !state?.closing && state?.host.status === 'idle' && state.host.canSwitch
    && !isSelectionDirty() && ['mapped', 'blocked'].includes(mapping?.status)
    && (mapping.status === 'blocked' || typeof mapping.geminiConversationId === 'string' && mapping.geminiConversationId.length > 0);
}

function canQueueSync(mapping) {
  return Boolean(mapping?.geminiConversationId)
    && (mapping.status === 'mapped' || mapping.blockedReason === 'history_changed');
}

function renderEditor() {
  $('selection-form').hidden = !selectionExpanded;
  $('edit-selection').setAttribute('aria-expanded', String(selectionExpanded));
  $('edit-selection').textContent = selectionExpanded ? '收起' : activeBinding() ? '编辑配置' : '配置';
}

function renderRequestLog() {
  const container = $('request-log');
  if (!container) return;
  const records = Array.isArray(state?.requestLog) ? state.requestLog.slice(0, 20) : [];
  const key = JSON.stringify(records);
  if (lastRequestLogKey === key) return;
  lastRequestLogKey = key;
  const openIds = new Set(), openDiagnostics = new Set();
  for (const row of container.children) {
    if (row.open) openIds.add(row.dataset.requestId);
    if ([...(row.children[1]?.children ?? [])].some(child => child.className === 'request-diagnostics' && child.open)) {
      openDiagnostics.add(row.dataset.requestId);
    }
  }
  container.replaceChildren();
  const number = new Intl.NumberFormat('en-US');
  const amount = (value, unit) => Number.isFinite(value) ? `${number.format(value)} ${unit}` : undefined;
  const compactNumber = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
  function byteMeasure(value) {
    if (!Number.isFinite(value)) return [];
    const exact = amount(value, 'B');
    if (value < 1024) return [exact];
    const inMegabytes = value >= 1024 ** 2;
    const size = value / (inMegabytes ? 1024 ** 2 : 1024);
    return [`${compactNumber.format(size)} ${inMegabytes ? 'MB' : 'KB'}`, exact];
  }
  const duration = value => value >= 1000 ? `${(value / 1000).toFixed(2)} s` : amount(value, 'ms');
  const completed = value => value === true ? '是' : value === false ? '否' : undefined;
  const lookup = (labels, code) => Object.hasOwn(labels, code) ? labels[code] : undefined;
  const modes = { full: '首次初始化', continued: '增量续接', resynced: '手动全量同步', context_check: '远端检查' };
  const reasons = { first_request: '首次建立映射', matched_history: '沿用已确认历史',
    account_catch_up: '从已确认的进度补齐缺少的会话历史', manual_sync: '用户安排同步',
    no_host_session: '宿主未提供会话 ID', receipt_check: '核对已保存的同步回执', connection_check: '确认原 Gemini 会话仍可续接' };
  const statuses = { running: ['请求中', 'running'], succeeded: ['成功', 'ok'],
    failed: ['失败', 'bad'], blocked: ['已拦截', 'warn'] };
  const failureLabels = {
    NATIVE_QUOTA_EXHAUSTED: 'Gemini 账号额度不足', NATIVE_QUOTA_INSUFFICIENT: 'Gemini 账号额度不足',
    BACKEND_RETRY_REQUIRED: '上一笔请求的重试保护已生效',
    CONTEXT_SYNC_REQUIRED: '本次无法确认安全续接', CONTEXT_CHECK_FAILED: '远端检查未通过',
    NATIVE_TURN_TIMEOUT: 'Gemini 响应超时', INVALID_TOOL_JSON: '工具回复格式有误',
  };
  const receiptFailures = { value: '回执内容不匹配', remote: '远端会话未确认', checkpoint: '同步进度未能确认' };
  const contextBlocks = { short_history: '宿主历史短于已确认历史', prefix_mismatch: '已确认历史内容有变化',
    unmatched_tool_result: '新增部分包含无法确认的消息或工具结果', empty_delta: '宿主尚未提供新增内容' };
  const deliveries = { detached: '连接断开', reattached: '已重新接入', written: '已写入宿主连接', undelivered: '未写入宿主连接' };
  const identityFailures = { mode_mismatch: '模型模式不符', attribution_mismatch: '归属模型不符',
    fallback: '上游启用回退', provider_reason: '上游报告降级', missing_identity: '缺少身份信息' };
  const attributionModels = { 'gemini-neon': 'Gemini Neon', 'gemini-carbon': 'Gemini Carbon',
    'gemini-hydrogen': 'Gemini Hydrogen', 'gemini-flash-lite': 'Gemini Flash Lite' };
  const thinking = { 0: '关闭', 1: '标准', 2: '深入', 4: '最高' };
  function textNode(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }
  function metrics(fields) {
    const list = textNode('dl', 'request-metrics');
    for (const [label, value, tooltip] of fields) {
      if (value === undefined || value === null || value === '') continue;
      const row = document.createElement('div');
      const reading = textNode('dd', '', value);
      if (tooltip) reading.title = tooltip;
      row.append(textNode('dt', '', label), reading);
      list.append(row);
    }
    return list;
  }
  for (const record of records) {
    const detail = textNode('details', 'request-detail');
    detail.dataset.requestId = record.id;
    detail.open = openIds.has(record.id);
    const summary = document.createElement('summary');
    const mode = record.mode === 'full' && record.reason === 'manual_sync' ? '手动全量初始化'
      : record.mode === 'context_check' && record.reason === 'receipt_check' ? '回执检查'
      : record.mode === 'continued' && record.reason === 'account_catch_up' ? '增量追平'
      : lookup(modes, record.mode) || (record.providerAttempts === 0 && record.status !== 'running' ? '未发送' : '');
    const [status, tone] = lookup(statuses, record.status) ?? ['未知', ''];
    detail.dataset.tone = tone || 'neutral';
    const title = textNode('span', 'request-title');
    title.append(textNode('span', 'request-number', `#${record.sequence}`), textNode('strong', `request-${tone}`, status));
    if (mode) title.append(textNode('span', 'request-mode', mode));
    const measures = textNode('span', 'request-measures');
    for (const [value, tooltip] of [byteMeasure(record.sentPromptBytes), [duration(record.totalMs)]]) {
      if (!value) continue;
      const reading = textNode('span', '', value);
      if (tooltip) reading.title = tooltip;
      measures.append(reading);
    }
    summary.append(title, measures);

    const expanded = textNode('div', 'request-expanded');
    const meta = [record.startedAt && date(record.startedAt), record.model && modelName(record.model),
      lookup(thinking, record.thinking)].filter(Boolean).join(' · ');
    if (meta) expanded.append(textNode('p', 'request-meta', meta));
    const brief = metrics([
      ['上游请求', amount(record.providerAttempts, '次')],
      ['新增消息', amount(record.newMessages, '条')],
      ['工具调用', amount(record.toolCalls, '次')],
    ]);
    if (brief.children.length) expanded.append(brief);
    if (record.code) {
      const problem = textNode('p', `request-problem request-${tone}`);
      problem.append(textNode('span', '', lookup(failureLabels, record.code) || humanError(record.code)));
      const copyText = [record.code, record.causeCode].filter(Boolean).join(' / ');
      const copy = rowButton('复制错误代码', async () => {
        try {
          await window.navigator.clipboard.writeText(copyText);
          copy.textContent = '已复制';
        } catch { copy.replaceWith(textNode('code', '', copyText)); }
      }, 'request-copy');
      problem.append(copy);
      expanded.append(problem);
    }

    const groups = [
      ['传输与响应', [
        ['最后一次连接', lookup({standard:'标准连接',new:'连接池 · 新建',reused:'连接池 · 已复用'}, record.connection)],
        ['宿主入站', ...byteMeasure(record.hostBytes)], ['全量文本对照', ...byteMeasure(record.fullPromptBytes)],
        ['实际出站载荷', ...byteMeasure(record.actualWireBytes)], ['首个响应头', duration(record.firstResponseMs)],
        ['响应文本', ...byteMeasure(record.responseBytes)], ['模型完成', completed(record.modelCompleted)],
        ['响应流结束', completed(record.wireEnded)], ['宿主交付', lookup(deliveries, record.delivery)],
        ['同步提示文本', ...byteMeasure(record.contextSyncPromptBytes)], ['检查提示文本', ...byteMeasure(record.contextCheckPromptBytes)],
      ]],
      ['上下文', [
        ['系统指令', lookup({ sections: '分区更新', whole: '完整发送', omitted: '未附正文' }, record.systemMode)],
        ['指令预估载荷', ...byteMeasure(record.systemSentBytes)],
        ['分区预估减少', ...byteMeasure(record.systemSavedBytes > 0 ? record.systemSavedBytes : null)],
        ['新增消息预估载荷', ...byteMeasure(record.deltaMessageBytes)],
        ['回执方式', lookup({ inline: '首轮合并', staged: '独立预同步' }, record.snapshotMode)],
        ['回复格式', lookup({ final: '直接正文', compact: '工具请求', legacy: '兼容旧格式' }, record.replyFormat)],
        ['格式纠正', lookup({ attempted: '已尝试一次', succeeded: '原会话纠正成功' }, record.jsonRepair)],
        ['历史消息', record.expectedHistoryMessages == null ? amount(record.historyMessages, '条') : undefined],
        ['已确认前缀 / 入站消息', Number.isFinite(record.expectedHistoryMessages) && Number.isFinite(record.historyMessages)
          ? `${number.format(record.expectedHistoryMessages)} / ${number.format(record.historyMessages)}` : undefined],
        ['本次附件', record.newImages > 0 ? amount(record.newImages, '项') : undefined],
        ['附件原始大小', ...(record.uploadedImageBytes > 0 ? byteMeasure(record.uploadedImageBytes) : [])],
        ['Gemini 会话', record.remoteConversationId], ['同步版本', record.syncVersion > 0 ? `v${record.syncVersion}` : undefined],
        ['方式原因', ['matched_history', 'first_request'].includes(record.reason) ? undefined : lookup(reasons, record.reason)],
      ]],
      ['失败线索', [
        ['错误代码', record.code], ['具体原因', record.causeCode], ['拦截原因', lookup(contextBlocks, record.contextBlockReason)],
        ['模型校验', lookup(identityFailures, record.identityFailure)], ['归属模型', lookup(attributionModels, record.attributionModel)],
        ['上游回退', record.fallback === 1 ? '是' : undefined],
        ['降级原因码', record.downgradeReason > 0 ? String(record.downgradeReason) : undefined],
        ['助手 JSON', lookup({ fenced: '匹配代码块', unframed: '未匹配代码块' }, record.jsonFraming)],
        ['解析游标（UTF-16）', Number.isSafeInteger(record.jsonCursor) ? String(record.jsonCursor) : undefined],
        ['待解析文本', ...byteMeasure(record.jsonPayloadBytes)],
        ['同步回执', lookup(receiptFailures, record.receiptFailure)], ['工具格式', record.toolProtocolReason],
      ]],
    ];
    const diagnosticBody = textNode('div', 'request-diagnostic-groups');
    for (const [label, fields] of groups) {
      const list = metrics(fields);
      if (!list.children.length) continue;
      const group = textNode('section', 'request-diagnostic-group');
      group.append(textNode('h4', '', label), list);
      diagnosticBody.append(group);
    }
    const diagnostics = textNode('details', 'request-diagnostics');
    diagnostics.open = openDiagnostics.has(record.id);
    diagnostics.append(textNode('summary', '', '查看诊断'), diagnosticBody);
    if (diagnosticBody.children.length) expanded.append(diagnostics);
    detail.append(summary, expanded);
    container.append(detail);
  }

}

function renderMapping() {
  const saved = activeBinding(), mapping = currentMapping();
  const mediaSynced = mapping?.nonReusableReason === 'media' && mapping.syncVersion > 0;
  $('mapping-account').textContent = saved
    ? `${name(accountById(saved.accountId))} · ${modelName(saved.model)} · ${saved.thinking === 2 ? '深入' : '标准'}`
    : '尚未配置接管账号';
  $('mapping-host-id').textContent = conversationId || '—';
  $('mapping-id').textContent = mapping?.geminiConversationId || mapping?.lastGeminiConversationId
    || (mediaSynced ? '服务未返回会话 ID' : '—');
  const status = !conversationId ? '未关联' : !saved ? '未配置'
    : mapping?.status === 'mapped' ? '已映射' : mapping?.status === 'busy' ? '请求中'
    : mapping?.status === 'blocked' ? '需确认同步'
    : mediaSynced ? '已同步（全量）' : '待建立';
  $('mapping-status').textContent = status;
  $('mapping-status').className = 'badge' + (status === '已映射' || status === '已同步（全量）'
    ? ' badge-ok' : status === '请求中' || status === '需确认同步' ? ' badge-warn' : '');
  const version = Number.isSafeInteger(mapping?.syncVersion) && mapping.syncVersion > 0 ? mapping.syncVersion : 0;
  $('mapping-version').textContent = version ? `v${version}` : '未初始化';
  for (const [id, field] of [['mapping-initialized', 'initializedAt'], ['mapping-last-sync', 'lastSyncedAt'],
    ['mapping-last-incremental', 'lastIncrementalAt']]) {
    $(id).textContent = mapping?.[field] ? date(mapping[field]) : '—';
  }
  if (mediaSynced && !mapping.lastIncrementalAt) $('mapping-last-incremental').textContent = '暂无（全量模式）';
  $('mapping-progress').textContent = version
    ? `已确认同步 ${mapping.syncedMessageCount ?? 0} 条宿主消息` : '尚未同步';
  const syncStatus = mapping?.initializePending ? '待全量同步'
    : mapping?.catchUpPending ? '待追平'
    : mapping?.status === 'blocked' ? '需确认'
    : version && (mapping?.status === 'mapped' || mapping?.status === 'busy') ? '已同步' : '未同步';
  $('sync-status').textContent = syncStatus;
  $('sync-status').className = 'badge' + (syncStatus === '已同步' ? ' badge-ok'
    : syncStatus === '未同步' ? '' : ' badge-warn');
  $('mapping-help').textContent = !conversationId ? '在 Antigravity 会话中打开面板后查看映射。'
    : !saved ? '先保存接管账号和模型，发送时建立对应映射。'
    : mapping?.initializePending ? '下次发送会在新的 Gemini 会话中完整同步最新上下文。'
    : mapping?.catchUpPending ? '下次发送时核对保存的进度，只补发这个账号缺少的会话历史。'
    : recoveryAction() === 'verify' ? '请在顶部校验并允许重试。下次发送仍需匹配已确认的历史。'
    : recoveryAction() === 'initialize' ? '已保留同步进度。远端检查不能解除本轮保护，不会自动全量发送。'
    : recoveryAction() === 'retry' ? '点击「允许重试」后，在原聊天中继续发送。'
    : mapping?.blockedReason === 'history_changed' ? '已保留上次同步进度。宿主历史重新匹配时可继续增量。'
    : mapping?.blockedReason === 'context_check_failed' ? '远端回执未确认，可手动再检查一次。'
    : mapping?.status === 'mapped' ? '直接发送或点「重新同步」，都会按已确认的进度增量续接。'
    : mapping?.status === 'busy' ? '当前请求处理中，完成后更新映射。'
    : mapping?.status === 'blocked' ? '无法确认安全续接，不会自动发送全量上下文。需要新建 Gemini 会话时，可取消映射。'
    : mediaSynced ? '上下文已完整同步。历史含图片，当前展示最近成功会话；下次发送仍全量同步。'
    : version ? '以上为最近成功同步进度；下次发送时创建并完整初始化。'
    : '下次发送时创建并完整初始化。';
}

function isSelectionDirty() {
  if (!state) return false;
  const saved = activeBinding();
  const current = selected();
  if (!saved) {
    return !!current.accountId && state.accounts.length > 0;
  }
  return current.accountId !== saved.accountId
    || current.model !== saved.model
    || current.thinking !== saved.thinking
    || current.connectionMode !== (state.connectionMode || 'standard');
}

function renderSelectionMeta() {
  if (!state) return;
  const saved = activeBinding();
  const dirty = !saved ? false : (editingSelection && isSelectionDirty());
  $('dirty-badge').hidden = !dirty;
  $('go-add-account').hidden = state.accounts.length > 0;
}

function accountsRenderKey() {
  const saved = activeBinding();
  return JSON.stringify({
    accounts: state.accounts.map(account => [
      account.id,
      name(account),
      account.status,
      account.subscription?.tier,
      account.quota?.updatedAt,
      account.quota?.freshness,
      account.quota?.staleReason,
      account.quota?.status,
      account.quota?.usageRows,
      refreshingAccounts.has(account.id),
    ]),
    selected: saved?.accountId,
  });
}

function updateOptions() {
  const saved = activeBinding();
  const key = accountsRenderKey();
  if (key !== lastAccountsKey) {
    const current = $('execution-account').value;
    $('execution-account').replaceChildren();
    option($('execution-account'), '', state.accounts.length ? '选择接管账号' : '请先添加账号');
    state.accounts.forEach(account => {
      option($('execution-account'), account.id, name(account) + (account.status === 'ready' ? '' : ' · 需重新授权'));
    });
    if (accountById(current)) $('execution-account').value = current;
    lastAccountsKey = key;
    renderAccounts();
  }
  if (!$('model').options.length) {
    for (const model of state.models) option($('model'), model.id, model.name);
  }
  const revision = JSON.stringify([saved, state.connectionMode]);
  if (!initialized || (!editingSelection && revision !== bindingRevision)) {
    if (saved && accountById(saved.accountId)) {
      $('execution-account').value = saved.accountId;
      $('model').value = saved.model; $('thinking').value = String(saved.thinking);
    } else {
      $('execution-account').value = state.accounts[0]?.id || '';
      $('model').value = state.models[0]?.id || 'gemini-neon'; $('thinking').value = '1';
    }
    initialized = true;
  }
  if (!modeEdited) $('connection-mode').value = state.connectionMode || 'standard';
  bindingRevision = revision;
  renderSelectionMeta();
}

function recoveryAction() {
  if (!conversationId) return null;
  if (currentMapping()?.blockedReason === 'request_failed') return state.recovery;
  if (state.lastError?.conversationId !== conversationId || state.lastError.notSent) return null;
  return state.recovery;
}

function renderBanners() {
  if (!state) return;
  const others = state.otherFailures ?? [];
  const reminder = $('other-failures');
  const detail = others.length ? `会话 ${others.join('、')} 有暂停的请求，请回到对应会话处理。` : '';
  if (reminder.textContent !== detail) reminder.textContent = detail;
  reminder.hidden = !others.length;
  const hasError = !!state.lastError || !!recoveryAction();
  $('circuit-banner').hidden = !hasError;
  if (hasError) {
    const errCode = state.lastError?.code || state.lastError?.error?.code;
    const errTime = state.lastError?.at ? `（${date(state.lastError.at)}）` : '';
    const mapping = currentMapping();
    const detail = recoveryAction() !== 'initialize' && mapping?.status === 'blocked' && !mapping.geminiConversationId && !mapping.syncVersion
      ? '首次初始化未完成。若要重新建立会话，请先取消映射。'
      : errCode ? humanError(errCode) : '上次请求已暂停，已保留同步进度。';
    const guidance = recoveryAction() === 'verify' ? ' 发送一次短查询核对原会话回执，不会重发任务。通过后请核对已完成的操作，再回原聊天继续。'
      : recoveryAction() === 'initialize' && isSelectionDirty() ? ' 请先保存或取消全局配置修改，再确认恢复操作。'
      : recoveryAction() === 'initialize'
      ? ' 无法确认上次执行结果。请先核对已完成的操作。初始化后下次发送将全量同步，消耗较多额度。'
      : '';
    $('circuit-message').textContent = detail + guidance + errTime;
  }
  const globalBusy = !conversationId && state.host.status === 'busy';
  const showBusy = globalBusy || (state.enabled && state.host.status !== 'idle');
  $('busy-banner').hidden = !showBusy;
  if (showBusy) {
    $('busy-title').textContent = globalBusy ? '其他会话尚未结束' : '当前会话受锁';
    const ids = state.host.busySessions?.join('、');
    $('busy-message').textContent = globalBusy
      ? `宿主报告会话${ids ? ' ' + ids : ''} 仍在运行或等待审批。请查看侧栏中带活动标记的对话，处理审批或结束回合后，配置会自动解锁。`
      : state.host.status === 'busy'
      ? '当前回合仍在执行或等待审批，已锁定通道与配置切换。'
      : '暂时无法确认会话状态，已锁定通道与配置切换。';
  }
}

function renderButtons() {
  if (!state) return;
  const saved = activeBinding();
  const canSwitch = state.host.canSwitch && !state.closing;
  const hasSelected = !!$('execution-account').value && !!$('model').value;
  const hasReadyAccount = state.accounts.some(account => account.status === 'ready');

  $('renew-route').hidden = !state.enabled;
  $('renew-route').disabled = working || !canSwitch || !state.enabled || accountById(saved?.accountId)?.status !== 'ready';
  $('mode-toggle').disabled = working || !canSwitch || (!state.enabled && !saved && !hasReadyAccount);
  if (pendingEnable) {
    $('apply-selection').textContent = '保存并启用接管';
    $('apply-selection').disabled = working || !canSwitch || !hasSelected;
  } else if (!saved || isSelectionDirty()) {
    $('apply-selection').textContent = '保存配置';
    $('apply-selection').disabled = working || !canSwitch || !hasSelected;
  } else {
    $('apply-selection').textContent = '已保存生效';
    $('apply-selection').disabled = true;
  }
  $('add-account').disabled = working;
  $('cancel').hidden = !conversationId || !state.enabled || state.host.status === 'idle';
  $('cancel').disabled = !conversationId || working || !saved;
  const mapping = currentMapping();
  const showCheck = Boolean(mapping?.geminiConversationId || mapping?.canCheckContext);
  $('check-context').hidden = !showCheck;
  $('check-context').disabled = !canResetMapping() || !mapping?.canCheckContext;
  $('context-check-hint').hidden = !showCheck;
  $('context-check-hint').textContent = !showCheck ? '' : !mapping.canCheckContext
    ? '当前映射无法进行远端检查。'
    : mapping.contextCheckKind === 'receipt' ? '发送短查询核对旧回执。补齐最新历史需在原对话继续发送。'
    : '发送短查询检查原会话能否续接。旧映射没有回执，无法核对历史内容。';
  if (showCheck && lastContextCheck?.key === checkKey(mapping)) $('context-check-hint').textContent = lastContextCheck.detail;
  $('initialize-context').hidden = !['mapped', 'blocked', 'busy'].includes(mapping?.status);
  $('initialize-context').disabled = !canResetMapping() || mapping?.initializePending === true;
  const verify = recoveryAction() === 'verify';
  $('retry').hidden = !verify && recoveryAction() !== 'retry';
  $('recover-context').hidden = recoveryAction() !== 'initialize';
  $('recover-context').disabled = !canResetMapping() || mapping?.initializePending === true;
  $('retry').textContent = verify ? '校验并允许重试' : '允许重试';
  $('retry').disabled = working || !canSwitch || $('retry').hidden || (verify && !canResetMapping());
  $('reset-mapping').disabled = !canResetMapping();
  $('sync-context').disabled = !canResetMapping() || !canQueueSync(mapping) || mapping?.initializePending === true;
  $('edit-selection').disabled = working || !canSwitch;
  $('connection-mode').disabled = working || !canSwitch;
  $('connection-hint').textContent = $('connection-mode').value === 'reuse'
    ? '按账号和会话独立复用。最多保留 8 条空闲连接，90 秒后释放。切换模式保留同步进度。'
    : '每次请求新建连接。切换模式保留同步进度。';
  renderEditor();
}

function modelLoadHint(issue) {
  const stage = issue.operation === 'loadCodeAssist' ? '宿主初始化' : '模型列表';
  const reason = ({proxy_lookup:'系统代理查询失败',unsupported_proxy:'代理方式暂不支持',network:'网络连接失败', timeout:'连接超时', invalid_response:'响应无效或列表为空',
    too_large:'响应过大'})[issue.reason] || issue.reason;
  const hint = ['HTTP 401','HTTP 403'].includes(issue.reason) ? '请检查 Antigravity 登录和模型权限。'
    : issue.reason === 'HTTP 429' ? '请稍后再试。' : '请检查网络，空闲时可重新连接接管通道。';
  return stage + '失败（' + reason + '）。' + hint + '无需初始化上下文。';
}

function renderState() {
  const saved = activeBinding();
  if (state.enabled || saved || !state.accounts.some(account => account.status === 'ready')) {
    pendingEnable = false;
  }
  updateOptions();

  const isPending = !state.enabled && pendingEnable;
  $('channel-card').classList.toggle('is-enabled', !!state.enabled);
  $('channel-card').classList.toggle('is-pending', isPending);

  const issue = state.enabled && state.host.modelIssue;
  $('model-issue').hidden = !issue;
  $('model-issue').textContent = issue
    ? '宿主模型加载失败 · ' + issue.operation + ' · ' + issue.reason + ' · ' + issue.attempts + ' 次尝试 · ' + date(issue.at)
      + '。发生在模型生成前，未进入插件的聊天不会出现在列表中。' : '';
  if (state.enabled) {
    $('mode-title').textContent = 'Gemini 全局接管';
    $('mode-help').textContent = !saved ? '请先选择可用账号并保存配置。'
      : issue ? (['failed','paused','unconfirmed'].includes(state.host.route) ? '自动续接已暂停。' : '') + modelLoadHint(issue)
      : state.host.route === 'paused' ? '已收到迟到的宿主请求。自动续接仍暂停，空闲时重新连接可恢复。'
      : ['unconfirmed','failed'].includes(state.host.route)
      ? '未能确认宿主请求到达，可能使用原生额度。自动续接已暂停，请在空闲时重新连接。'
      : '通道状态依据近期宿主流量。具体对话是否经过 Bridge，请查看请求日志。';
  } else if (isPending) {
    $('mode-title').textContent = '待保存配置后启用';
    $('mode-help').textContent = '请在下方确认账号、模型与思考档位，点击「保存并启用接管」立即生效。';
  } else {
    $('mode-title').textContent = 'Antigravity 原生';
    $('mode-help').textContent = saved
      ? '当前使用 Antigravity 原生通道，开启总开关即可由 Gemini 接管所有对话。'
      : '当前使用 Antigravity 原生通道。打开总开关并保存配置后，将自动接管所有对话。';
  }

  $('mode-toggle').setAttribute('aria-checked', String(!!state.enabled || isPending));

  const showTakeover = !!state.enabled && !!saved;
  $('takeover-indicator').hidden = !showTakeover;
  if (showTakeover) {
    const route = state.host.route;
    const loading = route === 'observed' && state.host.catalogReady === false;
    $('takeover-indicator').classList.toggle('uncertain', route !== 'observed' || loading || !!issue);
    $('takeover-indicator').classList.toggle('model-error', !!issue);
    $('takeover-text').textContent = issue ? '接管待确认 · 模型加载失败'
      : loading ? '通道已连接 · 等待模型列表' : ({
      observed: '接管已开启 · 近期收到宿主请求',
      paused: '近期收到请求 · 续接暂停',
      stale: '接管待确认 · 等待空闲续接',
      failed: '接管待确认 · 续接失败',
      unconfirmed: '接管待确认 · 未收到请求',
    })[route] || '接管已开启 · 等待宿主请求';
  }

  $('host-status').textContent = ({
    idle: '会话空闲，可以切换',
    busy: conversationId ? '回合执行中，配置已锁定' : '其他会话未结束，全局配置已锁定',
    unknown: '暂时无法确认会话状态',
  })[state.host.status] || '正在核对状态';
  $('host-dot').className = 'dot ' + (({ idle: 'ready', busy: 'busy' })[state.host.status] || '');
  $('session-id').textContent = conversationId ? conversationId.slice(0, 8) : '全局面板';

  const account = saved && accountById(saved.accountId);
  const modelSummary = saved && `${modelName(saved.model)} · ${saved.thinking === 2 ? '深入' : '标准'}`;
  $('header-binding-pill').textContent = saved ? `${name(account)} · ${modelSummary}` : '尚未配置';
  $('current-binding').hidden = !saved;
  $('binding-empty').hidden = !!saved;
  if (saved) {
    $('binding-email').textContent = account?.email || name(account);
    renderTier($('binding-tier'), account);
    $('binding-model').textContent = modelSummary;
    $('binding-connection').textContent = state.connectionMode === 'reuse' ? 'HTTP/2 连接池' : '标准连接';
  }
  $('binding-status').textContent = saved ? (state.enabled ? '已配置' : '已保存') : '尚未配置';
  $('binding-status').className = 'badge ' + (saved ? (state.enabled ? 'badge-ok' : 'badge-accent') : '');

  $('accounts-count').textContent = String(state.accounts.length);
  $('accounts-alert-dot').hidden = !state.accounts.some(account => account.status !== 'ready');

  const requesting = state.request?.status === 'running';
  $('request-spinner').hidden = !requesting;
  $('request-card')?.classList?.toggle('is-running', requesting);
  if (requesting) {
    $('activity-origin').textContent = '请求中';
    $('activity-origin').className = 'badge badge-accent';
    $('activity').textContent = `${modelName(state.request.model)} · ${date(state.request.startedAt)} 开始 · 等待 Gemini 完整回复`;
  } else if (state.lastError) {
    $('activity-origin').textContent = '请求已停止';
    $('activity-origin').className = 'badge badge-danger';
    $('activity').textContent = humanError(state.lastError.code || state.lastError.error?.code);
  } else if (currentMapping()?.initializePending) {
    $('activity-origin').textContent = '待全量同步';
    $('activity-origin').className = 'badge badge-warn';
    $('activity').textContent = '下次发送会完整同步上下文到新的 Gemini 会话。';
  } else if (currentMapping()?.catchUpPending && currentMapping()?.status === 'mapped') {
    $('activity-origin').textContent = '待追平';
    $('activity-origin').className = 'badge badge-warn';
    $('activity').textContent = '下次发送时从该账号上次确认的进度继续。';
  } else if (state.lastReply) {
    $('activity-origin').textContent = 'Gemini API';
    $('activity-origin').className = 'badge badge-ok';
    const recent = state.lastReply;
    const toolsText = recent.toolNames?.length ? ` · 调用 ${recent.toolNames.length} 项原生工具` : '';
    const session = recent.session;
    const reduction = session?.fullBytes > 0
      ? Math.floor(1000 * Math.max(0, 1 - session.wireBytes / session.fullBytes)) / 10 : 0;
    const sessionText = session?.mode === 'continued'
      ? ` · ${session.reason === 'account_catch_up' ? '增量追平' : '会话续接'} · 提示文本减少 ${reduction}%`
      : session?.mode === 'resynced' ? (session.reusable ? ' · 完整上下文同步成功' : ' · 同步映射未提交，需手动确认恢复')
      : session?.mode === 'full' ? ' · 完整上下文' : '';
    $('activity').textContent = `${modelName(recent.model)} · ${date(recent.at || recent.completedAt || recent.timestamp)} · 已通过响应校验${toolsText}${sessionText}`;
  } else {
    $('activity-origin').textContent = '尚无请求';
    $('activity-origin').className = 'badge';
    $('activity').textContent = '开启并保存配置后，在 Antigravity 任意会话发送消息即可生效。';
  }

  const hasRecords = Boolean(state.requestLog?.length);
  const hasActivity = Boolean(requesting || state.lastError || state.lastReply || currentMapping()?.initializePending || currentMapping()?.catchUpPending);
  $('activity-origin').hidden = !hasActivity;
  $('activity').hidden = !hasActivity;
  $('request-log').hidden = !hasRecords;
  $('request-empty').hidden = hasRecords || requesting;
  renderBanners();
  renderMapping();
  renderRequestLog();
  renderButtons();
}

function rowButton(label, handler, className = '') {
  const button = document.createElement('button');
  button.textContent = label;
  button.type = 'button';
  if (className) button.className = className;
  button.onclick = handler;
  return button;
}

function badge(text, variant = '') {
  const el = document.createElement('span');
  el.className = 'badge' + (variant ? ' ' + variant : '');
  el.textContent = text;
  return el;
}

function quotaSlotRank(raw) {
  const key = String(raw?.label || '').trim().toLowerCase();
  if (key === 'current usage' || key === '当前窗口' || key.includes('5h') || key.includes('current')) return 0;
  if (key === 'weekly limit' || key === '周窗口' || key.includes('7d') || key.includes('week')) return 1;
  return 2;
}

function compactCountdown(value, now = Date.now()) {
  const end = Date.parse(value);
  if (!Number.isFinite(end)) return '—';
  if (end <= now) return '待刷新';
  const minutes = Math.ceil((end - now) / 60000);
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60), rest = minutes % 60;
  if (days) return `${days}天${hours ? `${hours}时` : ''}`;
  if (hours) return `${hours}时${rest ? `${rest}分` : ''}`;
  return `${rest}分`;
}

function quotaColor(remaining) {
  const hue = remaining <= 50 ? remaining * 1.02 : 51 + (remaining - 50) * 1.78;
  return `hsl(${hue.toFixed(2)} 70% 51%)`;
}

function renderTier(element, account) {
  const tier = tierLabel(account?.subscription?.tier);
  const tone = tier === 'Pro' ? 'pro' : tier === 'Ultra' ? 'ultra' : 'free';
  element.className = `badge badge-tier badge-tier-${tone}`;
  element.textContent = tier;
}

function renderAccountQuota(account, previous, current) {
  const quota = account.quota;
  const box = document.createElement('div');
  box.className = 'account-quota';

  const meta = document.createElement('div');
  meta.className = 'account-quota-meta';
  const freshnessEl = document.createElement('span');
  if (quota?.updatedAt) {
    const failed = quota.status === 'error';
    freshnessEl.className = 'freshness ' + (failed ? 'warn' : 'ok');
    freshnessEl.textContent = `采集：${date(quota.updatedAt)}` + (failed ? ' · 刷新失败' : '');
    freshnessEl.setAttribute('title', `${date(quota.updatedAt)} · ${timezone}`);
  } else {
    freshnessEl.className = 'freshness neutral';
    freshnessEl.textContent = '尚未采集';
  }
  const tierBadge = document.createElement('span');
  renderTier(tierBadge, account);
  meta.append(tierBadge, freshnessEl);
  box.append(meta);

  const rows = quota?.usageRows || [];
  const windows = document.createElement('div');
  windows.className = 'account-quota-windows';
  for (const [slot, windowLabel] of ['5H', '7D'].entries()) {
    const view = quotaView(rows.find(raw => quotaSlotRank(raw) === slot));
    current[slot] = view.percent;
    const win = document.createElement('div');
    win.className = 'quota-window';
    const fullTime = countdown(view.refreshAt) + (view.refreshAt ? ` · ${date(view.refreshAt)}` : '');
    win.setAttribute('title', `${windowLabel} · ${view.text} · ${fullTime}`);

    const label = document.createElement('span');
    label.className = 'quota-label';
    label.textContent = windowLabel;

    const track = document.createElement('div');
    track.className = 'quota-track' + (view.percent === null ? ' unknown' : '');
    track.setAttribute('aria-hidden', 'true');
    const percent = document.createElement('strong');
    percent.className = 'quota-percent';
    percent.textContent = view.text;
    if (view.percent !== null) {
      const fill = document.createElement('div');
      const color = quotaColor(view.percent);
      fill.className = 'quota-fill';
      fill.style.width = `${view.percent}%`;
      fill.style.backgroundColor = color;
      percent.style.color = `color-mix(in srgb, ${color} 66%, var(--text))`;
      track.append(fill);
      const prior = previous?.[slot];
      if (Number.isFinite(prior) && prior !== view.percent
        && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        const options = { duration: 260, easing: 'ease-out' };
        fill.animate?.([{ width: `${prior}%`, backgroundColor: quotaColor(prior) },
          { width: fill.style.width, backgroundColor: color }], options);
        percent.animate?.([{ color: `color-mix(in srgb, ${quotaColor(prior)} 66%, var(--text))` },
          { color: percent.style.color }], options);
      }
    }

    const time = document.createElement('span');
    time.className = 'quota-time';
    time.textContent = compactCountdown(view.refreshAt);

    win.append(label, track, percent, time);
    windows.append(win);
  }
  box.append(windows);
  return box;
}

const accountSort = $('account-sort');
const orderButton = $('account-order');
const sortPreference = 'geminiBridge.accountSort';
const directionPreference = 'geminiBridge.accountOrder';
let descending = false;
accountSort.value = 'default';
try {
  const key = window.localStorage?.getItem(sortPreference);
  if (['5h', '7d', 'reset5h', 'reset7d', 'collected'].includes(key)) {
    accountSort.value = key;
    descending = window.localStorage?.getItem(directionPreference) === 'desc';
  }
} catch { /* Storage may be unavailable in embedded views. */ }

function changeAccountSort() {
  if (accountSort.value === 'default') descending = false;
  try {
    window.localStorage?.setItem(sortPreference, accountSort.value);
    window.localStorage?.setItem(directionPreference, descending ? 'desc' : 'asc');
  } catch { /* Sorting remains available in the current view. */ }
  if (state) renderAccounts();
}
accountSort.onchange = changeAccountSort;
orderButton.onclick = () => {
  if (orderButton.disabled || accountSort.value === 'default') return;
  descending = !descending;
  changeAccountSort();
};

function orderedAccounts(accounts, selectedId, order, reverse) {
  const rank = account => {
    if (order === 'collected') return Date.parse(account.quota?.updatedAt);
    if (order === 'default') return 0;
    const slot = order.endsWith('7d') ? 1 : 0;
    const view = quotaView(account.quota?.usageRows?.find(row => quotaSlotRank(row) === slot));
    if (order.startsWith('reset')) return Date.parse(view.refreshAt);
    return view.percent;
  };
  // Sort a projection only. Preserve host order for ties and unknown values.
  return accounts.map(account => {
    const value = rank(account);
    const score = Number.isFinite(value) ? (reverse ? -value : value) : Infinity;
    return { account, value: account.id === selectedId ? -Infinity : score };
  }).sort((a, b) => a.value === b.value ? 0 : a.value - b.value).map(item => item.account);
}

function renderAccounts() {
  const previousQuota = displayedQuota;
  displayedQuota = new Map();
  const list = $('accounts-list'); list.replaceChildren();
  accountSort.disabled = !(state?.accounts?.length > 1);
  orderButton.disabled = accountSort.disabled || accountSort.value === 'default';
  orderButton.dataset.order = descending ? 'desc' : 'asc';
  orderButton.title = accountSort.value === 'default' ? '默认排序不区分方向'
    : descending ? '当前倒序，点击切换为正序' : '当前正序，点击切换为倒序';
  orderButton.setAttribute('aria-label', orderButton.title);
  if (!state?.accounts?.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = '添加本人 Google 账号，完成授权后即可使用。';
    list.append(empty);
    return;
  }
  const saved = activeBinding();
  for (const account of orderedAccounts(state.accounts, saved?.accountId, accountSort.value, descending)) {
    const isSelected = account.id === saved?.accountId;
    const row = document.createElement('div');
    row.className = 'account-row' + (isSelected ? ' selected' : '');

    const top = document.createElement('div'); top.className = 'account-head';
    const titleGroup = document.createElement('div'); titleGroup.className = 'account-title-group';
    const displayName = name(account);
    const title = document.createElement('span'); title.className = 'account-name'; title.textContent = displayName;
    titleGroup.append(title);
    if (account.email && account.email !== displayName) {
      const email = document.createElement('span');
      email.className = 'account-email';
      email.textContent = account.email;
      titleGroup.append(email);
    }
    if (isSelected) titleGroup.append(badge('当前配置', 'badge-accent'));

    const status = badge(account.status === 'ready' ? '已授权' : '需重新授权', account.status === 'ready' ? 'badge-ok' : 'badge-warn');
    top.append(titleGroup, status);

    const actions = document.createElement('div'); actions.className = 'account-actions';
    const isRefreshing = refreshingAccounts.has(account.id);
    const refreshBtn = rowButton(isRefreshing ? '刷新中…' : '刷新额度', () => refreshAccountQuota(account.id), 'quota-refresh-btn');
    refreshBtn.disabled = working || isRefreshing;
    refreshBtn.setAttribute('aria-label', `刷新 ${displayName} 的额度`);
    actions.append(
      rowButton('修改备注', () => {
        editAccountId = account.id;
        $('edit-note').value = account.note || '';
        $('edit-error').hidden = true;
        $('edit-dialog').showModal();
        $('edit-note').focus();
      }, 'account-note-btn'),
      refreshBtn,
      rowButton('重新授权', () => openLogin(account), 'account-reauth-btn'),
      rowButton('移除账号', () => {
        removeAccountId = account.id;
        $('remove-account-label').textContent = account.email && account.email !== displayName
          ? displayName + ' · ' + account.email : displayName;
        $('remove-current').hidden = !isSelected;
        keepMappingsInput.checked = true;
        updateRemovePrompt();
        $('remove-error').hidden = true;
        $('remove-dialog').showModal();
        $('cancel-remove').focus();
      }, 'account-remove-btn'),
    );

    const currentQuota = [];
    displayedQuota.set(account.id, currentQuota);
    row.append(top, renderAccountQuota(account, previousQuota.get(account.id), currentQuota), actions);
    list.append(row);
  }
}

async function refreshAccountQuota(accountId, { silent = false } = {}) {
  if (!accountId || refreshingAccounts.has(accountId)) return;
  const operation = Symbol();
  refreshingAccounts.set(accountId, operation);
  if (state) renderAccounts();
  try {
    await api('/api/account/quota', { accountId });
  } catch (error) {
    if (!silent && refreshingAccounts.get(accountId) === operation) notice(humanError(codeOf(error)), true);
  } finally {
    if (refreshingAccounts.get(accountId) === operation) {
      refreshingAccounts.delete(accountId);
      if (state) renderAccounts();
      await load();
    }
  }
}

async function fetchInitialQuotas() {
  if (document.hidden || !state?.accounts?.length) return;
  const targets = state.accounts.filter(account => account.status === 'ready' && !initialQuotaRequested.has(account.id));
  if (!targets.length) return;
  for (const account of targets) initialQuotaRequested.add(account.id);
  await Promise.allSettled(targets.map(account => refreshAccountQuota(account.id, { silent: true })));
}

async function load() {
  const epoch = ++loadEpoch;
  try {
    const value = await api('/api/state', { conversationId });
    if (epoch !== loadEpoch) return;
    $('connection-error').hidden = true;
    // Older sidecars could fall back to a different conversation on the same account.
    const local = entry => conversationId && entry?.conversationId === conversationId ? entry : null;
    state = { ...value, lastError: local(value.lastError), lastReply: local(value.lastReply) };
    renderState();
  } catch (error) {
    if (epoch !== loadEpoch) return;
    pendingEnable = false;
    if (state) {
      state.host = { ...state.host, status: 'unknown', canSwitch: false };
      state.request = { status: 'idle', startedAt: null, model: null };
      $('request-spinner').hidden = true;
      $('request-card')?.classList?.toggle('is-running', false);
      $('activity-origin').textContent = '状态未知';
      $('activity-origin').className = 'badge badge-warn';
      $('activity').textContent = '暂时无法确认当前请求状态。';
      $('takeover-indicator').classList.toggle('uncertain', true);
      $('takeover-indicator').classList.toggle('model-error', false);
      $('model-issue').hidden = true;
      $('takeover-text').textContent = '接管待确认 · 面板连接异常';
      $('host-status').textContent = '暂时无法确认会话状态';
      $('host-dot').className = 'dot';
      renderBanners();
      renderButtons();
    }
    const connection = $('connection-error');
    const message = '面板连接异常。' + humanError(codeOf(error));
    if (connection.textContent !== message) connection.textContent = message;
    connection.hidden = false;
  }
}

function selected() {
  return { accountId: $('execution-account').value, model: $('model').value, thinking: Number($('thinking').value),
    connectionMode: $('connection-mode').value };
}

for (const [index, name] of tabNames.entries()) {
  $(`tab-${name}`).onclick = () => switchTab(name);
  $(`tab-${name}`).addEventListener('keydown', event => {
    const next = event.key === 'ArrowLeft' ? tabNames[index - 1]
      : event.key === 'ArrowRight' ? tabNames[index + 1] : null;
    if (!next) return;
    event.preventDefault();
    switchTab(next);
    $(`tab-${next}`).focus();
  });
}
switchTab('session');
$('go-add-account').onclick = () => { switchTab('accounts'); openLogin(); };
for (const [event, active] of [['pointerenter', true], ['pointerleave', false]]) {
  $('notice').addEventListener(event, () => { noticeHovered = active; scheduleNotice(); });
}
for (const [event, active] of [['focusin', true], ['focusout', false]]) {
  $('notice').addEventListener(event, () => { noticeFocused = active; scheduleNotice(); });
}
$('notice-close').onclick = () => notice('');

$('selection-form').onsubmit = event => {
  event.preventDefault();
  const shouldEnable = pendingEnable;
  return action(async () => {
    const saved = activeBinding();
    const config = selected();
    if (!modeEdited) delete config.connectionMode;
    const updated = await api('/api/select', { ...(conversationId ? { conversationId } : {}), ...config });
    if (shouldEnable) {
      await api('/api/mode', { ...(conversationId ? { conversationId } : {}), enabled: true });
      pendingEnable = false;
    }
    editingSelection = false; modeEdited = false;
    selectionExpanded = false;
    lastAccountsKey = '';
    if (conversationId && saved && saved.accountId !== config.accountId) {
      return updated.mapping?.status === 'blocked' ? '已切换账号。旧映射已保留，请查看会话映射里的恢复说明。'
        : updated.mapping?.catchUpPending ? '已切换账号。下一条消息会核对旧映射，只补发该账号缺少的历史。'
        : updated.mapping?.status === 'unmapped' ? '已切换账号。下一条消息会为此账号建立 Gemini 会话并同步上下文。' : undefined;
    }
  }, shouldEnable
    ? '已保存配置并开启接管，请查看通道状态。'
    : (state?.enabled ? '配置已更新，后续对话将使用新配置。' : '配置已保存，开启总开关后生效。'));
};

$('edit-selection').onclick = () => {
  if (working || !state?.host.canSwitch || state.closing) return;
  if (selectionExpanded) { $('cancel-selection').onclick(); return; }
  selectionExpanded = true; renderEditor();
};
$('cancel-selection').onclick = () => {
  selectionExpanded = false; editingSelection = false; modeEdited = false; pendingEnable = false; bindingRevision = '';
  renderState();
};

for (const id of ['execution-account', 'model', 'thinking', 'connection-mode']) {
  $(id).onchange = () => {
    editingSelection = true;
    if (id === 'connection-mode') modeEdited = $('connection-mode').value !== (state.connectionMode || 'standard');
    renderSelectionMeta();
    renderButtons();
  };
}

$('renew-route').onclick = () => {
  if (!state?.enabled || $('renew-route').disabled) return;
  return action(() => api('/api/mode', { enabled:true, renew:true, conversationId }), '已重新设置通道，等待宿主请求。');
};
$('mode-toggle').onclick = () => {
  if (!state) return;
  const saved = activeBinding();
  if (!state.enabled && !saved) {
    pendingEnable = !pendingEnable;
    if (pendingEnable) { switchTab('session'); selectionExpanded = true; }
    renderState();
    return;
  }
  action(() => api('/api/mode', { ...(conversationId ? { conversationId } : {}), enabled: !state.enabled }));
};

$('recover-context').onclick = () => {
  if (recoveryAction() === 'initialize' && !$('recover-context').disabled) return $('initialize-context').onclick();
};
$('retry').onclick = () => {
  if ($('retry').disabled) return;
  if (recoveryAction() === 'verify' && canResetMapping()) {
    const { accountId, conversationId, model, thinking, geminiConversationId } = currentMapping();
    return action(() => api('/api/mapping/check', { accountId, conversationId, model, thinking, geminiConversationId, recover: true }),
      '已确认旧回执。请核对已完成的操作，再回原聊天继续。');
  }
  if (recoveryAction() !== 'retry') return;
  return action(() => api('/api/retry', { ...(conversationId ? { conversationId } : {}) }), '已允许重试，请在原聊天框继续发送消息。');
};
$('cancel').onclick = () => {
  if (!conversationId || $('cancel').disabled) return;
  return action(() => api('/api/cancel', { conversationId }), '已请求取消当前回合。');
};
$('check-context').onclick = () => {
  const mapping = currentMapping();
  if (!canResetMapping() || !mapping?.canCheckContext) return;
  const { accountId, conversationId, model, thinking, geminiConversationId } = mapping;
  return action(async () => {
    lastContextCheck = null;
    try { await api('/api/mapping/check', { accountId, conversationId, model, thinking, geminiConversationId }); }
    catch (error) { await load(); throw error; }
    lastContextCheck = { key: checkKey(mapping), detail: ['initialize', 'verify'].includes(recoveryAction())
      ? '远端检查通过，但无法确认失败轮次的结果，重试保护仍然生效。'
      : mapping.contextCheckKind === 'receipt'
      ? '最近检查已确认旧快照回执。下次发送时仍按同步进度补齐历史。'
      : '最近检查已确认原会话可续接。旧映射没有回执，历史内容未核对。' };
  },
    mapping.contextCheckKind === 'receipt'
      ? '远端已确认旧快照。此次仅核对旧回执，同步进度和已安排的操作保持原样。'
      : '原 Gemini 会话已通过续接检查。这条旧映射没有回执，历史内容未核对。');
};
function bindMappingConfirmation(id, allowed, submit, message) {
  const dialog = $(`${id}-dialog`);
  let target = null;
  $(id).onclick = () => {
    const mapping = currentMapping();
    if (!canResetMapping() || !allowed(mapping)) return;
    const { accountId, conversationId, model, thinking, geminiConversationId } = mapping;
    target = { accountId, conversationId, model, thinking, geminiConversationId };
    dialog.showModal();
  };
  $(`cancel-${id}`).onclick = () => { target = null; dialog.close(); };
  dialog.addEventListener('cancel', () => { target = null; });
  $(`confirm-${id}`).onclick = () => {
    const snapshot = target, mapping = currentMapping();
    target = null;
    dialog.close();
    if (!snapshot) return;
    if (!canResetMapping() || !allowed(mapping) || Object.keys(snapshot).some(key => snapshot[key] !== mapping[key])) {
      notice(humanError('MAPPING_CHANGED'), true);
      return;
    }
    return action(async () => {
      try { await submit(snapshot); } catch (error) { await load(); throw error; }
    }, message);
  };
}
bindMappingConfirmation('sync-context', mapping => canQueueSync(mapping) && !mapping.initializePending,
  snapshot => api('/api/mapping/sync', snapshot),
  '已安排增量追平。下次发送时核对已确认历史，再补发缺少的部分。');
bindMappingConfirmation('reset-mapping', () => true, snapshot => api('/api/mapping/reset', snapshot),
  '已取消当前映射，下次发送时新建 Gemini 会话并完整初始化。');
bindMappingConfirmation('initialize-context', mapping => !mapping.initializePending,
  snapshot => api('/api/mapping/initialize', { ...snapshot, confirmed: true }),
  '已安排全量同步。下次发送时会新建 Gemini 会话并完整同步最新上下文。');
$('add-account').onclick = () => openLogin();

function clearLoginUi() {
  clearInterval(loginPoll);
  clearTimeout(copyTimer);
  login = null;
  $('open-login').removeAttribute('href');
  $('login-expires').hidden = true;
  $('login-expires').textContent = '';
  $('copy-login-url').textContent = '复制链接';
}

function openLogin(account) {
  if (login) return;
  loginEpoch++;
  $('login-title').textContent = account ? '重新授权 Gemini 账号' : '添加 Gemini 账号';
  $('login-email').value = account?.email || ''; $('login-note').value = account?.note || '';
  $('login-form').dataset.replaceAccountId = account?.id || '';
  $('login-error').hidden = true; $('login-progress').hidden = true;
  $('login-expires').hidden = true; $('login-expires').textContent = '';
  $('login-email').disabled = !!account;
  $('start-login').disabled = false; $('login-dialog').showModal();
}

$('login-form').onsubmit = async event => {
  event.preventDefault(); $('start-login').disabled = true; $('login-error').hidden = true;
  const epoch = ++loginEpoch;
  try {
    const replaceAccountId = $('login-form').dataset.replaceAccountId;
    const started = await api('/api/account/login', {
      note: $('login-note').value, ...($('login-email').value ? { loginHint: $('login-email').value } : {}),
      ...(replaceAccountId ? { replaceAccountId } : {}),
    });
    if (epoch !== loginEpoch) {
      try { await api('/api/account/cancel-login', { loginId: started.loginId }); } catch {}
      return;
    }
    login = started;
    const url = new URL(login.authorizationUrl);
    if (url.protocol !== 'https:' || url.hostname !== 'accounts.google.com' || url.username || url.password) throw new Error();
    $('open-login').href = url.href; $('login-progress').hidden = false;
    $('login-status').textContent = '等待在浏览器完成授权…';
    const expiry = loginExpiryText(login.expiresAt);
    $('login-expires').textContent = expiry;
    $('login-expires').hidden = !expiry;
    loginPoll = setInterval(checkLogin, 1800);
  } catch (error) {
    if (epoch !== loginEpoch) return;
    $('login-error').textContent = humanError(codeOf(error)); $('login-error').hidden = false; $('start-login').disabled = false;
  }
};

$('copy-login-url').onclick = async () => {
  const url = login?.authorizationUrl;
  if (!url) return;
  try {
    if (window.navigator?.clipboard?.writeText) {
      await window.navigator.clipboard.writeText(url);
      $('copy-login-url').textContent = '已复制';
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => { $('copy-login-url').textContent = '复制链接'; }, 2000);
    }
  } catch {}
};

async function checkLogin() {
  if (!login) return;
  const currentId = login.loginId, epoch = loginEpoch;
  try {
    const result = await api('/api/account/login-status', { loginId: currentId });
    if (epoch !== loginEpoch || currentId !== login?.loginId) return;
    if (result.status === 'completed') {
      clearLoginUi();
      $('login-dialog').close(); lastAccountsKey = '';
      await load();
      await fetchInitialQuotas();
      notice($('login-form').dataset.replaceAccountId ? '账号已重新授权。' : '账号已添加，授权网页现在可以关闭。');
    } else if (!['pending', 'processing'].includes(result.status)) {
      clearLoginUi();
      $('login-status').textContent = result.status === 'cancelled' ? '授权已取消。' : humanError(result.errorCode);
      $('start-login').disabled = false;
    } else {
      $('login-status').textContent = result.status === 'processing' ? '正在核实 Google 账号…' : '等待在浏览器完成授权…';
      const expiry = loginExpiryText(login.expiresAt);
      $('login-expires').textContent = expiry;
      $('login-expires').hidden = !expiry;
    }
  } catch (error) {
    if (epoch === loginEpoch && currentId === login?.loginId) $('login-status').textContent = humanError(codeOf(error));
  }
}

async function closeLogin() {
  loginEpoch++;
  if (login) {
    try { await api('/api/account/cancel-login', { loginId: login.loginId }); } catch {}
  }
  clearLoginUi();
  $('callback-url').value = ''; $('login-dialog').close(); await load();
}

$('close-login').onclick = closeLogin; $('cancel-login').onclick = closeLogin;
$('login-dialog').addEventListener('cancel', event => { event.preventDefault(); closeLogin(); });
$('submit-callback').onclick = async () => {
  if (!login) return;
  try {
    await api('/api/account/callback', { loginId: login.loginId, callbackUrl: $('callback-url').value });
    $('callback-url').value = '';
    await checkLogin();
  } catch (error) {
    $('login-error').textContent = humanError(codeOf(error));
    $('login-error').hidden = false;
  }
};

$('edit-form').onsubmit = event => {
  event.preventDefault();
  action(async () => {
    await api('/api/account/rename', { accountId: editAccountId, note: $('edit-note').value });
    $('edit-dialog').close(); lastAccountsKey = '';
  }, '备注已保存。', 'edit');
};
$('cancel-edit').onclick = () => $('edit-dialog').close();
const removeDialog = $('remove-dialog');
const keepMappingsInput = $('keep-mappings');
function updateRemovePrompt() {
  const keep = keepMappingsInput.checked;
  $('remove-cost').dataset.purge = String(!keep);
  $('remove-cost').textContent = keep
    ? '重新添加并选用同一 Google 账号后，下次发送时会核对历史，优先增量追平。移除本身不消耗额度。'
    : '将同时清除该账号在本机的所有会话映射和同步进度，无法撤销。重新添加后继续旧会话需要全量同步，消耗较多额度。';
  $('confirm-remove').textContent = keep ? '确认移除' : '移除并清除映射';
}
keepMappingsInput.onchange = updateRemovePrompt;
$('cancel-remove').onclick = () => removeDialog.close();
removeDialog.addEventListener('cancel', event => {
  if ($('confirm-remove').disabled) event.preventDefault();
});
$('confirm-remove').onclick = () => {
  if (!removeDialog.open || !removeAccountId || working) return;
  const accountId = removeAccountId, keepMappings = keepMappingsInput.checked;
  return action(async () => {
    keepMappingsInput.disabled = $('confirm-remove').disabled = $('cancel-remove').disabled = true;
    try {
      await api('/api/account/remove', { accountId, keepMappings });
      initialQuotaRequested.delete(accountId);
      refreshingAccounts.delete(accountId);
      removeDialog.close();
      lastAccountsKey = ''; editingSelection = false; modeEdited = false;
    } finally {
      keepMappingsInput.disabled = $('confirm-remove').disabled = $('cancel-remove').disabled = false;
    }
  }, keepMappings ? '本机账号已移除，原有会话映射已保留。' : '本机账号及会话映射已移除。', 'remove');
};

const networkLabels = { good: '正常', slow: '延迟偏高', high: '高延迟', timeout: '超时', offline: '不可达' };
const networkServices = {
  'https://www.googleapis.com/oauth2/v4/token': 'Google 授权刷新',
  'https://oauth2.googleapis.com/token': 'Google OAuth',
  'https://accounts.google.com': 'Google 登录',
  'https://api.github.com': 'GitHub API',
  'https://daily-cloudcode-pa.googleapis.com/': '宿主模型',
  'https://cloudcode-pa.googleapis.com/': '宿主模型',
  'https://robinfrontend-pa.googleapis.com/': 'Gemini 对话与额度',
};
const networkModes = {
  direct:'系统路由', environment:'环境代理', system:'系统代理', mixed:'按地址分流',
  unsupported:'代理暂不支持', unknown:'暂未识别',
};
const regionNames = new Intl.DisplayNames(['zh-CN'], { type: 'region' });
let networkRequest;
function showNetwork(sample) {
  const rows = Array.isArray(sample.rows) ? sample.rows : [];
  const primary = rows[0];
  const region = /^[A-Z]{2}$/.test(sample.region) ? regionNames.of(sample.region) : '归属地未知';
  const ip = sample.ip || 'IP 未知';
  $('network-strip').dataset.tone = primary?.status || 'unknown';
  $('network-status').textContent = primary ? (networkLabels[primary.status] || '未知') +
    (Number.isFinite(primary.ms) ? ` · ${primary.ms} ms` : '') : '检测失败';
  $('network-identity').textContent = `${ip} · ${region}`;
  $('network-ip').textContent = ip;
  $('network-mode').textContent = networkModes[sample.mode] || networkModes.unknown;
  $('network-region').textContent = region;
  $('network-rows').replaceChildren();
  for (const row of rows) {
    const tr = document.createElement('tr');
    tr.dataset.tone = row.status;
    const address = document.createElement('td');
    const service = document.createElement('strong');
    service.textContent = networkServices[row.url] || 'HTTPS 服务';
    const url = document.createElement('small');
    url.textContent = row.url.replace(/^https:\/\//, '');
    url.title = row.url;
    const method = document.createElement('span');
    method.className = 'network-via';
    method.textContent = networkModes[row.mode] || networkModes.unknown;
    address.append(service, url, method);
    const status = document.createElement('td');
    const badge = document.createElement('span');
    badge.className = 'network-badge';
    badge.textContent = networkLabels[row.status] || '未知';
    status.append(badge);
    const latency = document.createElement('td');
    latency.textContent = Number.isFinite(row.ms) ? `${row.ms} ms` : '—';
    tr.append(address, status, latency);
    $('network-rows').append(tr);
  }
}
function checkNetwork(force = false) {
  if (networkRequest) return networkRequest;
  $('network-recheck').disabled = true;
  $('network-refresh').disabled = true;
  $('network-refresh').setAttribute('aria-busy', 'true');
  $('network-caption').textContent = '正在检测服务连接…';
  networkRequest = api('/api/network/check', { force }).then(sample => {
    showNetwork(sample);
    $('network-caption').textContent = 'HTTPS 耗时 · 不验证账号权限';
  }).catch(() => {
    showNetwork({});
    $('network-caption').textContent = '本次检测失败，请重试。';
  }).finally(() => {
    $('network-recheck').disabled = false;
    $('network-refresh').disabled = false;
    $('network-refresh').setAttribute('aria-busy', 'false');
    networkRequest = null;
  });
  return networkRequest;
}
function openNetwork() {
  if (!$('network-dialog').open) $('network-dialog').showModal();
  void checkNetwork(true);
}
$('network-open').onclick = openNetwork;
$('network-eye').onclick = openNetwork;
$('network-close').onclick = () => $('network-dialog').close();
$('network-refresh').onclick = () => checkNetwork(true);
$('network-recheck').onclick = () => checkNetwork(true);
void checkNetwork();

function pollVisible() {
  clearInterval(localPoll);
  if (!document.hidden) {
    load();
    localPoll = setInterval(load, 3000);
    return checkUpdates();
  }
}
document.addEventListener('visibilitychange', pollVisible);
$('check-updates').onclick = () => checkUpdates(true);
void checkUpdates();
setInterval(() => {
  if (document.hidden) return;
  if (state) renderAccounts();
  return checkUpdates();
}, 15000);
await load();
await fetchInitialQuotas();
pollVisible();

import { quotaView, countdown, humanError, tierLabel, loginExpiryText } from './format.mjs';

const $ = id => document.getElementById(id);
const conversationId = window.sidecar?.conversationId || null;
let state, working = false, editingSelection = false, initialized = false, bindingRevision = '';
let pendingEnable = false;
let lastAccountsKey = '', login = null, editAccountId = '', removeAccountId = '';
let localPoll, loginPoll, copyTimer;
let loginEpoch = 0;
let activeTab = 'session';
let loadEpoch = 0;
let selectionExpanded = false;
let lastRequestLogKey = '';
const tabNames = ['session', 'accounts', 'logs'];
const initialQuotaRequested = new Set();
const refreshingAccounts = new Set();

const date = value => Number.isFinite(Date.parse(value))
  ? new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value)) : '未知';
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const name = account => account?.note || account?.name || account?.email || '未选择账号';
const accountById = id => state?.accounts.find(account => account.id === id);
const modelName = id => state?.models.find(model => model.id === id)?.name || id || 'Gemini';
const codeOf = error => error?.code || 'INTERNAL_ERROR';

function notice(message, error = false) {
  $('notice-text').textContent = message;
  $('notice').classList.toggle('error', error);
  $('notice').hidden = !message;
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
  if (!response.ok) throw Object.assign(new Error(), { code: value?.error?.code || 'INTERNAL_ERROR' });
  return value;
}

async function action(callback, message) {
  if (working) return;
  working = true; renderButtons();
  try {
    await callback();
    if (message) notice(message);
    await load();
  } catch (error) { notice(humanError(codeOf(error)), true); }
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

function needsRecoverySync(mapping) {
  return mapping?.status === 'blocked'
    && !mapping.canCheckContext
    && (!mapping.geminiConversationId || !['request_failed', 'history_changed'].includes(mapping.blockedReason));
}

function renderEditor() {
  $('selection-form').hidden = !selectionExpanded;
  $('edit-selection').setAttribute('aria-expanded', String(selectionExpanded));
  $('edit-selection').textContent = selectionExpanded ? '收起' : activeBinding() ? '编辑' : '配置';
}

function renderRequestLog() {
  const container = $('request-log');
  if (!container) return;
  const records = Array.isArray(state?.requestLog) ? state.requestLog.slice(0, 20) : [];
  const key = JSON.stringify(records);
  if (lastRequestLogKey === key) return;
  lastRequestLogKey = key;
  const openIds = new Set([...container.children].filter(node => node.open).map(node => node.dataset.requestId));
  container.replaceChildren();
  const number = value => Number.isFinite(value) ? new Intl.NumberFormat('en-US').format(value) : '未测得';
  const bytes = value => Number.isFinite(value) ? `${number(value)} B` : '未测得';
  const duration = value => Number.isFinite(value) ? `${number(value)} ms` : '未测得';
  const pair = (left, right) => `${number(left)} / ${number(right)}`;
  const checked = value => value === true ? '通过' : value === false ? '未通过' : '未测得';
  const modes = { full: '首次初始化', continued: '增量续接', resynced: '手动全量同步', context_check: '远端上下文检查' };
  const reasons = { first_request: '首次建立映射', matched_history: '沿用已确认历史',
    manual_sync: '用户安排同步', no_host_session: '宿主未提供会话 ID', receipt_check: '核对已保存的同步回执' };
  const statuses = { running: '请求中', succeeded: '成功', failed: '失败', blocked: '已拦截' };
  const identityFailures = { mode_mismatch: '模型模式不符', attribution_mismatch: '归属模型不符',
    fallback: '上游启用回退', provider_reason: '上游报告降级', missing_identity: '缺少身份信息' };
  const attributionModels = { 'gemini-neon': 'Gemini Neon', 'gemini-carbon': 'Gemini Carbon',
    'gemini-hydrogen': 'Gemini Hydrogen', 'gemini-flash-lite': 'Gemini Flash Lite', unknown: '未知' };
  for (const record of records) {
    const detail = document.createElement('details');
    detail.className = 'request-detail';
    detail.dataset.requestId = record.id;
    detail.open = openIds.has(record.id);
    const summary = document.createElement('summary');
    const mode = record.mode === 'full' && record.reason === 'manual_sync' ? '手动重新初始化'
      : modes[record.mode] || (record.providerAttempts === 0 && record.status !== 'running' ? '未发送' : '等待测量');
    summary.textContent = `#${record.sequence} ${statuses[record.status] || '未知'} · ${mode} · ${bytes(record.sentPromptBytes)} · ${duration(record.totalMs)}`;
    const grid = document.createElement('dl'); grid.className = 'request-metrics';
    const fields = [
      ['时间', record.startedAt ? date(record.startedAt) : '未测得'],
      ['账号模型 / 思考', `${modelName(record.model)} / ${record.thinking === 2 ? '深入' : '标准'}`],
      ['请求方式', mode], ['方式原因', reasons[record.reason] || '未测得'],
      ['发送提示文本', bytes(record.sentPromptBytes)], ['全量对照文本', bytes(record.fullPromptBytes)],
      ['宿主入站请求', bytes(record.hostBytes)], ['上游请求载荷', bytes(record.actualWireBytes)],
      ['历史 / 新增消息', pair(record.historyMessages, record.newMessages)],
      ['历史图片 / 本次附件', pair(record.historyImages, record.newImages)],
      ['本次图片原始字节', bytes(record.uploadedImageBytes)], ['响应文本', bytes(record.responseBytes)],
      ['首个响应头', duration(record.firstResponseMs)], ['总耗时', duration(record.totalMs)],
      ['上游请求次数', number(record.providerAttempts)], ['工具调用数', number(record.toolCalls)],
      ['模型完成 / 流结束', `${checked(record.modelCompleted)} / ${checked(record.wireEnded)}`],
      ['上游回退', record.fallback === 1 ? '是' : record.fallback === 0 ? '否' : '未测得'],
      ['降级原因代码', number(record.downgradeReason)],
      ['身份校验失败', Object.hasOwn(identityFailures, record.identityFailure) ? identityFailures[record.identityFailure] : '未测得'],
      ['归属模型', Object.hasOwn(attributionModels, record.attributionModel) ? attributionModels[record.attributionModel] : '未测得'],
      ['Gemini 会话', record.remoteConversationId || '未测得'],
      ['同步版本', record.syncVersion ? `v${record.syncVersion}` : '未测得'],
    ];
    if (record.code) fields.push(['错误代码', record.code]);
    if (record.contextSyncPromptBytes != null) fields.push(['同步提示文本', bytes(record.contextSyncPromptBytes)]);
    if (record.contextCheckPromptBytes != null) fields.push(['检查提示文本', bytes(record.contextCheckPromptBytes)]);
    if (record.toolProtocolReason) fields.push(['格式错误原因', record.toolProtocolReason]);
    for (const [label, value] of fields) {
      const row = document.createElement('div'), term = document.createElement('dt'), description = document.createElement('dd');
      term.textContent = label; description.textContent = value;
      row.append(term, description); grid.append(row);
    }
    detail.append(summary, grid); container.append(detail);
  }
  if (!records.length) {
    const empty = document.createElement('p'); empty.className = 'hint'; empty.textContent = '尚无逐次记录；下一次请求会自动显示测量结果。';
    container.append(empty);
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
  const syncStatus = mapping?.syncPending ? '待同步'
    : mapping?.status === 'blocked' ? '需同步'
    : version && (mapping?.status === 'mapped' || mapping?.status === 'busy') ? '已同步' : '未同步';
  $('sync-status').textContent = syncStatus;
  $('sync-status').className = 'badge' + (syncStatus === '已同步' ? ' badge-ok'
    : syncStatus === '未同步' ? '' : ' badge-warn');
  $('mapping-help').textContent = !conversationId ? '在 Antigravity 会话中打开面板后查看映射。'
    : !saved ? '先保存接管账号和模型，发送时建立对应映射。'
    : mapping?.syncPending ? '下次发送时完整同步最新上下文，成功后恢复增量。'
    : mapping?.canAutoCheckContext ? '下次发送可先检查远端回执，再从已确认进度继续。'
    : mapping?.blockedReason === 'context_check_failed' ? '远端回执未确认。可手动再检查一次，或选择重新同步。'
    : mapping?.status === 'mapped' ? '历史匹配时只发送增量。怀疑上下文缺失时，可手动安排同步。'
    : mapping?.status === 'busy' ? '当前请求处理中，完成后更新映射。'
    : mapping?.status === 'blocked' ? '无法确认安全续接，不会自动发送全量上下文。请手动同步上下文，或取消映射后新建会话。'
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
    || current.thinking !== saved.thinking;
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
  const revision = JSON.stringify(saved);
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
  bindingRevision = revision;
  renderSelectionMeta();
}

function renderBanners() {
  if (!state) return;
  const hasError = !!state.lastError;
  $('circuit-banner').hidden = !hasError;
  if (hasError) {
    const errCode = state.lastError.code || state.lastError.error?.code;
    const errTime = state.lastError.at ? `（${date(state.lastError.at)}）` : '';
    const errCid = state.lastError.conversationId;
    const cidNote = errCid && errCid !== conversationId ? ` · 会话 ${errCid.slice(0, 8)}` : '';
    const countNote = state.circuitCount > 1 ? `（共 ${state.circuitCount} 个会话待重试）` : '';
    const mapping = currentMapping();
    const detail = needsRecoverySync(mapping) && !mapping.geminiConversationId && !mapping.syncVersion
      ? '首次初始化未完成。点击「重新同步」后，下一次发送将完整同步一次。'
      : humanError(errCode);
    $('circuit-message').textContent = detail + errTime + cidNote + countNote;
  }
  const showBusy = state.enabled && state.host.status !== 'idle';
  $('busy-banner').hidden = !showBusy;
  if (showBusy) {
    $('busy-message').textContent = state.host.status === 'busy'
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
  $('cancel').hidden = !state.enabled || state.host.status === 'idle';
  $('cancel').disabled = working || !saved;
  const mapping = currentMapping(), needsSync = needsRecoverySync(mapping);
  $('check-context').hidden = !mapping?.canCheckContext;
  $('check-context').disabled = !canResetMapping() || !mapping?.canCheckContext;
  $('retry').hidden = !state.lastError || mapping?.syncPending === true;
  $('retry').textContent = needsSync ? '重新同步' : '允许重试';
  $('retry').disabled = working || !canSwitch || (needsSync && (!canResetMapping() || mapping.syncPending));
  $('reset-mapping').disabled = !canResetMapping();
  $('sync-context').disabled = !canResetMapping() || currentMapping()?.syncPending === true;
  $('edit-selection').disabled = working || !canSwitch;
  renderEditor();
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

  if (state.enabled) {
    $('mode-title').textContent = 'Gemini 全局接管';
    $('mode-help').textContent = '后续所有新建与已有对话都自动由下方配置的 Gemini 账号和模型接管。';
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
    $('takeover-text').textContent = state.host.status === 'busy'
      ? 'Gemini 接管会话中 · 回合执行中'
      : 'Gemini 接管会话中';
  }

  $('host-status').textContent = ({
    idle: '会话空闲，可以切换',
    busy: '回合执行中，配置已锁定',
    unknown: '暂时无法确认会话状态',
  })[state.host.status] || '正在核对状态';
  $('host-dot').className = 'dot ' + (({ idle: 'ready', busy: 'busy' })[state.host.status] || '');
  $('session-id').textContent = conversationId ? conversationId.slice(0, 8) : '全局面板';

  const bindingSummary = saved
    ? `${name(accountById(saved.accountId))} · ${modelName(saved.model)} · ${saved.thinking === 2 ? '深入' : '标准'}`
    : '尚未配置';
  $('header-binding-pill').textContent = bindingSummary;
  $('binding-status').textContent = saved ? (state.enabled ? '接管中' : '已保存') : '尚未配置';
  $('binding-status').className = 'badge ' + (saved ? (state.enabled ? 'badge-ok' : 'badge-accent') : '');
  $('current-binding').textContent = saved
    ? `当前配置：${bindingSummary}`
    : '选择要用于接管对话的 Gemini 账号、模型与思考档位。';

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
  } else if (currentMapping()?.syncPending) {
    $('activity-origin').textContent = '待同步';
    $('activity-origin').className = 'badge badge-warn';
    $('activity').textContent = '下次发送时完整同步一次，成功后恢复增量。';
  } else if (state.lastReply) {
    $('activity-origin').textContent = 'Gemini API';
    $('activity-origin').className = 'badge badge-ok';
    const recent = state.lastReply;
    const toolsText = recent.toolNames?.length ? ` · 调用 ${recent.toolNames.length} 项原生工具` : '';
    const session = recent.session;
    const reduction = session?.fullBytes > 0
      ? Math.floor(1000 * Math.max(0, 1 - session.wireBytes / session.fullBytes)) / 10 : 0;
    const sessionText = session?.mode === 'continued'
      ? ` · 会话续接 · 提示文本减少 ${reduction}%`
      : session?.mode === 'resynced' ? (session.reusable ? ' · 完整上下文同步成功' : ' · 同步映射未提交，需手动确认恢复')
      : session?.mode === 'full' ? ' · 完整上下文' : '';
    $('activity').textContent = `${modelName(recent.model)} · ${date(recent.at || recent.completedAt || recent.timestamp)} · 已通过响应校验${toolsText}${sessionText}`;
  } else {
    $('activity-origin').textContent = '尚无请求';
    $('activity-origin').className = 'badge';
    $('activity').textContent = '开启并保存配置后，在 Antigravity 任意会话发送消息即可生效。';
  }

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

function renderAccountQuota(account) {
  const quota = account.quota;
  const box = document.createElement('div');
  box.className = 'account-quota';

  const head = document.createElement('div');
  head.className = 'account-quota-head';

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
  meta.append(badge(tierLabel(account.subscription?.tier)), freshnessEl);

  const isRefreshing = refreshingAccounts.has(account.id);
  const refreshBtn = rowButton(isRefreshing ? '刷新中…' : '↻ 刷新', () => refreshAccountQuota(account.id), 'quota-refresh-btn');
  refreshBtn.disabled = working || isRefreshing;
  refreshBtn.setAttribute('aria-label', `刷新 ${name(account)} 的额度`);
  head.append(meta, refreshBtn);
  box.append(head);

  const rows = quota?.usageRows || [];
  if (rows.length) {
    const windows = document.createElement('div');
    windows.className = 'account-quota-windows';
    for (const raw of rows) {
      const view = quotaView(raw);
      const win = document.createElement('div');
      win.className = 'quota-window';

      const winHead = document.createElement('div');
      winHead.className = 'quota-window-head';
      const label = document.createElement('span');
      label.textContent = view.label;
      const percent = document.createElement('strong');
      percent.textContent = view.text;
      winHead.append(label, percent);

      const track = document.createElement('div');
      track.className = 'quota-track' + (view.percent === null ? ' unknown' : '');
      if (view.percent !== null) {
        const fill = document.createElement('div');
        fill.className = 'quota-fill' + (view.percent >= 85 ? ' high' : '');
        fill.style.width = view.percent + '%';
        track.append(fill);
      }

      const time = document.createElement('div');
      time.className = 'quota-time';
      time.textContent = countdown(view.refreshAt) + (view.refreshAt ? ` · ${date(view.refreshAt)}` : '');

      win.append(winHead, track, time);
      windows.append(win);
    }
    box.append(windows);
  } else {
    const empty = document.createElement('p');
    empty.className = 'account-quota-empty';
    empty.textContent = '尚未获得可显示的官方额度，可点击右上角手动刷新。';
    box.append(empty);
  }

  return box;
}

function renderAccounts() {
  const list = $('accounts-list'); list.replaceChildren();
  if (!state?.accounts?.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = '添加本人 Google 账号，完成授权后即可使用。';
    list.append(empty);
    return;
  }
  const saved = activeBinding();
  for (const account of state.accounts) {
    const isSelected = account.id === saved?.accountId;
    const row = document.createElement('div');
    row.className = 'account-row' + (isSelected ? ' selected' : '');

    const top = document.createElement('div'); top.className = 'account-head';
    const titleGroup = document.createElement('div'); titleGroup.className = 'account-title-group';
    const title = document.createElement('span'); title.className = 'account-name'; title.textContent = name(account);
    titleGroup.append(title);
    if (isSelected) titleGroup.append(badge('当前配置', 'badge-accent'));

    const status = badge(account.status === 'ready' ? '已授权' : '需重新授权', account.status === 'ready' ? 'badge-ok' : 'badge-warn');
    top.append(titleGroup, status);

    const email = document.createElement('div'); email.className = 'account-email'; email.textContent = account.email;

    const actions = document.createElement('div'); actions.className = 'account-actions';
    actions.append(
      rowButton('修改备注', () => {
        editAccountId = account.id;
        $('edit-note').value = account.note || '';
        $('edit-dialog').showModal();
        $('edit-note').focus();
      }),
      rowButton('重新授权', () => openLogin(account)),
      rowButton('移除', () => {
        removeAccountId = account.id;
        $('remove-account-label').textContent = name(account) + ' · ' + account.email;
        $('remove-dialog').showModal();
      }),
    );

    row.append(top, email, renderAccountQuota(account), actions);
    list.append(row);
  }
}

async function refreshAccountQuota(accountId, { silent = false } = {}) {
  if (!accountId || refreshingAccounts.has(accountId)) return;
  refreshingAccounts.add(accountId);
  if (state) renderAccounts();
  try {
    await api('/api/account/quota', { accountId });
  } catch (error) {
    if (!silent) notice(humanError(codeOf(error)), true);
  } finally {
    refreshingAccounts.delete(accountId);
    await load();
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
    state = value;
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
      $('host-status').textContent = '暂时无法确认会话状态';
      $('host-dot').className = 'dot';
      renderBanners();
      renderButtons();
    }
    notice(humanError(codeOf(error)), true);
  }
}

function selected() {
  return { accountId: $('execution-account').value, model: $('model').value, thinking: Number($('thinking').value) };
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
$('notice-close').onclick = () => notice('');

$('selection-form').onsubmit = event => {
  event.preventDefault();
  const shouldEnable = pendingEnable;
  return action(async () => {
    await api('/api/select', { ...(conversationId ? { conversationId } : {}), ...selected() });
    if (shouldEnable) {
      await api('/api/mode', { ...(conversationId ? { conversationId } : {}), enabled: true });
      pendingEnable = false;
    }
    editingSelection = false;
    selectionExpanded = false;
    lastAccountsKey = '';
  }, shouldEnable
    ? '已保存配置，Gemini 正在接管所有对话。'
    : (state?.enabled ? '配置已更新，后续对话将使用新配置。' : '配置已保存，开启总开关后生效。'));
};

$('edit-selection').onclick = () => {
  if (working || !state?.host.canSwitch || state.closing) return;
  if (selectionExpanded) { $('cancel-selection').onclick(); return; }
  selectionExpanded = true; renderEditor();
};
$('cancel-selection').onclick = () => {
  selectionExpanded = false; editingSelection = false; pendingEnable = false; bindingRevision = '';
  renderState();
};

for (const id of ['execution-account', 'model', 'thinking']) {
  $(id).onchange = () => { editingSelection = true; renderSelectionMeta(); renderButtons(); };
}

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

$('retry').onclick = () => {
  if (currentMapping()?.syncPending) return;
  if (needsRecoverySync(currentMapping())) return queueContextSync();
  return action(() => api('/api/retry', { ...(conversationId ? { conversationId } : {}) }), '已允许重试，请在原聊天框继续发送消息。');
};
$('cancel').onclick = () => action(() => api('/api/cancel', { ...(conversationId ? { conversationId } : {}) }), '已请求取消当前回合。');
$('reset-mapping').onclick = () => {
  if (!canResetMapping()) return;
  const { accountId, conversationId, model, thinking, geminiConversationId } = currentMapping();
  return action(async () => {
    try {
      await api('/api/mapping/reset', { accountId, conversationId, model, thinking, geminiConversationId });
    } catch (error) {
      await load();
      throw error;
    }
  }, '已取消当前映射，下次发送时新建 Gemini 会话并完整初始化。');
};
function queueContextSync() {
  if (!canResetMapping() || currentMapping()?.syncPending) return;
  const { accountId, conversationId, model, thinking, geminiConversationId } = currentMapping();
  return action(async () => {
    try {
      await api('/api/mapping/sync', { accountId, conversationId, model, thinking, geminiConversationId });
    } catch (error) { await load(); throw error; }
  }, '已安排上下文同步。下次发送时同步最新完整上下文，随后恢复增量。');
}
$('sync-context').onclick = queueContextSync;
$('check-context').onclick = () => {
  const mapping = currentMapping();
  if (!canResetMapping() || !mapping?.canCheckContext) return;
  const { accountId, conversationId, model, thinking, geminiConversationId } = mapping;
  return action(() => api('/api/mapping/check', { accountId, conversationId, model, thinking, geminiConversationId }),
    mapping.blockedReason === 'history_changed'
      ? '远端已确认保存过上下文。当前宿主历史仍需核对。'
      : '已确认远端上下文回执，沿用本机已确认的同步进度。');
};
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
      notice('账号已添加，授权网页现在可以关闭。');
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
  }, '备注已保存。');
};
$('cancel-edit').onclick = () => $('edit-dialog').close();
$('cancel-remove').onclick = () => $('remove-dialog').close();
$('confirm-remove').onclick = () => action(async () => {
  await api('/api/account/remove', { accountId: removeAccountId });
  initialQuotaRequested.delete(removeAccountId);
  $('remove-dialog').close();
  lastAccountsKey = ''; editingSelection = false;
}, '本机账号已移除。');

function pollVisible() {
  clearInterval(localPoll);
  if (!document.hidden) {
    load();
    localPoll = setInterval(load, 3000);
  }
}
document.addEventListener('visibilitychange', pollVisible);
setInterval(() => { if (!document.hidden && state) renderAccounts(); }, 15000);
await load();
await fetchInitialQuotas();
pollVisible();

export function quotaView(row = {}) {
  const value = row.percentMeaning === 'used' && Number.isFinite(row.providerPercent) &&
    row.providerPercent >= 0 && row.providerPercent <= 100 ? (1000 - Math.round(row.providerPercent * 10)) / 10 : null;
  return {
    label: ({ 'Current usage': '当前窗口', 'Weekly limit': '周窗口' })[row.label] || row.label || '额度窗口',
    percent: value, text: value === null ? '比例未知' : `剩余 ${value}%`,
    refreshAt: row.timestampMeaning === 'window_refresh' && Number.isFinite(Date.parse(row.providerTimestamp))
      ? row.providerTimestamp : null,
  };
}

export function countdown(value, now = Date.now()) {
  const end = Date.parse(value);
  if (!Number.isFinite(end)) return '未提供刷新时间';
  if (end <= now) return '等待确认刷新';
  const minutes = Math.ceil((end - now) / 60000);
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60), rest = minutes % 60;
  return '约 ' + [days ? `${days} 天` : '', hours ? `${hours} 小时` : '', rest ? `${rest} 分钟` : '']
    .filter(Boolean).join(' ') + '后窗口刷新';
}

const errors = {
  BINDING_REQUIRED: '先选择账号和模型，再用于当前会话。',
  INVALID_SELECTION: '请选择有效的账号、模型和思考档位。',
  HOST_BUSY: '会话仍在生成、等待审批或执行工具，请等待或取消后再切换。',
  HOST_STATE_UNKNOWN: '暂时无法确认会话状态，请稍后再试。',
  HOST_STATUS_UNKNOWN: '暂时无法确认会话状态，请稍后再试。',
  HOST_RPC_FAILED: '宿主连接暂时不可用，请重新打开面板或稍后重试。',
  HOST_ALREADY_RUNNING: '这个插件已有运行中的实例，请使用已打开的面板。',
  NATIVE_ENDPOINT_UNAVAILABLE: '无法确认原生服务地址，请正常重启 Antigravity 后重试。',
  TURN_BUSY: '当前回合尚未结束，请等待或取消后再切换。',
  ACTIVE_TURN: '仍有回合在执行，请等待或取消后再切换。',
  ACCOUNT_BUSY: '账号仍被在途回合使用，请稍后再操作。',
  ACCOUNT_LOCKED: '账号正在授权或删除，请等待该操作结束。',
  ACCOUNT_NOT_FOUND: '这个账号已不存在，请重新选择。',
  ACCOUNT_ALREADY_EXISTS: '这个 Google 账号已经添加。需要更新授权时，请使用“重新授权”。',
  ACCOUNT_REAUTH_REQUIRED: 'Google 授权已失效，请重新授权。',
  ACCOUNT_IDENTITY_MISMATCH: '授权的账号与目标账号不一致，请选择原账号。',
  IDENTITY_NOT_VERIFIED: 'Google 没有返回完整的已验证身份，账号未保存。',
  IDENTITY_LOOKUP_FAILED: 'Google 身份服务暂时不可用，请稍后重试。',
  OAUTH_REFRESH_FAILED: '刷新授权时网络失败，请稍后重试。',
  MODEL_DOWNGRADE_REJECTED: 'Google 返回了不同的模型，本次请求已停止。请手动选择其他可用模型。',
  THINKING_MODE_MISMATCH: '返回的思考档位与选择不一致，本次请求已停止。',
  NATIVE_RATE_LIMITED: 'Gemini 当前受到限额限制，请查看额度与窗口刷新时间。',
  NATIVE_QUOTA_EXHAUSTED: 'Gemini 当前额度不足，请查看额度或稍后重试。',
  NATIVE_QUOTA_INSUFFICIENT: 'Gemini 当前额度不足，请查看额度或稍后重试。',
  NATIVE_AUTH_REJECTED: 'Gemini 拒绝了当前账号授权，请检查账号状态。',
  PROXY_RESOLUTION_FAILED: '无法读取系统代理设置，请稍后重新检测网络。',
  PROXY_UNSUPPORTED: '当前代理方式暂不支持，请查看网络连通性详情。',
  NATIVE_TURN_TIMEOUT: 'Gemini 响应没有按时完整结束，本次未完成的输出不会执行。',
  NATIVE_TURN_ABORTED: '本次 Gemini 请求已取消。',
  INVALID_TOOL_JSON: '模型返回的 JSON 无法解析，本轮回复未交给宿主执行。',
  INVALID_ASSISTANT_MESSAGE: '模型返回的内容格式不完整，本次请求已停止。',
  TOOL_ARGUMENT_SCHEMA_MISMATCH: '模型返回的工具参数不符合声明，本次没有执行。',
  INVALID_NATIVE_RESPONSE: 'Gemini 响应校验失败，请稍后重试。',
  CIRCUIT_OPEN: '上次请求失败，已阻止自动重试。确认会话空闲后点击“允许重试”。',
  RETRY_REQUIRED: '上次请求失败，确认空闲后请点击“允许重试”，再发送消息。',
  BACKEND_RETRY_REQUIRED: '自动重试已暂停，请在原会话查看恢复操作。',
  BACKEND_FAILED: '连接 Gemini 时发生错误，本次已停止，请检查账号和网络状态。',
  CONTINUATION_STALE_HANDLE: 'Gemini 续接已失效。若要重新建立会话，请先取消映射。',
  CONTINUATION_BUSY: '同一 Gemini 会话仍在请求中，请等待完成。',
  CONTEXT_SYNC_REQUIRED: '本次无法确认续接，已保留上次进度。宿主历史重新匹配时可继续增量。',
  CONTEXT_CHECK_FAILED: '远端检查未通过，已保留原映射和同步进度。',
  CONTEXT_CHECK_UNAVAILABLE: '当前映射缺少可用于检查的续接凭据。',
  UNSUPPORTED_MEDIA_CONTINUATION: '当前媒体无法确认续接，已保留原映射。',
  CONTINUATION_CAPACITY: '本地会话映射容量已满，已停止新建，不会自动丢弃已有映射。',
  CONTINUATION_STORAGE_INVALID: '本地映射记录校验失败，已停止，未自动全量初始化。',
  CONTINUATION_STORAGE_FAILED: '本地映射保存失败，本次已停止，请检查本机存储后重试。',
  MAPPING_SELECTION_CHANGED: '接管账号或配置已变化，已刷新状态，请核对后再试。',
  MAPPING_CHANGED: '会话映射已变化，已刷新状态，请核对后再试。',
  MAPPING_NOT_FOUND: '当前没有可重建的映射，下次发送时会完整初始化。',
  TOO_MANY_LOGINS: '已有多个授权窗口，请先完成或取消。',
  LOGIN_ALREADY_USED: '这个授权流程已完成或失效，请重新开始。',
  LOGIN_TIMEOUT: '授权链接已过期，请重新开始。',
  INVALID_LOGIN_STATE: '授权回调不匹配，请使用本次流程的完整回调地址。',
  INVALID_CALLBACK_URL: '回调地址无效，请粘贴本次授权的完整 localhost 地址。',
  LOGIN_DECLINED: 'Google 授权已取消。',
  UNAUTHORIZED: '面板连接已失效，请关闭面板后重新打开。',
  UNAUTHENTICATED: '面板连接已失效，请关闭面板后重新打开。',
  UNSUPPORTED_MEDIA: '当前附件类型尚不支持，请使用支持的图片或文本。',
  PROMPT_TOO_LARGE: '本次要发送的内容超过限制。请缩小本轮输入。',
};
const TIERS = {
  free: 'Free',
  pro: 'Pro',
  ultra: 'Ultra',
  plus: 'Plus',
  ultra_neon: 'Ultra',
};

export function tierLabel(tier) {
  return Object.hasOwn(TIERS, tier) ? TIERS[tier] : '套餐未知';
}

export function quotaFreshnessText(quota) {
  if (!quota?.updatedAt) return { text: '尚未采集', tone: 'neutral' };
  if (quota.freshness === 'fresh') return { text: '最近采集', tone: 'ok' };
  if (quota.staleReason === 'window_refresh_unconfirmed') {
    return { text: '等待确认窗口刷新', tone: 'warn' };
  }
  return { text: '上次数据已过期', tone: 'warn' };
}

export function quotaSummaryText(quota) {
  const rows = quota?.usageRows;
  if (!Array.isArray(rows) || !rows.length) {
    return quota?.updatedAt ? '额度比例未知' : '尚未采集额度';
  }
  const view = quotaView(rows[0]);
  return view.percent === null ? '额度比例未知' : `${view.label} ${view.text}`;
}

export function loginExpiryText(expiresAt, now = Date.now()) {
  const end = Date.parse(expiresAt);
  if (!Number.isFinite(end)) return '';
  if (end <= now) return '授权链接已过期，请重新生成';
  const minutes = Math.max(1, Math.ceil((end - now) / 60000));
  return `约 ${minutes} 分钟后过期`;
}

export const humanError = code => errors[code] || '操作失败，请稍后重试。';

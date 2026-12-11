import test from 'node:test';
import assert from 'node:assert/strict';
import {
  quotaView,
  countdown,
  humanError,
  tierLabel,
  quotaFreshnessText,
  quotaSummaryText,
  loginExpiryText,
} from '../panel/format.mjs';

test('quota display converts verified usage to remaining quota and preserves unknown values', () => {
  const row = { label: 'Current usage', providerPercent: 25.125, percentMeaning: 'used',
    timestampMeaning: 'window_refresh', providerTimestamp: '2026-12-12T00:00:00.000Z' };
  assert.deepEqual(quotaView(row), { label: '当前窗口', percent: 74.9, text: '剩余 74.9%',
    refreshAt: '2026-12-12T00:00:00.000Z' });
  assert.equal(quotaView({ ...row, providerPercent: 0 }).text, '剩余 100%');
  assert.equal(quotaView({ ...row, providerPercent: 100 }).text, '剩余 0%');
  assert.equal(quotaView({ ...row, providerPercent: null }).text, '比例未知');
  assert.equal(quotaView({ ...row, percentMeaning: 'unspecified' }).percent, null);
  assert.equal(quotaView({ ...row, providerPercent: 120 }).percent, null);
  assert.equal(countdown('2026-12-12T00:00:00Z', Date.parse('2026-12-12T00:00:00Z')), '等待确认刷新');
  assert.equal(countdown(null), '未提供刷新时间');
  assert.match(humanError('MODEL_DOWNGRADE_REJECTED'), /模型/);
  assert.equal(humanError('unknown-private-error-text'), '操作失败，请稍后重试。');
});

test('tier, freshness, summary and login expiry helpers stay conservative on unknown/expired inputs', () => {
  assert.equal(tierLabel('free'), 'Free');
  assert.equal(tierLabel('pro'), 'Pro');
  assert.equal(tierLabel('ultra'), 'Ultra');
  assert.equal(tierLabel('ultra_neon'), 'Ultra');
  assert.equal(tierLabel('unknown-tier'), '套餐未知');

  assert.deepEqual(quotaFreshnessText(null), { text: '尚未采集', tone: 'neutral' });
  assert.deepEqual(quotaFreshnessText({ updatedAt: '2026-12-11T00:00:00Z', freshness: 'fresh' }), {
    text: '最近采集', tone: 'ok',
  });
  assert.deepEqual(quotaFreshnessText({
    updatedAt: '2026-12-11T00:00:00Z',
    freshness: 'stale',
    staleReason: 'window_refresh_unconfirmed',
  }), { text: '等待确认窗口刷新', tone: 'warn' });
  assert.deepEqual(quotaFreshnessText({
    updatedAt: '2026-12-11T00:00:00Z',
    freshness: 'stale',
    staleReason: 'ttl_expired',
  }), { text: '上次数据已过期', tone: 'warn' });

  assert.equal(quotaSummaryText(null), '尚未采集额度');
  assert.equal(quotaSummaryText({ updatedAt: '2026-12-11T00:00:00Z', usageRows: [] }), '额度比例未知');
  assert.equal(quotaSummaryText({
    updatedAt: '2026-12-11T00:00:00Z',
    usageRows: [{ label: 'Current usage', providerPercent: 18, percentMeaning: 'used' }],
  }), '当前窗口 剩余 82%');

  const now = Date.parse('2026-12-11T03:00:00Z');
  assert.equal(loginExpiryText('2026-12-11T03:05:00Z', now), '约 5 分钟后过期');
  assert.equal(loginExpiryText('2026-12-11T02:59:00Z', now), '授权链接已过期，请重新生成');
  assert.equal(loginExpiryText(null, now), '');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import type { ModelShareItem } from '@aiusage/shared';
import { DEMO_OVERVIEW } from '../demo-data';
import { mergeModelShareItems } from './data';
import { publicModelLabel, receiptData, receiptSpan } from './receipt-data';
import { receiptFilename } from './receipt-export';

test('receipt calendar windows include both ends across leap days and ISO week-year boundaries', () => {
  for (const [period, anchor, start, end] of [
    ['daily', '2024-02-29', '2024-02-29', '2024-02-29'],
    ['weekly', '2023-01-01', '2022-12-26', '2023-01-01'],
    ['monthly', '2024-02-29', '2024-02-01', '2024-02-29'],
    ['yearly', '2024-12-31', '2024-01-01', '2024-12-31'],
    ['custom', '2023-12-01', '2023-12-01', '2024-02-29'],
  ] as const) assert.deepEqual(receiptSpan(period, anchor, end), { startDate: start, endDate: end });
  assert.equal(receiptSpan('daily', '2023-02-29'), null);
  assert.equal(receiptSpan('custom', '2024-01-01', '2023-12-31'), null);
});

function row(value: string, tokens: number, usd: number, priced = true, unverifiedUsd = 0): ModelShareItem {
  return { value, label: value, totalTokens: tokens, eventCount: 1, estimatedCostUsd: usd + unverifiedUsd,
    pricing: { knownUsd: usd, unverifiedUsd, pricedRows: Number(priced), totalRows: 1 } };
}
function overview(rows: ModelShareItem[]) {
  const tokens = rows.reduce((sum, r) => sum + r.totalTokens, 0);
  const covered = rows.reduce((sum, r) => sum + (r.pricing!.pricedRows ? r.totalTokens : 0), 0);
  return { ...DEMO_OVERVIEW, modelCostShare: rows, totalCostUsd: rows.reduce((n, r) => n + r.estimatedCostUsd, 0),
    costCoverage: { totalTokens: tokens, coveredTokens: covered, unpricedTokens: tokens - covered,
      explicitFreeTokens: 0, legacyUnknownTokens: 0, clientReportedEstimateUsd: 0, coveragePercent: covered / tokens * 100,
      snapshotDays: 1, completeSnapshotDays: 0, unverifiedSnapshotDays: 1, snapshotCompletenessPercent: 0, unpricedModels: [] },
    filters: { ...DEMO_OVERVIEW.filters, selection: { ...DEMO_OVERVIEW.filters.selection,
      startDate: '2026-01-01', endDate: '2026-01-01', deviceId: ['private@host'], project: ['/private/project'] } },
    tokenComposition: [{ usageDate: '2026-01-01', inputTokens: tokens, cachedInputTokens: 0,
      outputTokens: 0, cacheWriteTokens: 0, reasoningOutputTokens: 0, totalTokens: tokens }],
  };
}

test('model aliases, long tail, free, unpriced and legacy amounts reconcile without charging unknown rows', () => {
  const merged = mergeModelShareItems([row('DeepSeek-V4-Flash-0731', 1e11, 2), row('deepseek-v4-flash', 23, 0, false)]);
  assert.equal(merged.length, 1);
  const rows = [...merged, row('free', 2, 0), row('legacy', 3, 0, false, 4), row('one', 5, 3), row('two', 6, 1),
    row('long'.repeat(40), 7, 0, false)];
  const data = receiptData(overview(rows));
  assert.equal(data.lines.length, 5);
  assert.equal(data.lines.at(-1)?.model, null);
  assert.equal(data.lines.reduce((sum, r) => sum + r.tokens, 0), 100000000046);
  assert.deepEqual(data.total.pricing, { knownUsd: 6, unverifiedUsd: 4, pricedRows: 4, totalRows: 7 });
  assert.equal(data.total.tokens, data.kpis.totalTokens);
  assert.equal(data.partialSync, true);
  assert.doesNotMatch(JSON.stringify(data), /private@host|private\/project/);
  assert.equal(receiptData(overview([row('free', 0, 0)])).total.pricing.pricedRows, 1);
  assert.equal(receiptData(overview([row('unpriced', 1, 0, false)])).total.pricing.pricedRows, 0);
});

test('unreconciled aggregates and demo payloads cannot produce a receipt', () => {
  const base = overview([row('model', 3, 2)]);
  assert.throws(() => receiptData({ ...base, totalCostUsd: 8 }), /costs/);
  assert.throws(() => receiptData({ ...base, tokenComposition: [] }), /tokens/);
  assert.throws(() => receiptData(DEMO_OVERVIEW));
});

test('export names use actual dates and the paper sanitizes model fields containing sensitive identifiers', () => {
  assert.equal(receiptFilename({ startDate: '2026-01-01', endDate: '2026-01-01' }), 'aiusage-receipt-20260101.png');
  assert.equal(receiptFilename({ startDate: '2026-01-01', endDate: '2026-01-31' }), 'aiusage-receipt-20260101_20260131.png');
  for (const value of ['a@b.com', '/Users/alice/model', 'C:\\Users\\alice', 'https://example.com/model']) {
    assert.equal(publicModelLabel(value), '•••');
  }
  assert.equal(publicModelLabel('gateway/model'), 'gateway/model');
});

test('both paper layouts wrap long model labels and retain exact totals without printing private scope', async () => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { ReceiptPaper } = await import('../components/receipt/receipt-paper');
  const model = 'a'.repeat(120) + 'end';
  const data = receiptData(overview([row(model, 123456789012, 8), row('no-price', 1, 0, false)]));
  for (const locale of ['zh', 'en'] as const) {
    const svg = renderToStaticMarkup(createElement(ReceiptPaper, { locale, data, period: 'daily', labels: [], host: 'usage.example.org' }));
    assert.match(svg, /123,456,789,013/);
    assert.match(svg, /8\.00\*/);
    assert.match(svg, /end<\/text>/);
    assert.match(svg, /usage\.example\.org/);
    assert.match(svg, locale === 'en' ? /Known subtotal/ : /已知费用小计/);
    assert.doesNotMatch(svg, /private@host|private\/project|rc-machine|<button/);
  }
});

import type { ModelShareItem, OverviewResponse } from '@aiusage/shared';
import { overviewKpis } from './overview-kpis';
import { buildActivityHeatmapData, calculateActivityStreak } from './activity-heatmap-data';
import { getMetricAvailability } from './metric-availability';

export const periods = ['daily', 'weekly', 'monthly', 'yearly', 'custom'] as const;
export type Period = typeof periods[number];
export interface DateSpan { startDate: string; endDate: string }

export function receiptSpan(period: Period, anchor: string, end = anchor): DateSpan | null {
  const date = new Date(anchor + 'T00:00:00Z');
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  if (!Number.isFinite(date.getTime()) || iso(date) !== anchor) return null;
  const start = new Date(date);
  const finish = new Date(date);
  if (period === 'custom') {
    const last = new Date(end + 'T00:00:00Z');
    if (!Number.isFinite(last.getTime()) || iso(last) !== end || end < anchor) return null;
    return { startDate: anchor, endDate: end };
  }
  if (period === 'weekly') {
    start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
    finish.setTime(start.getTime());
    finish.setUTCDate(start.getUTCDate() + 6);
  } else if (period === 'monthly') {
    start.setUTCDate(1);
    finish.setUTCMonth(finish.getUTCMonth() + 1, 0);
  } else if (period === 'yearly') {
    start.setUTCMonth(0, 1);
    finish.setUTCMonth(11, 31);
  }
  return { startDate: iso(start), endDate: iso(finish) };
}

export interface ReceiptLine {
  model: string | null;
  tokens: number;
  pricing: NonNullable<ModelShareItem['pricing']>;
}

function combine(lines: ReceiptLine[]): ReceiptLine {
  return lines.reduce<ReceiptLine>((acc, row) => {
    acc.tokens += row.tokens;
    acc.pricing.knownUsd += row.pricing.knownUsd;
    acc.pricing.unverifiedUsd += row.pricing.unverifiedUsd;
    acc.pricing.pricedRows += row.pricing.pricedRows;
    acc.pricing.totalRows += row.pricing.totalRows;
    return acc;
  }, { model: null, tokens: 0, pricing: { knownUsd: 0, unverifiedUsd: 0, pricedRows: 0, totalRows: 0 } });
}

// Only model labels cross the default image boundary. A custom model can itself be a path or email.
export function publicModelLabel(value: string) {
  return /@|:\/\/|^[/~.]|[\\]|(?:^|\/)Users\/|(?:^|\/)home\//i.test(value) ? '•••' : value;
}

export function receiptData(ov: OverviewResponse) {
  const { startDate, endDate, ...selection } = ov.filters.selection;
  if (!startDate || !endDate || !ov.costCoverage) throw new Error('Incomplete overview');
  const kpis = overviewKpis(ov);
  const lines = ov.modelCostShare.map((item): ReceiptLine => {
    if (!item.pricing) throw new Error('Missing pricing provenance');
    return { model: publicModelLabel(item.label), tokens: item.totalTokens, pricing: item.pricing };
  }).sort((a, b) => b.pricing.knownUsd - a.pricing.knownUsd || b.tokens - a.tokens);
  const total = combine(lines);
  if (total.tokens !== kpis.totalTokens || total.tokens !== ov.costCoverage.totalTokens) {
    throw new Error('Unreconciled model tokens');
  }
  const recorded = total.pricing.knownUsd + total.pricing.unverifiedUsd;
  if (!Number.isFinite(recorded) || Math.abs(recorded - ov.totalCostUsd) > 0.000051) {
    throw new Error('Unreconciled model costs');
  }
  const unavailable = getMetricAvailability({
    selectedProduct: selection.product.length ? selection.product : undefined,
    productOptions: ov.filters.options.products,
    totalEvents: ov.totalEvents, totalTokens: total.tokens,
  }).tokenMetricsUnavailable;
  const days = buildActivityHeatmapData({
    heatmap: ov.heatmap, dailyTrend: ov.dailyTrend, tokenMetricsUnavailable: unavailable,
  }).days;
  const lastDay = ov.dailyTrend.at(-1)?.usageDate;
  const streak = lastDay ? calculateActivityStreak(days, new Date(lastDay + 'T12:00:00')) : 0;
  // A streak touching the start of the rolling heatmap may extend beyond available history.
  const firstHeatDay = ov.heatmap[0]?.usageDate;
  const previousDay = lastDay && new Date(Date.parse(lastDay) - streak * 86400000).toISOString().slice(0, 10);
  return {
    startDate, endDate, kpis, total, unavailable, sessions: ov.totalSessions, devices: ov.activeDevices,
    cacheWrite: ov.tokenComposition.reduce((n, d) => n + d.cacheWriteTokens, 0),
    lines: lines.length > 5 ? [...lines.slice(0, 4), combine(lines.slice(4))] : lines,
    streak: !unavailable && previousDay && firstHeatDay && previousDay >= firstHeatDay ? streak : 0,
    streakDate: lastDay, coverage: ov.costCoverage.coveragePercent,
    partialSync: ov.costCoverage.unverifiedSnapshotDays > 0,
    updated: ov.lastUsageUpdate,
    selectedTools: selection.product.map(publicModelLabel),
    selectedModels: selection.model.map(publicModelLabel),
    scope: { tools: selection.product.length, devices: selection.deviceId.length,
      models: selection.model.length, projects: selection.project.length },
  };
}
export type ReceiptData = ReturnType<typeof receiptData>;

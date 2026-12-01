import type { OverviewResponse } from '@aiusage/shared';
import { arrSum } from './format';

export function overviewKpis(overview: OverviewResponse) {
  const tc = overview.tokenComposition;
  const totalTokens = arrSum(tc.map((d) => d.totalTokens));
  const inputTokens = arrSum(tc.map((d) => d.inputTokens));
  const outputTokens = arrSum(tc.map((d) => d.outputTokens + d.reasoningOutputTokens));
  const cachedTokens = arrSum(tc.map((d) => d.cachedInputTokens));
  const denominator = inputTokens + cachedTokens;
  const cacheHitRate = denominator > 0 ? (cachedTokens / denominator) * 100 : 0;
  const costPerSession = overview.totalSessions > 0 ? overview.totalCostUsd / overview.totalSessions : 0;
  return { totalTokens, inputTokens, outputTokens, cachedTokens, cacheHitRate, costPerSession };
}

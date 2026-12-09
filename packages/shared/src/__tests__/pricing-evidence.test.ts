import { afterEach, describe, expect, it, vi } from 'vitest';
import { calculateCost, getPricingCatalog } from '../index.js';

const tokens = {
  inputTokens: 1_000_000,
  cachedInputTokens: 1_000_000,
  cacheWriteTokens: 0,
  outputTokens: 500_000,
  reasoningOutputTokens: 500_000,
};

const google = (model: string, usageDate?: string, product = 'gemini-cli') =>
  calculateCost('google', product, model, tokens, { usageDate });
const claude = (model: string, usageDate: string) =>
  calculateCost('anthropic', 'claude-code', model, {
    ...tokens, cacheWriteTokens: 2_000_000, cacheWrite5mTokens: 1_000_000, cacheWrite1hTokens: 1_000_000,
  }, { usageDate });

afterEach(() => vi.useRealTimers());

describe('evidence-backed catalog dates', () => {
  it.each(['gemini-4-carbon', 'gemini-4-argon'])('%s keeps its introductory and Standard rates distinct', model => {
    expect(google(model, '2026-11-30').estimatedCostUsd).toBe(12.1);
    expect(google(model, '2026-12-01')).toMatchObject({
      estimatedCostUsd: 24.2, costStatus: 'exact',
      sourceUrl: 'https://aistudio.google.com/docs/changelog#12-01-2026', checkedAt: '2026-12-09',
    });
    expect(google(model, '2026-12-02').estimatedCostUsd).toBe(24.2);
  });

  it.each(['gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.8-flash'])('%s does not apply future Standard rates early', model => {
    expect(google(model, '2026-12-31').estimatedCostUsd).toBe(4.575);
    expect(google(model, '2027-01-01').estimatedCostUsd).toBe(9.15);
    expect(google(model, '2027-01-02').estimatedCostUsd).toBe(9.15);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T23:59:59Z'));
    expect(google(model)).toMatchObject({ estimatedCostUsd: 4.575, costStatus: 'estimated' });
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
    expect(google(model)).toMatchObject({ estimatedCostUsd: 9.15, costStatus: 'estimated' });
  });

  it('preserves Antigravity identity and marks the API equivalent estimated, without inventing internal SKU prices', () => {
    const result = google('gemini-3.8-flash', '2026-12-09', 'antigravity');
    expect(result).toMatchObject({ costStatus: 'estimated', estimatedCostUsd: 4.575 });
    expect(result.pricingIdentity?.raw).toEqual({ provider: 'google', product: 'antigravity', model: 'gemini-3.8-flash' });
    expect(google('gemini-4-carbon', '2026-12-09', 'antigravity')).toMatchObject({
      costStatus: 'estimated', estimatedCostUsd: 24.2, sourceUrl: 'https://aistudio.google.com/docs/changelog#12-01-2026',
    });
    expect(google('gemini-3.8-flash-tiered', '2026-12-09', 'antigravity')).toMatchObject({ costStatus: 'unavailable', isFree: false });
  });

  it('prices Gemini 3.5 Flash-Lite from the verified GA date, not at the 3.5 Flash fallback rate', () => {
    expect(google('gemini-3.5-flash', '2026-07-21').estimatedCostUsd).toBe(10.65);
    expect(google('gemini-3.5-flash-lite', '2026-07-20')).toMatchObject({ costStatus: 'unavailable', isFree: false });
    for (const date of ['2026-07-21', '2026-07-22']) {
      expect(google('gemini-3.5-flash-lite', date)).toMatchObject({
        resolvedModel: 'gemini-3.5-flash-lite', estimatedCostUsd: 2.83,
      });
    }
  });

  it.each([
    ['claude-fable-5-1', '2026-08-31', '2026-09-01', '2026-09-02', 92.75],
    ['claude-fable-5-2', '2026-11-08', '2026-11-09', '2026-11-10', 74.2],
  ])('%s uses its own dated Standard API estimate including both cache TTL buckets', (model, before, start, after, cost) => {
    expect(claude(model, before)).toMatchObject({ costStatus: 'unavailable', isFree: false });
    for (const date of [start, after]) {
      expect(claude(model, date)).toMatchObject({ costStatus: 'estimated', resolvedModel: model, estimatedCostUsd: cost });
    }
  });

  it('only changes Sonnet 5.5 cache reads at the historical boundary', () => {
    expect(claude('claude-sonnet-5-5', '2026-09-27').costStatus).toBe('unavailable');
    expect(claude('claude-sonnet-5-5', '2026-09-28').estimatedCostUsd).toBe(18.7);
    expect(claude('claude-sonnet-5-5', '2026-09-29').estimatedCostUsd).toBe(18.7);
    expect(claude('claude-sonnet-5-5', '2026-10-06').estimatedCostUsd).toBe(18.7);
    expect(claude('claude-sonnet-5-5', '2026-10-07').estimatedCostUsd).toBe(18.6);
    expect(claude('claude-sonnet-5-5', '2026-10-08').estimatedCostUsd).toBe(18.6);
  });

  it('keeps Sonnet 5 at the same rates on both sides of the cancelled price rise', () => {
    for (const date of ['2026-08-31', '2026-09-01', '2026-09-02']) {
      expect(claude('claude-sonnet-5', date).estimatedCostUsd).toBe(18.7);
    }
  });

  it('prices the full Haiku 5.5 request using a threshold that includes all cache buckets', () => {
    const cost = (inputTokens: number, usageDate: string, requestCount = 1) => calculateCost('anthropic', 'claude-code', 'claude-haiku-5-5', {
      inputTokens, cachedInputTokens: 30_000, cacheWriteTokens: 30_000,
      cacheWrite5mTokens: 20_000, cacheWrite1hTokens: 10_000, outputTokens: 100_000,
    }, { usageDate, requestCount });
    expect(cost(40_000, '2026-10-06')).toMatchObject({ costStatus: 'unavailable', isFree: false });
    for (const date of ['2026-10-07', '2026-10-08']) {
      expect(cost(39_999, date)).toMatchObject({ matchedTierIndex: 0, estimatedCostUsd: 0.0588 });
      expect(cost(40_000, date)).toMatchObject({ matchedTierIndex: 0, estimatedCostUsd: 0.0588 });
      expect(cost(40_001, date)).toMatchObject({ matchedTierIndex: 1, estimatedCostUsd: 0.294 });
      expect(cost(40_001, date, 2)).toMatchObject({ matchedTierIndex: 0, costStatus: 'estimated' });
    }
  });

  it('uses the chosen epoch before applying the existing CNY conversion', () => {
    const catalog = getPricingCatalog();
    const product = catalog.providers.google['gemini-cli'];
    const carbon = product.models['gemini-4-carbon'];
    // Synthetic CNY price to exercise the existing FX path without introducing a real CNY rate.
    const cny = {
      ...catalog,
      providers: { google: { 'gemini-cli': { models: { 'gemini-4-carbon': { ...carbon, currency: 'CNY' as const } } } } },
    };
    expect(calculateCost('google', 'gemini-cli', 'gemini-4-carbon', tokens, {
      catalog: cny, usageDate: '2026-12-01',
    }).estimatedCostUsd).toBeCloseTo(24.2 / 7.2, 4);
  });
});

import { describe, expect, it } from 'vitest';
import { canonicalizeModel } from '../model.js';
import { calculateCost } from '../pricing/index.js';
import { resolveModelRoute } from '../routing.js';

const tokens = { inputTokens: 100_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 100_000 };
const usageDate = '2026-12-09';

describe('routing regression', () => {
  it('groups a recognized gateway wrapper for display without assigning the vendor tariff', () => {
    const raw = 'group/auto-claude-opus-4-8';
    expect(canonicalizeModel(raw)).toBe(canonicalizeModel('claude-opus-4-8'));
    expect(calculateCost('anthropic', 'claude-code', raw, tokens, { usageDate }).costStatus).toBe('unavailable');
  });

  it.each([
    ['anthropic', 'antigravity', 'claude-opus-5-5'],
    ['openai', 'cursor', 'gpt-6.2-sol'],
    ['google', 'antigravity', 'gemini-4-neon-unverified-variant'],
  ])('does not acquire a tariff from a different product just because the model matches: %s/%s/%s', (provider, product, model) => {
    expect(calculateCost(provider, product, model, tokens, { usageDate })).toMatchObject({ costStatus: 'unavailable', isFree: false });
  });

  it('uses the C-line reference for a corroborated Google Antigravity wrapper, not a vendor bill', () => {
    const raw = 'agy-cli/gemini-4-carbon';
    expect(canonicalizeModel(raw)).toBe('gemini-4-carbon');
    expect(calculateCost('google', 'antigravity', raw, tokens, { usageDate })).toMatchObject({
      costStatus: 'estimated', estimatedCostUsd: 2.4,
      pricingReference: { provider: 'google', product: 'gemini-cli', model: 'gemini-4-carbon' },
      sourceUrl: 'https://aistudio.google.com/docs/changelog#12-01-2026',
    });
  });

  it.each([
    ['group/auto-claude-opus-4-8', 'gateway', 'anthropic'],
    ['factory/gpt-6.2-sol', 'agent', 'openai'],
    ['auto/deepseek-v4-pro', 'gateway', 'deepseek'],
    ['opensource/glm-5.2', 'gateway', 'zhipu'],
    ['grok/grok-4.7', 'product', 'xai'],
    ['claude/claude-opus-4-8', 'gateway', 'anthropic'],
    ['agy-cli/gemini-4-carbon', 'product', 'google'],
    ['cursor/openai/gpt-6.2-sol', 'product', 'openai'],
    ['antigravity/gemini-4-neon', 'product', 'google'],
  ])('retains route evidence: %s', (rawModel, kind, vendor) => {
    expect(resolveModelRoute(rawModel)).toMatchObject({ rawModel, vendor, route: { kind } });
  });

  it.each(['group/unknown', 'group/auto-private-alias', 'claude/gpt-6.2-sol', 'cursor/private/gpt-6.2-sol', 'model_api/experimental_0630'])('keeps opaque names intact: %s', raw => {
    const route = resolveModelRoute(raw);
    expect(route.unresolved).toBeDefined();
    expect(route.model).toBe(route.normalizedModel);
    expect(route.vendor).toBeUndefined();
  });

  it('preserves source qualifiers and does not let a separate wire key bypass them', () => {
    const rawModel = ' Group/auto-claude-opus-4-8[1M]:high-fast ';
    // The unrecognized effort is kept verbatim rather than guessed as a tier.
    expect(resolveModelRoute(rawModel)).toMatchObject({ rawModel, qualifiers: { contextWindow: '1m', effort: 'high-fast' } });
    expect(calculateCost('anthropic', 'claude-code', 'claude-opus-4-8', tokens, { usageDate, rawModel }).costStatus).toBe('unavailable');
    expect(calculateCost('openai', 'codex', 'gpt-6.2-sol', tokens, { usageDate, rawModel: 'gpt-6.2-sol-ultrafast' }).costStatus).toBe('unavailable');
    const context = calculateCost('anthropic', 'claude-code', 'claude-opus-4-8', tokens, {
      usageDate, rawModel: 'claude-opus-4-8[1M]',
    });
    expect(context).toMatchObject({ estimatedCostUsd: 3, pricingIdentity: {
      route: { qualifiers: { contextWindow: '1m' } }, normalization: 'restored-claude-source-model;context-window:1m',
    } });
  });

  it('does not silently discard an unverified context window or a competing tier', () => {
    for (const model of ['claude-opus-4-8[99m]', 'claude-opus-4-8-priority-fast']) {
      expect(calculateCost('anthropic', 'claude-code', model, tokens, { usageDate }).costStatus).toBe('unavailable');
    }
  });
});

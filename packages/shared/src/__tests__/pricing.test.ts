import { describe, it, expect } from 'vitest';
import {
  calculateCost,
  catalog,
  normalizePricingIdentity,
  resolveProviderForModel,
} from '../pricing/index.js';

// ─── 结构完整性 ───

describe('catalog 结构', () => {
  it('catalog.version 与 fx 已配置', () => {
    expect(catalog.version).toMatch(/^\d{4}-\d{2}-\d{2}/);
    expect(catalog.fx.CNY).toBeGreaterThan(0);
  });

  it('每个 scanner 涉及的 (provider, product) 都存在于 catalog', () => {
    const required: Array<[string, string]> = [
      ['anthropic', 'claude-code'],
      ['openai', 'codex'],
      ['google', 'gemini-cli'],
      ['google', 'antigravity'],
      ['github', 'copilot-cli'],
      ['github', 'copilot-vscode'],
      ['moonshot', 'kimi-code'],
      ['alibaba', 'qwen-code'],
      ['sourcegraph', 'amp'],
      ['inflection', 'pi'],
      ['cursor', 'cursor'],
      ['droid', 'droid'],
      ['opencode', 'opencode'],
      ['xai', 'grok-build'],
    ];
    const missing = required.filter(([p, pr]) => !catalog.providers[p]?.[pr]);
    expect(missing).toEqual([]);
  });
});

// ─── 关键模型定价能解析 ───

describe('pricing identity normalization', () => {
  it.each([
    ['openai-codex', 'pi', 'gpt-5.6-luna', 'openai', 'codex', 'gpt-5.6-luna'],
    ['openai_codex', 'pi', 'gpt-5.6-luna', 'openai', 'codex', 'gpt-5.6-luna'],
    ['openai-codex', 'pi', 'gpt-5.6-sol', 'openai', 'codex', 'gpt-5.6-sol'],
    ['openai', 'codex', 'gpt-6-astra', 'openai', 'codex', 'gpt-6-astra'],
    ['openai', 'codex', 'gpt-6-sol', 'openai', 'codex', 'gpt-6-sol'],
    ['openai-codex', 'pi', 'gpt-6-luna', 'openai', 'codex', 'gpt-6-luna'],
    ['openai-codex', 'pi', 'gpt-6.1-sol', 'openai', 'codex', 'gpt-6.1-sol'],
    ['openai-codex', 'pi', 'gpt-6.1-terra', 'openai', 'codex', 'gpt-6.1-terra'],
    ['google', 'antigravity', 'gemini-3.8-flash', 'google', 'antigravity', 'gemini-3.8-flash'],
    ['deepseek', 'pi', 'deepseek-v4.1-flash', 'deepseek', 'pi', 'deepseek-v4.1-flash'],
    ['openai-codex', 'pi', 'gpt-6-astra', 'openai', 'codex', 'gpt-6-astra'],
    ['openai_codex', 'pi', 'gpt-6-astra', 'openai', 'codex', 'gpt-6-astra'],
    ['xai', 'pi', 'grok-4.5', 'xai', 'grok-build', 'grok-4.5'],
    ['xai', 'grok-build', 'grok-4.5', 'xai', 'grok-build', 'grok-4.5'],
    ['opencode-go', 'pi', 'deepseek-v4-flash', 'opencode-go', 'deepseek-chat', 'deepseek-v4.1-flash'],
    ['custom', 'claude-code', 'deepseek-v4-flash[1M]', 'custom', 'deepseek-chat', 'deepseek-v4.1-flash'],
    ['openai', 'codex', 'gpt-5.5-priority', 'openai', 'codex', 'gpt-5.5'],
    ['anthropic', 'claude-code', 'claude-sonnet-4.6', 'anthropic', 'claude-code', 'claude-sonnet-4-6'],
  ])('%s/%s/%s -> %s/%s/%s', (provider, product, model, canonicalProvider, canonicalProduct, canonicalModel) => {
    const result = normalizePricingIdentity({ provider, product, model });
    expect(result.raw).toEqual({ provider, product, model });
    expect(result.canonical).toMatchObject({
      provider: canonicalProvider,
      product: canonicalProduct,
      model: canonicalModel,
    });
  });

  it('does not map unknown OpenCode Go subscription models to vendor API pricing', () => {
    const result = normalizePricingIdentity({ provider: 'opencode-go', product: 'pi', model: 'gpt-6.2-sol' });
    expect(result.canonical).toMatchObject({ provider: 'opencode-go', product: 'pi', model: 'gpt-6.2-sol' });
    expect(calculateCost('opencode-go', 'pi', 'gpt-6.2-sol', {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
    }).costStatus).toBe('unavailable');
  });

  it('does not strip OpenAI/Pi/Codex gateway namespaces from a model id', () => {
    const model = 'openai/pi/codex/gpt-6-luna';
    const identity = normalizePricingIdentity({ provider: 'openai', product: 'pi', model });
    expect(identity.canonical.model).toBe(model);
    expect(calculateCost('openai', 'pi', model, {
      inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5,
    }).costStatus).toBe('unavailable');
  });
});

describe('calculateCost — 关键模型', () => {
  const tokens = {
    inputTokens: 1_000_000,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 1_000_000,
  };

  it.each([
    ['anthropic', 'claude-code', 'claude-fable-5', 60], // 10 + 50
    ['anthropic', 'claude-code', 'claude-mythos-5', 60], // 10 + 50
    ['anthropic', 'claude-code', 'claude-opus-5', 30], // 5 + 25
    ['anthropic', 'claude-code', 'claude-opus-4-8', 30], // 5 + 25
    ['anthropic', 'claude-code', 'claude-opus-4-7', 30], // 5 + 25
    ['anthropic', 'claude-code', 'claude-sonnet-5', 12], // 2 + 10 (intro through 2026-08-31)
    ['anthropic', 'claude-code', 'claude-sonnet-4-6', 18],
    ['openai', 'codex', 'gpt-6-astra', 95], // 长上下文档 20 + 75
    ['openai', 'codex', 'gpt-5.4', 27.5], // 1M input → 长上下文档 5 + 22.5
    ['openai', 'codex', 'gpt-5.6', 38], // alias → sol 长上下文档 8 + 30
    ['openai', 'codex', 'gpt-5.6-terra', 22], // 长上下文档 4 + 18
    ['openai', 'codex', 'gpt-5.6-luna', 2.2], // 长上下文档 0.4 + 1.8
    ['openai', 'codex', 'gpt-5.5-pro', 330], // 长上下文档 60 + 270
    ['openai', 'codex', 'o3-deep-research', 25], // 5 + 20，修正后
    ['openai', 'codex', 'computer-use-preview', 7.5], // 1.5 + 6，修正后
    ['google', 'gemini-cli', 'gemini-2.5-flash', 2.8], // 0.30 + 2.50，修正后
    ['moonshot', 'kimi-code', 'k3', 120 / 7.2], // alias → kimi-k3，¥20 + ¥100
  ])('%s/%s/%s 应等于 $%s', (provider, product, model, expected) => {
    const r = calculateCost(provider, product, model, tokens);
    expect(r.costStatus).toBe('exact');
    expect(r.estimatedCostUsd).toBeCloseTo(expected, 4);
  });

  it('未知模型返回 unavailable', () => {
    const r = calculateCost('anthropic', 'claude-code', 'totally-unknown', tokens);
    expect(r.costStatus).toBe('unavailable');
    expect(r.estimatedCostUsd).toBe(0);
  });

  it('calculates Grok Build with estimated status', () => {
    const r = calculateCost('xai', 'grok-build', 'grok-4.5-latest', tokens);
    expect(r.resolvedModel).toBe('grok-4.5');
    expect(r.estimatedCostUsd).toBeCloseTo(16, 4);
    expect(r.costStatus).toBe('estimated');
  });

  it('calculates Grok 4.6 with the official long-context rates', () => {
    const r = calculateCost('xai', 'pi', 'grok-4.6', tokens);
    expect(r.pricingIdentity?.canonical).toMatchObject({ provider: 'xai', product: 'grok-build', model: 'grok-4.6' });
    expect(r.estimatedCostUsd).toBeCloseTo(16, 4);
    expect(r.costStatus).toBe('estimated');
  });

  it('keeps zero-token Grok Build usage estimated', () => {
    const r = calculateCost('xai', 'grok-build', 'grok-4.5', { ...tokens, inputTokens: 0, outputTokens: 0 });
    expect(r.costStatus).toBe('estimated');
  });

  it('applies Grok cached input rate', () => {
    const r = calculateCost('xai', 'grok-build', 'grok-4.5', {
      inputTokens: 500_000,
      cachedInputTokens: 500_000,
      cacheWriteTokens: 0,
      outputTokens: 0,
    });
    // 1M total input uses the long-context tier: 0.5M * $4 + 0.5M * $0.6 = $2.3
    expect(r.estimatedCostUsd).toBeCloseTo(2.3, 4);
    expect(r.costStatus).toBe('estimated');
  });

  it('resolves grok-code-fast-1 alias to grok-build-0.1', () => {
    const r = calculateCost('xai', 'grok-build', 'grok-code-fast-1', tokens);
    expect(r.resolvedModel).toBe('grok-build-0.1');
    // $1 + $2 = $3
    expect(r.estimatedCostUsd).toBeCloseTo(3, 4);
  });

  it('prices grok-4.3 list rates', () => {
    const r = calculateCost('xai', 'grok-build', 'grok-4.3', tokens);
    // $1.25 + $2.50 = $3.75
    expect(r.estimatedCostUsd).toBeCloseTo(3.75, 4);
    expect(r.costStatus).toBe('estimated');
  });

  it('bills reasoning tokens at output rate', () => {
    const r = calculateCost('xai', 'grok-build', 'grok-4.5', {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500_000,
      reasoningOutputTokens: 500_000,
    });
    // (0.5 + 0.5) * $6 = $6
    expect(r.estimatedCostUsd).toBeCloseTo(6, 4);
  });

  it('版本后缀别名（alias）解析为 exact', () => {
    const r = calculateCost('anthropic', 'claude-code', 'claude-opus-4-7-20260201', tokens);
    expect(r.resolvedModel).toBe('claude-opus-4-7');
    expect(r.costStatus).toBe('exact');
  });

  it('Claude 4-5 日期快照别名解析为 exact', () => {
    const r = calculateCost('anthropic', 'claude-code', 'claude-opus-4-5-20251101', tokens);
    expect(r.resolvedModel).toBe('claude-opus-4-5');
    expect(r.costStatus).toBe('exact');
  });

  it('Claude 5 常见误写别名解析为 exact', () => {
    const fable = calculateCost('anthropic', 'claude-code', 'claude-fibre-5', tokens);
    const opus = calculateCost('anthropic', 'claude-code', 'claude-ops-5', tokens);
    expect(fable.resolvedModel).toBe('claude-fable-5');
    expect(fable.costStatus).toBe('exact');
    expect(opus.resolvedModel).toBe('claude-opus-5');
    expect(opus.costStatus).toBe('exact');
  });

  it('语义化未知后缀触发前缀回退（estimated）', () => {
    const r = calculateCost('anthropic', 'claude-code', 'claude-sonnet-4-6-bedrock', tokens);
    expect(r.resolvedModel).toBe('claude-sonnet-4-6');
    expect(r.costStatus).toBe('estimated');
  });

  it('纯日期后缀视为独立版本，未登记则 unavailable（不再静默回退）', () => {
    const r = calculateCost('anthropic', 'claude-code', 'claude-sonnet-4-6-20260101', tokens);
    expect(r.costStatus).toBe('unavailable');
  });
});

describe('production-realistic pricing coverage', () => {
  const tokens = {
    inputTokens: 1_000_000,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 1_000_000,
    reasoningOutputTokens: 0,
  };

  it.each([
    ['openai-codex', 'pi', 'gpt-6-astra', 'exact', 95],
    ['openai-codex', 'pi', 'gpt-5.6-luna', 'exact', 2.2],
    ['openai-codex', 'pi', 'gpt-5.6-sol', 'exact', 38],
    ['openai', 'codex', 'gpt-5.6-terra', 'exact', 22],
    ['openai', 'codex', 'gpt-5.5', 'exact', 55],
    ['openai', 'codex', 'gpt-5.4', 'exact', 27.5],
    ['xai', 'pi', 'grok-4.5', 'estimated', 16],
    ['xai', 'grok-build', 'grok-4.6', 'estimated', 16],
    ['deepseek', 'claude-code', 'deepseek-v4-flash', 'estimated', 1.5],
    ['deepseek', 'claude-code', 'deepseek-v4-pro', 'estimated', 5.28],
    ['custom', 'claude-code', 'deepseek-v4-flash', 'estimated', 1.5],
    ['anthropic', 'claude-code', 'claude-opus-4-8', 'exact', 30],
    ['anthropic', 'claude-code', 'claude-sonnet-4-6', 'exact', 18],
    ['zhipu', 'glm-chat', 'glm-4.7-flash', 'exact', 0],
    ['openai-codex', 'pi', 'gpt-6.1-sol', 'exact', 19],
    ['openai-codex', 'pi', 'gpt-6.1-terra', 'exact', 9.5],
    ['deepseek', 'pi', 'deepseek-v4.1-flash', 'estimated', 1.5],
  ])('%s/%s/%s has an intentional pricing result', (provider, product, model, status, expected) => {
    const result = calculateCost(provider, product, model, tokens);
    expect(result.costStatus).toBe(status);
    expect(result.estimatedCostUsd).toBeCloseTo(expected, 4);
  });

  it('marks explicitly free OpenCode models separately from unpriced models', () => {
    const free = calculateCost('opencode', 'opencode', 'deepseek-v4.1-flash-free', tokens);
    const unknown = calculateCost('opencode', 'opencode', 'hy3-free', tokens);
    expect(free).toMatchObject({ estimatedCostUsd: 0, costStatus: 'exact', isFree: true });
    expect(free.sourceUrl).toContain('opencode.ai/docs/console/models');
    expect(unknown).toMatchObject({ estimatedCostUsd: 0, costStatus: 'unavailable', isFree: false });
  });

  it.each([
    ['deepseek', 'deepseek-v4.1-flash-free'],
    ['zhipu', 'glm-5.3-flash-free'],
  ])('recognizes the exact OpenCode free SKU when backend provider is %s', (provider, model) => {
    const result = calculateCost(provider, 'opencode', model, tokens);
    expect(result).toMatchObject({ estimatedCostUsd: 0, costStatus: 'exact', isFree: true });
    expect(result.pricingIdentity?.canonical).toMatchObject({ provider: 'opencode', product: 'opencode' });
  });

  it('preserves vendor aliases only when explicitly catalogued', () => {
    const alias = calculateCost('deepseek', 'deepseek-chat', 'deepseek-v4-flash', tokens);
    const gateway = calculateCost('custom', 'deepseek-chat', 'workbuddy-ai/deepseek-v4.1-flash-sg', tokens);
    expect(alias).toMatchObject({ estimatedCostUsd: 1.5, costStatus: 'estimated', resolvedModel: 'deepseek-v4.1-flash' });
    expect(gateway.costStatus).toBe('unavailable');
  });
});

// ─── 跨档防护（fallback 不应跨版本号档位）───

describe('跨档防护', () => {
  const tokens = {
    inputTokens: 1_000_000,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 1_000_000,
  };

  it('已知 claude-opus-4-7 不应回退到 claude-opus-4（即便都在表中）', () => {
    const r = calculateCost('anthropic', 'claude-code', 'claude-opus-4-7', tokens);
    expect(r.resolvedModel).toBe('claude-opus-4-7');
    expect(r.costStatus).toBe('exact');
  });

  it('已登记的 claude-opus-4-8 命中 exact 而非吞到 claude-opus-4', () => {
    const r = calculateCost('anthropic', 'claude-code', 'claude-opus-4-8', tokens);
    expect(r.resolvedModel).toBe('claude-opus-4-8');
    expect(r.costStatus).toBe('exact');
  });

  it('未来未登记的 claude-opus-4-9 应返回 unavailable 而非吞到 claude-opus-4', () => {
    const r = calculateCost('anthropic', 'claude-code', 'claude-opus-4-9', tokens);
    expect(r.costStatus).toBe('unavailable');
    expect(r.estimatedCostUsd).toBe(0);
  });

  it('claude-sonnet-4-9 同理拒绝跨档', () => {
    const r = calculateCost('anthropic', 'claude-code', 'claude-sonnet-4-9', tokens);
    expect(r.costStatus).toBe('unavailable');
  });

  it('带语义后缀（非纯数字）的版本可以回退', () => {
    const r = calculateCost('anthropic', 'claude-code', 'claude-sonnet-4-6-bedrock', tokens);
    expect(r.resolvedModel).toBe('claude-sonnet-4-6');
    expect(r.costStatus).toBe('estimated');
  });
});

// ─── Fast 模式白名单 ───

describe('Fast 模式白名单', () => {
  const tokens = {
    inputTokens: 1_000_000,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 1_000_000,
  };

  it('Opus 5-fast 应 ×2', () => {
    const fast = calculateCost('anthropic', 'claude-code', 'claude-opus-5-fast', tokens);
    const normal = calculateCost('anthropic', 'claude-code', 'claude-opus-5', tokens);
    expect(fast.estimatedCostUsd).toBeCloseTo(normal.estimatedCostUsd * 2, 3);
  });

  it('Opus 4.8-fast 应 ×2', () => {
    const fast = calculateCost('anthropic', 'claude-code', 'claude-opus-4-8-fast', tokens);
    const normal = calculateCost('anthropic', 'claude-code', 'claude-opus-4-8', tokens);
    expect(fast.estimatedCostUsd).toBeCloseTo(normal.estimatedCostUsd * 2, 3);
  });

  it('Opus 4.7-fast 应 ×6', () => {
    const fast = calculateCost('anthropic', 'claude-code', 'claude-opus-4-7-fast', tokens);
    const normal = calculateCost('anthropic', 'claude-code', 'claude-opus-4-7', tokens);
    expect(fast.estimatedCostUsd).toBeCloseTo(normal.estimatedCostUsd * 6, 3);
  });

  it('Opus 4.6-fast 现按标准价', () => {
    const fast = calculateCost('anthropic', 'claude-code', 'claude-opus-4-6-fast', tokens);
    const normal = calculateCost('anthropic', 'claude-code', 'claude-opus-4-6', tokens);
    expect(fast.estimatedCostUsd).toBe(normal.estimatedCostUsd);
  });

  it('Sonnet-fast 不应 ×6（官方不支持）', () => {
    const fast = calculateCost('anthropic', 'claude-code', 'claude-sonnet-4-6-fast', tokens);
    const normal = calculateCost('anthropic', 'claude-code', 'claude-sonnet-4-6', tokens);
    expect(fast.estimatedCostUsd).toBe(normal.estimatedCostUsd);
  });

  it('Haiku-fast 不应 ×6', () => {
    const fast = calculateCost('anthropic', 'claude-code', 'claude-haiku-4-5-fast', tokens);
    const normal = calculateCost('anthropic', 'claude-code', 'claude-haiku-4-5', tokens);
    expect(fast.estimatedCostUsd).toBe(normal.estimatedCostUsd);
  });

  it('Gemini-fast 不应 ×6', () => {
    const fast = calculateCost('google', 'gemini-cli', 'gemini-2.5-flash-fast', tokens);
    const normal = calculateCost('google', 'gemini-cli', 'gemini-2.5-flash', tokens);
    expect(fast.estimatedCostUsd).toBe(normal.estimatedCostUsd);
  });

  it('Codex GPT-5.5 priority 未核验倍率时不放大并标 estimated', () => {
    const priority = calculateCost('openai', 'codex', 'gpt-5.5-priority', tokens);
    const normal = calculateCost('openai', 'codex', 'gpt-5.5', tokens);
    expect(priority.estimatedCostUsd).toBe(normal.estimatedCostUsd);
    expect(priority.costStatus).toBe('estimated');
  });

  it('Codex GPT-6 Astra fast 应 ×2', () => {
    const fast = calculateCost('openai', 'codex', 'gpt-6-astra-fast', tokens);
    const normal = calculateCost('openai', 'codex', 'gpt-6-astra', tokens);
    expect(fast.estimatedCostUsd).toBeCloseTo(normal.estimatedCostUsd * 2, 3);
  });

  it('Codex GPT-6 Astra priority 应 ×2', () => {
    const priority = calculateCost('openai', 'codex', 'gpt-6-astra-priority', tokens);
    const normal = calculateCost('openai', 'codex', 'gpt-6-astra', tokens);
    expect(priority.estimatedCostUsd).toBeCloseTo(normal.estimatedCostUsd * 2, 3);
  });

  it.each(['gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna'])('%s Fast should cost 2x Standard', (model) => {
    const fast = calculateCost('openai', 'codex', `${model}-fast`, tokens);
    const normal = calculateCost('openai', 'codex', model, tokens);
    expect(fast.estimatedCostUsd).toBeCloseTo(normal.estimatedCostUsd * 2, 3);
  });

  it('Codex GPT-6 Luna priority should cost 2x Standard', () => {
    const priority = calculateCost('openai', 'codex', 'gpt-6-luna-priority', tokens);
    const normal = calculateCost('openai', 'codex', 'gpt-6-luna', tokens);
    expect(priority.estimatedCostUsd).toBeCloseTo(normal.estimatedCostUsd * 2, 3);
  });

  it('Gemini 3.8 Flash Priority uses the documented 1.8x multiplier', () => {
    const priority = calculateCost('google', 'gemini-cli', 'gemini-3.8-flash-priority', {
      inputTokens: 100_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 100_000,
    });
    const standard = calculateCost('google', 'gemini-cli', 'gemini-3.8-flash', {
      inputTokens: 100_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 100_000,
    });
    expect(priority.estimatedCostUsd).toBeCloseTo(standard.estimatedCostUsd * 1.8, 4);
  });

  it('OpenAI GPT-5.6 Sol Fast costs 2x Standard', () => {
    const fast = calculateCost('openai', 'codex', 'gpt-5.6-sol-fast', tokens);
    const normal = calculateCost('openai', 'codex', 'gpt-5.6-sol', tokens);
    expect(fast.estimatedCostUsd).toBeCloseTo(normal.estimatedCostUsd * 2, 3);
  });

  it('Codex GPT-5.4 Fast 未核验倍率时不放大并标 estimated', () => {
    const fast = calculateCost('openai', 'codex', 'gpt-5.4-fast', tokens);
    const normal = calculateCost('openai', 'codex', 'gpt-5.4', tokens);
    expect(fast.estimatedCostUsd).toBe(normal.estimatedCostUsd);
    expect(fast.costStatus).toBe('estimated');
  });

  it.each(['gpt-5.6-terra', 'gpt-5.6-luna'])('%s priority without a verified price stays estimated at Standard', (model) => {
    const priority = calculateCost('openai', 'codex', `${model}-priority`, tokens);
    const normal = calculateCost('openai', 'codex', model, tokens);
    expect(priority.estimatedCostUsd).toBe(normal.estimatedCostUsd);
    expect(priority.costStatus).toBe('estimated');
  });

  it('Codex GPT-5-Codex fast 暂无官方倍率时不放大', () => {
    const fast = calculateCost('openai', 'codex', 'gpt-5-codex-fast', tokens);
    const normal = calculateCost('openai', 'codex', 'gpt-5-codex', tokens);
    expect(fast.estimatedCostUsd).toBe(normal.estimatedCostUsd);
  });
});

describe('Codex GPT-6.3 Astra 定价', () => {
  const tokens = {
    inputTokens: 100_000, cachedInputTokens: 100_000, cacheWriteTokens: 72_000,
    outputTokens: 90_000, reasoningOutputTokens: 10_000,
  };

  it.each([
    ['gpt-6.3-astra', 72_000, 0, 5.56],
    ['gpt-6.3-astra', 72_001, 1, 9.12],
    ['gpt-6.3-astra-fast', 72_000, 0, 11.12],
    ['gpt-6.3-astra-priority', 72_001, 1, 18.24],
  ] as const)('%s 按含缓存读写的总输入选档（写入 %i）', (model, cacheWriteTokens, tier, cost) => {
    const result = calculateCost('openai', 'codex', model, { ...tokens, cacheWriteTokens }, { usageDate: '2026-12-11' });
    expect(result).toMatchObject({
      resolvedModel: 'gpt-6.3-astra', costStatus: 'exact', matchedTierIndex: tier, estimatedCostUsd: cost,
    });
  });

  it.each([
    ['gpt-6.3-astra', '2026-12-10'],
    ['gpt-6.3-astra-codex-unpriced-tier', '2026-12-12'],
    ['gpt-6.3-astra-ultrafast', '2026-12-12'],
    ['gpt-6.3-astra-healthcare', '2026-12-12'],
  ])('%s 在 %s 无适用价格时不套用标准价', (model, usageDate) => {
    expect(calculateCost('openai', 'codex', model, tokens, { usageDate }).costStatus).toBe('unavailable');
  });
});

describe('Codex GPT-6.2 Ultrafast 历史定价', () => {
  const tokens = {
    inputTokens: 200_000, cachedInputTokens: 70_000, cacheWriteTokens: 2_001,
    outputTokens: 90_000, reasoningOutputTokens: 10_000,
  };
  const boundary = Date.parse('2027-03-01T08:00:00.000Z');

  it.each(['gpt-6.2-astra', 'gpt-6.2-sol'])('%s 先择上下文档，再按请求时间切换 3× / 6×', model => {
    // 272001 inputs => long-context rates on all token buckets (incl. reasoning).
    const baseAstra = 0.2 * 16 + 0.07 * 0.8 + 0.002001 * 20 + 0.1 * 60;
    const baseSol = 0.2 * 4 + 0.07 * 0.2 + 0.002001 * 5 + 0.1 * 15;
    const base = model.endsWith('astra') ? baseAstra : baseSol;
    for (const [usageTime, multiplier] of [[boundary - 1, 3], [boundary, 6], [boundary + 1, 6]]) {
      expect(calculateCost('openai', 'codex', `${model}-ultrafast`, tokens, { usageTime })).toMatchObject({
        resolvedModel: model, matchedTierIndex: 1, costStatus: 'exact',
        estimatedCostUsd: Math.round(base * multiplier * 10_000) / 10_000,
        sourceUrl: `https://developers.openai.com/api/docs/models/${model}`,
        checkedAt: '2026-12-09',
        pricingIdentity: { canonical: { model, serviceTier: 'ultrafast' } },
      });
    }
  });

  it('只在设备日可唯一确定档位时允许按日估计，不用当前时间或未知来源推断', () => {
    const price = (options = {}) => calculateCost('openai', 'codex', 'gpt-6.2-sol-ultrafast', tokens, options);
    const known = price({ usageDate: '2027-02-27' });
    expect(known.costStatus).toBe('estimated');
    expect(known.estimatedCostUsd).toBeCloseTo(price({ usageTime: boundary - 1 }).estimatedCostUsd, 4);
    expect(price({ usageDate: '2027-03-02' }).estimatedCostUsd).toBeCloseTo(price({ usageTime: boundary }).estimatedCostUsd, 4);
    for (const options of [{}, { usageDate: '2027-02-28' }, { usageDate: '2027-03-01' }, { usageDate: '2027-02-30' },
      { usageTime: NaN }, { usageTime: Date.parse('2026-11-16T23:59:59Z') },
      { usageTime: boundary, costEvidence: 'assumed_standard' }, { usageTime: boundary, costEvidence: 'unknown' }]) {
      expect(price(options)).toMatchObject({ costStatus: 'unavailable', isFree: false });
    }
  });

  it('未知 tier、未经核验的 SKU 和变体不继承 Ultrafast 价格', () => {
    for (const model of ['gpt-6.1-sol-ultrafast', 'gpt-6.2-sol-preview-ultrafast', 'gpt-6.2-sol-codex-unpriced-tier']) {
      expect(calculateCost('openai', 'codex', model, tokens, { usageTime: boundary }).costStatus).toBe('unavailable');
    }
    expect(calculateCost('openai-codex', 'pi', 'gpt-6.2-sol-ultrafast', tokens, { usageTime: boundary }).costStatus).toBe('unavailable');
  });
});

// ─── 多币种折算 ───

describe('多币种折算', () => {
  it('Kimi K2.6 CNY 价应被折算成 USD（按 fx.CNY=7.2）', () => {
    const r = calculateCost('moonshot', 'kimi-code', 'kimi-k2.6', {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
    });
    // input ¥6.5 + output ¥27 = ¥33.5 → $4.6528
    expect(r.estimatedCostUsd).toBeCloseTo(33.5 / 7.2, 3);
    expect(r.costStatus).toBe('exact');
  });

  it('Kimi Code 的 k3 别名应命中 Kimi K3，并区分缓存命中价格', () => {
    const r = calculateCost('moonshot', 'kimi-code', 'k3', {
      inputTokens: 1_000_000,
      cachedInputTokens: 2_000_000,
      cacheWriteTokens: 500_000,
      outputTokens: 100_000,
    });
    // input ¥20 + cached ¥4 + cache miss/write ¥10 + output ¥10 = ¥44 → $6.1111
    expect(r.resolvedModel).toBe('kimi-k3');
    expect(r.estimatedCostUsd).toBeCloseTo(44 / 7.2, 4);
    expect(r.costStatus).toBe('exact');
  });

  it('DeepSeek v4-flash 已是 USD，不折算', () => {
    const r = calculateCost('deepseek', 'deepseek-chat', 'deepseek-v4-flash', {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
    });
    // 0.3 + 1.2 = 1.5 at current V4.1 Flash peak list rates.
    expect(r.estimatedCostUsd).toBeCloseTo(1.5, 4);
    expect(r.costStatus).toBe('estimated');
  });

  it('调用入口与计费产品不同时按 provider 内的唯一模型定价', () => {
    const r = calculateCost('deepseek', 'claude-code', 'deepseek-v4-flash', {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
    });
    expect(r.estimatedCostUsd).toBeCloseTo(1.5, 4);
    expect(r.costStatus).toBe('estimated');
  });

  it('带上下文窗口后缀的模型名（deepseek-v4-flash[1M]）应命中定价而非 unavailable', () => {
    const r = calculateCost('deepseek', 'claude-code', 'deepseek-v4-flash[1M]', {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
    });
    expect(r.resolvedModel).toBe('deepseek-v4.1-flash');
    expect(r.estimatedCostUsd).toBeCloseTo(1.5, 4);
    expect(r.costStatus).toBe('estimated');
  });

  it('按定价目录中的唯一模型归属识别 provider', () => {
    expect(resolveProviderForModel('deepseek-v4-pro', 'anthropic')).toBe('deepseek');
    expect(resolveProviderForModel('claude-opus-4-8', 'custom')).toBe('anthropic');
    expect(resolveProviderForModel('vendor-new-model', 'openrouter')).toBe('openrouter');
    expect(resolveProviderForModel('claude-opus-4-8', 'deepseek')).toBe('deepseek');
  });
});

// ─── 阶梯定价 ───

describe('阶梯定价', () => {
  it('GPT-6 Astra 在 272K input 内使用标准价格并区分缓存读写', () => {
    const r = calculateCost('openai', 'codex', 'gpt-6-astra', {
      inputTokens: 10_000,
      cachedInputTokens: 60_000,
      cacheWriteTokens: 30_000,
      outputTokens: 10_000,
    });
    expect(r.matchedTierIndex).toBe(0);
    // 总 input 100K；0.01M * $10 + 0.06M * $1 + 0.03M * $12.5 + 0.01M * $50 = $1.035
    // 三类 input 各自计费，不叠加：100K = 60K cached + 30K write + 10K normal
    expect(r.estimatedCostUsd).toBeCloseTo(1.035, 4);
  });

  it('GPT-6 Astra 超过 272K input 时整次请求切换到长上下文价格', () => {
    const r = calculateCost('openai', 'codex', 'gpt-6-astra', {
      inputTokens: 300_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100_000,
    });
    expect(r.matchedTierIndex).toBe(1);
    // 0.3M * $20 + 0.1M * $75 = $13.5
    expect(r.estimatedCostUsd).toBeCloseTo(13.5, 4);
  });

  it('GPT-6 Astra 在 272K 边界上仍使用短上下文价格', () => {
    const atThreshold = calculateCost('openai', 'codex', 'gpt-6-astra', {
      inputTokens: 272_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
    });
    const overThreshold = calculateCost('openai', 'codex', 'gpt-6-astra', {
      inputTokens: 272_001,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
    });
    expect(atThreshold.matchedTierIndex).toBe(0);
    expect(overThreshold.matchedTierIndex).toBe(1);
    expect(atThreshold.estimatedCostUsd).toBeCloseTo(2.72, 4); // 0.272M * $10
    expect(overThreshold.estimatedCostUsd).toBeCloseTo(5.44002, 4); // 0.272001M * $20
  });

  it('GPT-6 Astra 的 cache write 也计入阶梯总 input', () => {
    const r = calculateCost('openai', 'codex', 'gpt-6-astra', {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 300_000,
      outputTokens: 0,
    });
    expect(r.matchedTierIndex).toBe(1);
    // 0.3M * $25 = $7.5
    expect(r.estimatedCostUsd).toBeCloseTo(7.5, 4);
  });

  it.each([
    ['gpt-6-sol', 1.4, 15.94],
    ['gpt-6-luna', 0.07, 0.797],
  ])('%s 使用 exact 短上下文价格及 >272K 长上下文价格', (model, standardCost, longContextCost) => {
    const standard = calculateCost('openai', 'codex', model, {
      inputTokens: 100_000,
      cachedInputTokens: 100_000,
      cacheWriteTokens: 72_000,
      outputTokens: 100_000,
    });
    expect(standard.resolvedModel).toBe(model);
    expect(standard.matchedTierIndex).toBe(0);
    expect(standard.costStatus).toBe('exact');
    // 总 input 正好 272K：普通 input、cached input、cache write 与 output 均按标准价计费。
    expect(standard.estimatedCostUsd).toBeCloseTo(standardCost, 4);

    const longContext = calculateCost('openai', 'codex', model, {
      inputTokens: 100_000,
      cachedInputTokens: 100_000,
      cacheWriteTokens: 100_000,
      outputTokens: 1_000_000,
    });
    expect(longContext.matchedTierIndex).toBe(1);
    expect(longContext.costStatus).toBe('exact');
    // 总 input 300K：整次请求（包括 cached input / cache write）使用长上下文档。
    expect(longContext.estimatedCostUsd).toBeCloseTo(longContextCost, 4);
  });

  it('GPT-5.6 Sol 在 272K input 内使用标准价格', () => {
    const r = calculateCost('openai', 'codex', 'gpt-5.6-sol', {
      inputTokens: 100_000,
      cachedInputTokens: 100_000,
      cacheWriteTokens: 0,
      outputTokens: 100_000,
    });
    expect(r.matchedTierIndex).toBe(0);
    // 0.1M * $4 + 0.1M * $0.4 + 0.1M * $20 = $2.44
    expect(r.estimatedCostUsd).toBeCloseTo(2.44, 4);
  });

  it('GPT-5.6 Sol 超过 272K input 时使用长上下文价格', () => {
    const r = calculateCost('openai', 'codex', 'gpt-5.6-sol', {
      inputTokens: 300_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
    });
    expect(r.matchedTierIndex).toBe(1);
    // 0.3M * $8 + 1M * $30 = $32.4
    expect(r.estimatedCostUsd).toBeCloseTo(32.4, 4);
  });

  it('多事件汇总阶梯按平均 input 估档并标 estimated', () => {
    // 2 次短请求：各 100K，汇总 200K；平均 100K ≤ 272K → 短档；但 requestCount>1 → estimated
    const r = calculateCost(
      'openai',
      'codex',
      'gpt-5.6-sol',
      {
        inputTokens: 200_000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 20_000,
      },
      { requestCount: 2 },
    );
    expect(r.matchedTierIndex).toBe(0);
    expect(r.costStatus).toBe('estimated');
    // 0.2M * $4 + 0.02M * $20 = $0.8 + $0.4 = $1.2
    expect(r.estimatedCostUsd).toBeCloseTo(1.2, 4);
  });

  it('GPT-5.5 的短请求继续使用短上下文价格', () => {
    const r = calculateCost('openai', 'codex', 'gpt-5.5', {
      inputTokens: 100_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 10_000,
    });
    expect(r.matchedTierIndex).toBe(0);
    expect(r.estimatedCostUsd).toBeCloseTo(0.8, 4);
  });

  it('GPT-5.4 超过 272K input 后使用长上下文价格', () => {
    const r = calculateCost('openai', 'codex', 'gpt-5.4', {
      inputTokens: 300_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100_000,
    });
    expect(r.matchedTierIndex).toBe(1);
    expect(r.estimatedCostUsd).toBeCloseTo(3.75, 4);
  });

  it('Qwen3-coder-plus ≤32K 命中第 0 档', () => {
    const r = calculateCost('alibaba', 'qwen-code', 'qwen3-coder-plus', {
      inputTokens: 10_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 5_000,
    });
    expect(r.matchedTierIndex).toBe(0);
    // (10000/1e6)*4 + (5000/1e6)*16 = 0.04 + 0.08 = 0.12 ¥ → /7.2 ≈ 0.0167
    expect(r.estimatedCostUsd).toBeCloseTo(0.12 / 7.2, 3);
  });

  it('Qwen3-coder-plus >128K 命中第 2 档', () => {
    const r = calculateCost('alibaba', 'qwen-code', 'qwen3-coder-plus', {
      inputTokens: 200_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1000,
    });
    expect(r.matchedTierIndex).toBe(2);
  });

  it('Gemini 2.5 Pro ≤200K 命中低价档', () => {
    const r = calculateCost('google', 'gemini-cli', 'gemini-2.5-pro', {
      inputTokens: 100_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 50_000,
    });
    expect(r.matchedTierIndex).toBe(0);
    // 100K*$1.25/M + 50K*$10/M = 0.125 + 0.5 = $0.625
    expect(r.estimatedCostUsd).toBeCloseTo(0.625, 4);
  });

  it('Gemini 2.5 Pro >200K 命中高价档', () => {
    const r = calculateCost('google', 'gemini-cli', 'gemini-2.5-pro', {
      inputTokens: 500_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000,
    });
    expect(r.matchedTierIndex).toBe(1);
  });
});

describe('November route pricing', () => {
  it.each([
    ['openai', 'codex', 'gpt-6.2-astra', 4.84],
    ['openai', 'codex', 'gpt-6.2-sol', 1.21],
    ['openai', 'codex', 'gpt-6.2-sol-fast', 2.42],
    ['opencode-go', 'pi', 'gpt-5.6-luna', 0.142],
    ['opencode-go', 'pi', 'claude-haiku-5-5', 0.305],
    ['opencode-go', 'pi', 'glm-5.3', 0.606],
    ['zai', 'pi', 'glm-5.2', 0.606],
  ] as const)('%s/%s/%s uses its route price', (provider, product, model, expected) => {
    const result = calculateCost(provider, product, model, {
      inputTokens: 100_000, cachedInputTokens: 100_000, cacheWriteTokens: 0, outputTokens: 100_000,
    });
    expect(result.estimatedCostUsd).toBeCloseTo(expected, 5);
    expect(result.sourceUrl).toMatch(/^https:/);
  });

  it.each([
    ['2026-08-18', true], ['2026-08-12', false], ['2026-08-30', false], [undefined, false],
  ] as const)('limits the Hy3 Free promotion to documented usage days (%s)', (usageDate, free) => {
    const result = calculateCost('opencode', 'opencode', 'hy3-free', {
      inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1,
    }, { usageDate });
    expect(result.isFree).toBe(free);
    expect(result.costStatus).toBe(free ? 'exact' : 'unavailable');
  });

  it.each(['gemini-3.8-flash-tiered', 'gemini-3.8-flash-n'])('keeps unverified %s unavailable', model => {
    expect(calculateCost('google', 'antigravity', model, {
      inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1,
    }).costStatus).toBe('unavailable');
  });
});

// NOTE: vitest 尚未添加到 @aiusage/worker devDependencies，运行前需执行：
//   pnpm --filter @aiusage/worker add -D vitest

import { describe, it, expect } from 'vitest';
import { calculateCost, calculateIngestBreakdownCost, getPricingCatalog, getWorstCostStatus } from '../utils/pricing.js';

// ─── getPricingCatalog ───

describe('getPricingCatalog', () => {
  it('返回包含 version 和 providers 的定价目录', () => {
    const catalog = getPricingCatalog();
    expect(catalog.version).toBeTruthy();
    expect(catalog.providers).toBeDefined();
    expect(catalog.providers.anthropic).toBeDefined();
    expect(catalog.providers.openai).toBeDefined();
  });
});

// ─── calculateCost: 基本计费 ───

describe('calculateCost: 基本计费', () => {
  it('以用量日估算 Antigravity Carbon，不把 API 参考价记成实际费用', () => {
    const breakdown = {
      provider: 'google', product: 'antigravity', channel: 'cli', model: 'gemini-4-carbon',
      project: 'fixture', eventCount: 1, inputTokens: 1_000_000, cachedInputTokens: 1_000_000,
      cacheWriteTokens: 0, outputTokens: 1_000_000, reasoningOutputTokens: 0,
    } as const;
    expect(calculateIngestBreakdownCost(breakdown, '2026-11-30')).toMatchObject({
      estimatedCostUsd: 12.1, costStatus: 'estimated', costSource: 'catalog_estimate',
    });
    expect(calculateIngestBreakdownCost(breakdown, '2026-12-01')).toMatchObject({
      estimatedCostUsd: 24.2, costStatus: 'estimated', costSource: 'catalog_estimate',
    });
    expect(calculateIngestBreakdownCost({ ...breakdown, costUSD: 5, costSource: 'provider_actual' }, '2026-12-02')).toMatchObject({
      estimatedCostUsd: 5, costStatus: 'exact', costSource: 'provider_actual',
    });
  });

  it('优先采用 scanner 按请求累计的精确成本', () => {
    const result = calculateIngestBreakdownCost({
      provider: 'openai',
      product: 'codex',
      channel: 'cli',
      model: 'gpt-5.6-sol',
      project: '/tmp/project',
      eventCount: 2,
      inputTokens: 500_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 20_000,
      reasoningOutputTokens: 0,
      costUSD: 4.1,
      pricingVersion: getPricingCatalog().version,
      costEvidence: 'per_request',
      outputTokensIncludesReasoning: false,
    });

    expect(result.estimatedCostUsd).toBe(4.1);
    expect(result.costStatus).toBe('exact');
  });

  it('使用独立 pricingModelKey 计算成本而不把高风险 raw alias 直接送入 catalog', () => {
    const result = calculateIngestBreakdownCost({
      provider: 'deepseek',
      product: 'deepseek-chat',
      channel: 'api',
      model: 'deepseek-v4-flash-0731',
      rawModel: 'deepseek-v4-flash-0731',
      pricingModelKey: 'deepseek-v4-flash',
      project: 'demo',
      eventCount: 1,
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
      reasoningOutputTokens: 0,
    });

    expect(result.estimatedCostUsd).toBe(1.5);
    expect(result.costStatus).toBe('estimated');
  });

  it('定价版本不一致时拒绝客户端预计算成本', () => {
    const result = calculateIngestBreakdownCost({
      provider: 'openai',
      product: 'codex',
      channel: 'cli',
      model: 'gpt-5.6-sol',
      project: '/tmp/project',
      eventCount: 2,
      inputTokens: 500_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 20_000,
      reasoningOutputTokens: 0,
      costUSD: 4.1,
      pricingVersion: 'stale-catalog',
    });

    expect(result.estimatedCostUsd).toBe(2.4);
    expect(result.costStatus).toBe('estimated');
  });

  it('明确标记 Trae 国际版账号 API 费用时保留供应商实际费用', () => {
    const result = calculateIngestBreakdownCost({
      provider: 'openai',
      product: 'trae-intl',
      channel: 'ide',
      model: 'gpt-5.4',
      project: 'unknown',
      eventCount: 1,
      inputTokens: 100,
      cachedInputTokens: 200,
      cacheWriteTokens: 0,
      outputTokens: 20,
      reasoningOutputTokens: 0,
      costUSD: 0.25,
      costSource: 'provider_actual',
      pricingVersion: 'stale-catalog',
    });

    expect(result.estimatedCostUsd).toBe(0.25);
    expect(result.costStatus).toBe('exact');
  });

  it('通过 shared normalization 计算 openai-codex/pi 的 GPT-5.6 Luna', () => {
    const result = calculateIngestBreakdownCost({
      provider: 'openai-codex',
      product: 'pi',
      channel: 'cli',
      model: 'gpt-5.6-luna',
      project: '/tmp/project',
      eventCount: 1,
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
      reasoningOutputTokens: 0,
    });

    expect(result.estimatedCostUsd).toBe(2.2);
    expect(result.costStatus).toBe('exact');
    expect(result.pricingIdentity?.canonical).toMatchObject({ provider: 'openai', product: 'codex', model: 'gpt-5.6-luna' });
  });

  it('通过 shared normalization 计算 openai-codex/pi 的 GPT-6 Astra（含 cache write 拆分）', () => {
    const result = calculateIngestBreakdownCost({
      provider: 'openai-codex',
      product: 'pi',
      channel: 'cli',
      model: 'gpt-6-astra',
      project: '/tmp/project',
      eventCount: 1,
      inputTokens: 10_000,
      cachedInputTokens: 60_000,
      cacheWriteTokens: 30_000,
      outputTokens: 10_000,
      reasoningOutputTokens: 0,
    });

    // 0.01M*$10 + 0.06M*$1 + 0.03M*$12.5 + 0.01M*$50 = $1.035
    expect(result.estimatedCostUsd).toBeCloseTo(1.035, 4);
    expect(result.costStatus).toBe('exact');
    expect(result.pricingIdentity?.canonical).toMatchObject({ provider: 'openai', product: 'codex', model: 'gpt-6-astra' });
  });

  it('保存 Pi 客户端估算供审计，但主要费用改用当前服务端目录', () => {
    const result = calculateIngestBreakdownCost({
      provider: 'openai-codex', product: 'pi', channel: 'cli', model: 'gpt-6.1-sol',
      project: 'demo', eventCount: 1, inputTokens: 1_000_000, cachedInputTokens: 0,
      cacheWriteTokens: 0, outputTokens: 1_000_000, reasoningOutputTokens: 0,
      costUSD: 27.73, costSource: 'client_estimate', costEvidence: 'aggregate',
      pricingVersion: getPricingCatalog().version,
    });
    expect(result.estimatedCostUsd).toBe(19);
    expect(result.costSource).toBe('catalog_estimate');
    expect(result.costStatus).toBe('exact');
    expect(result.reportedCostUsd).toBe(27.73);
    expect(result.reportedCostSource).toBe('client_estimate');
  });

  it('旧 Codex 模型后缀不作为逐请求 tier 证据，并按 standard 估算', () => {
    const result = calculateIngestBreakdownCost({
      provider: 'openai', product: 'codex', channel: 'cli', model: 'gpt-6-astra-fast',
      project: 'demo', eventCount: 1, inputTokens: 100_000, cachedInputTokens: 0,
      cacheWriteTokens: 0, outputTokens: 10_000, reasoningOutputTokens: 0,
    });
    expect(result.estimatedCostUsd).toBe(1.5);
    expect(result.costStatus).toBe('estimated');
    expect(result.pricingIdentity?.canonical).toMatchObject({ model: 'gpt-6-astra', serviceTier: null });
  });

  it('有逐请求证据的 Codex Fast 使用目录倍率', () => {
    const result = calculateIngestBreakdownCost({
      provider: 'openai', product: 'codex', channel: 'cli', model: 'gpt-6-astra-fast',
      project: 'demo', eventCount: 1, inputTokens: 100_000, cachedInputTokens: 0,
      cacheWriteTokens: 0, outputTokens: 10_000, reasoningOutputTokens: 0,
      costEvidence: 'per_request',
    });
    expect(result.estimatedCostUsd).toBe(3);
    expect(result.costStatus).toBe('exact');
  });

  it('legacy Codex output 含 reasoning 时在服务端只计一次', () => {
    const result = calculateIngestBreakdownCost({
      provider: 'openai', product: 'codex', channel: 'cli', model: 'gpt-6.1-sol',
      project: 'demo', eventCount: 1, inputTokens: 100_000, cachedInputTokens: 0,
      cacheWriteTokens: 0, outputTokens: 100_000, reasoningOutputTokens: 30_000,
      outputTokensIncludesReasoning: true,
    });
    expect(result.estimatedCostUsd).toBe(1.2);
  });

  it('明确标记 OpenCode 免费模型且不把未知路由当作免费', () => {
    const free = calculateIngestBreakdownCost({
      provider: 'deepseek', product: 'opencode', channel: 'api', model: 'deepseek-v4.1-flash-free',
      project: 'demo', eventCount: 1, inputTokens: 100_000, cachedInputTokens: 0,
      cacheWriteTokens: 0, outputTokens: 10_000, reasoningOutputTokens: 0,
    });
    const unknown = calculateIngestBreakdownCost({
      provider: 'openai', product: 'pi', channel: 'cli', model: 'openai/pi/codex/gpt-6-luna',
      project: 'demo', eventCount: 1, inputTokens: 100_000, cachedInputTokens: 0,
      cacheWriteTokens: 0, outputTokens: 10_000, reasoningOutputTokens: 0,
    });
    expect(free).toMatchObject({ estimatedCostUsd: 0, costStatus: 'exact', costSource: 'explicit_free' });
    expect(unknown).toMatchObject({ estimatedCostUsd: 0, costStatus: 'unavailable', costSource: 'unavailable' });
  });

  it.each([
    ['gpt-6-sol', 1.4],
    ['gpt-6-luna', 0.07],
  ])('通过 shared normalization exact 计算 openai-codex/pi 的 %s', (model, expectedCost) => {
    const result = calculateIngestBreakdownCost({
      provider: 'openai-codex',
      product: 'pi',
      channel: 'cli',
      model,
      project: '/tmp/project',
      eventCount: 1,
      inputTokens: 100_000,
      cachedInputTokens: 100_000,
      cacheWriteTokens: 72_000,
      outputTokens: 100_000,
      reasoningOutputTokens: 0,
    });

    expect(result.estimatedCostUsd).toBeCloseTo(expectedCost, 4);
    expect(result.costStatus).toBe('exact');
    expect(result.resolvedModel).toBe(model);
    expect(result.pricingIdentity?.canonical).toMatchObject({ provider: 'openai', product: 'codex', model });
  });

  it('通过 shared normalization 计算 xai/pi 的 Grok 4.5', () => {
    const result = calculateIngestBreakdownCost({
      provider: 'xai',
      product: 'pi',
      channel: 'cli',
      model: 'grok-4.5',
      project: '/tmp/project',
      eventCount: 1,
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
      reasoningOutputTokens: 0,
    });

    expect(result.estimatedCostUsd).toBe(16);
    expect(result.costStatus).toBe('estimated');
  });

  it('忽略旧 scanner 用作缺省值的零成本', () => {
    const result = calculateIngestBreakdownCost({
      provider: 'openai',
      product: 'codex',
      channel: 'cli',
      model: 'gpt-5.6-sol',
      project: '/tmp/project',
      eventCount: 2,
      inputTokens: 400_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 20_000,
      reasoningOutputTokens: 0,
      costUSD: 0,
    });

    expect(result.estimatedCostUsd).toBe(2);
    expect(result.costStatus).toBe('estimated');
  });

  it('Claude haiku-4-5 基本 input/output 计费', () => {
    // haiku-4-5: input=$1/M, output=$5/M
    const result = calculateCost('anthropic', 'claude-code', 'claude-haiku-4-5', {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
    });
    // 1*1 + 5*1 = $6
    expect(result.estimatedCostUsd).toBe(6);
    expect(result.costStatus).toBe('exact');
    expect(result.pricingVersion).toBeTruthy();
  });

  it('Claude opus-4-6 基本 input/output 计费', () => {
    // opus-4-6: input=$5/M, output=$25/M
    const result = calculateCost('anthropic', 'claude-code', 'claude-opus-4-6', {
      inputTokens: 500_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 200_000,
    });
    // 0.5*5 + 0.2*25 = 2.5 + 5 = $7.5
    expect(result.estimatedCostUsd).toBe(7.5);
    expect(result.costStatus).toBe('exact');
  });

  it('Codex gpt-5.4 基本 input/output 计费', () => {
    // 2M input > 272K → 长上下文档: input=$5/M, output=$22.5/M
    const result = calculateCost('openai', 'codex', 'gpt-5.4', {
      inputTokens: 2_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500_000,
    });
    // 2*5 + 0.5*22.5 = 10 + 11.25 = $21.25
    expect(result.estimatedCostUsd).toBe(21.25);
    expect(result.costStatus).toBe('exact');
  });

  it('Codex gpt-5.5 基本 input/output 计费', () => {
    // 2M 总 input → 长上下文档: input=$10/M, cached=$1/M, output=$45/M
    const result = calculateCost('openai', 'codex', 'gpt-5.5', {
      inputTokens: 1_000_000,
      cachedInputTokens: 1_000_000,
      cacheWriteTokens: 0,
      outputTokens: 500_000,
    });
    // 1*10 + 1*1 + 0.5*45 = $33.5
    expect(result.estimatedCostUsd).toBe(33.5);
    expect(result.costStatus).toBe('exact');
  });

  it('Codex gpt-5.6 alias 按 Sol 的价格计费', () => {
    const result = calculateCost('openai', 'codex', 'gpt-5.6', {
      inputTokens: 1_000_000,
      cachedInputTokens: 1_000_000,
      cacheWriteTokens: 0,
      outputTokens: 500_000,
    });
    // 长上下文：1*$8 + 1*$0.8 + 0.5*$30 = $23.8
    expect(result.estimatedCostUsd).toBe(23.8);
    expect(result.costStatus).toBe('exact');
  });

  it('Codex auto-review 按 gpt-5.4 估算', () => {
    const result = calculateCost('openai', 'codex', 'codex-auto-review', {
      inputTokens: 1_000_000,
      cachedInputTokens: 1_000_000,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
    });
    // gpt-5.4 长上下文档: 1*5 + 1*0.5 + 1*22.5 = $28
    expect(result.estimatedCostUsd).toBe(28);
    // codex-auto-review 是 catalog 里的显式 alias → gpt-5.4，按 exact 处理
    expect(result.costStatus).toBe('exact');
  });

  it('Kimi Code k3 按 Kimi K3 官方价格估算', () => {
    const result = calculateIngestBreakdownCost({
      provider: 'moonshot',
      product: 'kimi-code',
      channel: 'cli',
      model: 'k3',
      project: '/tmp/project',
      eventCount: 1,
      inputTokens: 1_000_000,
      cachedInputTokens: 2_000_000,
      cacheWriteTokens: 500_000,
      outputTokens: 100_000,
      reasoningOutputTokens: 0,
    });

    expect(result.resolvedModel).toBe('kimi-k3');
    expect(result.estimatedCostUsd).toBeCloseTo(44 / 7.2, 4);
    expect(result.costStatus).toBe('exact');
  });

  it('把旧 OpenCode 消息费用保留为客户端估算，不冒充供应商实扣', () => {
    const result = calculateIngestBreakdownCost({
      provider: 'openai',
      product: 'opencode',
      channel: 'cli',
      model: 'gpt-5.6',
      project: '/tmp/project',
      eventCount: 2,
      inputTokens: 500,
      cachedInputTokens: 100,
      cacheWriteTokens: 0,
      outputTokens: 50,
      reasoningOutputTokens: 0,
      costUSD: 0.42,
      costSource: 'client_estimate',
      pricingVersion: 'opencode-provider',
    });

    expect(result.estimatedCostUsd).toBe(0.003);
    expect(result.costStatus).toBe('estimated');
    expect(result.costSource).toBe('catalog_estimate');
    expect(result.reportedCostUsd).toBe(0.42);
    expect(result.reportedCostSource).toBe('client_estimate');
  });
});

// ─── calculateCost: cached input ───

describe('calculateCost: cached input', () => {
  it('包含 cached input 的计费使用缓存价格', () => {
    // haiku-4-5: input=$1/M, cached=$0.1/M, output=$5/M
    const result = calculateCost('anthropic', 'claude-code', 'claude-haiku-4-5', {
      inputTokens: 200_000,
      cachedInputTokens: 800_000,
      cacheWriteTokens: 0,
      outputTokens: 100_000,
    });
    // 0.2*1 + 0.8*0.1 + 0.1*5 = 0.2 + 0.08 + 0.5 = $0.78
    expect(result.estimatedCostUsd).toBe(0.78);
    expect(result.costStatus).toBe('exact');
  });
});

// ─── calculateCost: cache_write_5m / cache_write_1h ───

describe('calculateCost: cache write tokens', () => {
  it('包含 cache_write_5m 和 cache_write_1h 的计费', () => {
    // sonnet-4-6: cache_write_5m=$3.75/M, cache_write_1h=$6/M
    // cacheWriteTokens 必须非零，否则 totalTokens=0 会短路返回
    const result = calculateCost('anthropic', 'claude-code', 'claude-sonnet-4-6', {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 1_500_000, // 5m + 1h 总和
      cacheWrite5mTokens: 1_000_000,
      cacheWrite1hTokens: 500_000,
      outputTokens: 0,
    });
    // 1*3.75 + 0.5*6 = 3.75 + 3 = $6.75
    expect(result.estimatedCostUsd).toBe(6.75);
    expect(result.costStatus).toBe('exact');
  });

  it('未提供 cacheWrite5mTokens 时回退到 cacheWriteTokens', () => {
    // sonnet-4-6: cache_write_5m=$3.75/M
    const result = calculateCost('anthropic', 'claude-code', 'claude-sonnet-4-6', {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 1_000_000,
      // 不提供 cacheWrite5mTokens
      outputTokens: 0,
    });
    // fallback: cacheWriteTokens 用于 5m 价格 → 1*3.75 = $3.75
    expect(result.estimatedCostUsd).toBe(3.75);
  });
});

// ─── calculateCost: 模型别名解析 ───

describe('calculateCost: 模型别名解析', () => {
  it('claude-haiku-4-5-20251001 解析为 claude-haiku-4-5', () => {
    const aliased = calculateCost('anthropic', 'claude-code', 'claude-haiku-4-5-20251001', {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
    });
    const direct = calculateCost('anthropic', 'claude-code', 'claude-haiku-4-5', {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
    });
    expect(aliased.estimatedCostUsd).toBe(direct.estimatedCostUsd);
    // 显式 alias 命中视为 exact（catalog 已声明两名等价）
    expect(aliased.costStatus).toBe('exact');
  });
});

// ─── calculateCost: 模型前缀匹配 ───

describe('calculateCost: 模型前缀匹配', () => {
  it('语义化后缀（如 -bedrock）触发前缀回退 estimated', () => {
    const prefixed = calculateCost('anthropic', 'claude-code', 'claude-sonnet-4-6-bedrock', {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
    });
    const direct = calculateCost('anthropic', 'claude-code', 'claude-sonnet-4-6', {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
    });
    expect(prefixed.estimatedCostUsd).toBe(direct.estimatedCostUsd);
    expect(prefixed.costStatus).toBe('estimated');
  });

  it('纯日期后缀不再静默回退（视为独立新版本，未登记则 unavailable）', () => {
    const r = calculateCost('anthropic', 'claude-code', 'claude-sonnet-4-6-20260101', {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
    });
    expect(r.costStatus).toBe('unavailable');
  });
});

// ─── calculateCost: fast 模式（白名单 Opus 4.6/4.7） ───

describe('calculateCost: fast 模式', () => {
  it('Opus 4.7-fast 应 ×6', () => {
    const normal = calculateCost('anthropic', 'claude-code', 'claude-opus-4-7', {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
    });
    const fast = calculateCost('anthropic', 'claude-code', 'claude-opus-4-7-fast', {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
    });
    expect(fast.estimatedCostUsd).toBe(
      Math.round(normal.estimatedCostUsd * 6 * 10000) / 10000,
    );
  });

  it('非 Opus 4.6/4.7 的 -fast 后缀不应放大（白名单防护）', () => {
    const normal = calculateCost('anthropic', 'claude-code', 'claude-sonnet-4-6', {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
    });
    const fast = calculateCost('anthropic', 'claude-code', 'claude-sonnet-4-6-fast', {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
    });
    expect(fast.estimatedCostUsd).toBe(normal.estimatedCostUsd);
  });
});

// ─── calculateCost: 未知模型 ───

describe('calculateCost: 未知模型', () => {
  it('未知模型返回 cost=0, costStatus=unavailable', () => {
    const result = calculateCost('anthropic', 'claude-code', 'totally-unknown-model', {
      inputTokens: 500_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500_000,
    });
    expect(result.estimatedCostUsd).toBe(0);
    expect(result.costStatus).toBe('unavailable');
  });

  it('未知 provider 返回 unavailable', () => {
    const result = calculateCost('unknown-provider', 'unknown-product', 'some-model', {
      inputTokens: 100_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100_000,
    });
    expect(result.estimatedCostUsd).toBe(0);
    expect(result.costStatus).toBe('unavailable');
  });
});

// ─── calculateCost: 全零 token ───

describe('calculateCost: 全零 token', () => {
  it('所有 token 为 0 时返回 cost=0, costStatus=exact', () => {
    const result = calculateCost('anthropic', 'claude-code', 'claude-sonnet-4-6', {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
    });
    expect(result.estimatedCostUsd).toBe(0);
    expect(result.costStatus).toBe('exact');
  });
});

// ─── getWorstCostStatus ───

describe('getWorstCostStatus', () => {
  it('全部 exact → exact', () => {
    expect(getWorstCostStatus(['exact', 'exact', 'exact'])).toBe('exact');
  });

  it('包含 estimated → estimated', () => {
    expect(getWorstCostStatus(['exact', 'estimated', 'exact'])).toBe('estimated');
  });

  it('包含 unavailable → unavailable（优先级最高）', () => {
    expect(getWorstCostStatus(['exact', 'estimated', 'unavailable'])).toBe('unavailable');
  });

  it('空数组 → exact', () => {
    expect(getWorstCostStatus([])).toBe('exact');
  });
});

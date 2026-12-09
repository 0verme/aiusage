import type { CostStatus } from '../types.js';
import type {
  PricingCatalog,
  ModelPricing,
  PricingTier,
  CostCalcInput,
  CostCalcResult,
} from './types.js';
import {
  normalizePricingIdentity,
  normalizePricingModel,
  splitPricingServiceTier,
  type PricingServiceTier,
} from './identity.js';
import { catalog as defaultCatalog } from './catalog.js';

/**
 * Fast 模式按 Anthropic 官方公布的独立价格折算。
 * Opus 4.7 保留旧 6x 倍率供历史日志重算；Opus 4.6 现按标准价。
 * OpenAI Codex 的 fast/priority 倍率另按官方 Codex speed/API priority 口径处理。
 */
const ANTHROPIC_FAST_MULTIPLIERS: Record<string, number> = {
  'claude-opus-5': 2,
  'claude-opus-4-8': 2,
  'claude-opus-4-7': 6,
};

const GOOGLE_PRIORITY_MULTIPLIERS: Record<string, number> = {
  'gemini-3.8-flash': 1.8,
};

const OPENAI_FAST_MULTIPLIERS: Record<string, number> = {
  'gpt-6-astra': 2,
  'gpt-6.2-astra': 2,
  'gpt-6.2-sol': 2,
  'gpt-6.1-sol': 2,
  'gpt-6.1-terra': 2,
  'gpt-6-luna': 2,
  'gpt-5.6-sol': 2,
};

const OPENAI_PRIORITY_MULTIPLIERS: Record<string, number> = {
  'gpt-6-astra': 2,
  'gpt-6.2-astra': 2,
  'gpt-6.2-sol': 2,
  'gpt-6.1-sol': 2,
  'gpt-6.1-terra': 2,
  'gpt-6-luna': 2,
  'gpt-5.6-sol': 2,
};

function getServiceTierMultiplier(
  provider: string,
  product: string,
  resolvedModel: string,
  tier: PricingServiceTier,
): number {
  if (!tier) return 1;

  if (provider === 'openai') {
    // Only explicit request/model-tier evidence reaches this function. Codex
    // config defaults are intentionally not translated into historical tiers.
    const multipliers = tier === 'fast' ? OPENAI_FAST_MULTIPLIERS : OPENAI_PRIORITY_MULTIPLIERS;
    return multipliers[resolvedModel] ?? 1;
  }

  if (provider === 'google' && tier === 'priority') {
    return GOOGLE_PRIORITY_MULTIPLIERS[resolvedModel] ?? 1;
  }

  if (tier === 'fast') {
    return ANTHROPIC_FAST_MULTIPLIERS[resolvedModel] ?? 1;
  }

  return 1;
}

/**
 * resolveModelPricing — alias 精确匹配，再 longest-prefix fallback。
 *
 * 跨档防护：当 model 仅在前缀后多一段"纯数字版本号"（如 `claude-opus-4-7` vs known
 * `claude-opus-4`）时，说明这是一个独立的新版本而非同 family 衍生，拒绝 fallback。
 * 这样可确保未来出现 `claude-opus-4-8` 等新版本被显式登记前，会返回 unavailable
 * 而不是默默按旧版本计算（旧版本可能贵 3 倍）。
 */
function resolveModelInProduct(
  catalog: PricingCatalog,
  models: Record<string, ModelPricing>,
  model: string,
): { resolvedModel: string; pricing: ModelPricing; normalized: boolean } | null {
  const normalizedModel = normalizePricingModel(model, catalog).model;
  const aliasResolved = catalog.aliases[normalizedModel];
  if (aliasResolved && models[aliasResolved]) {
    // Alias 是 catalog 显式声明的等价名（如 claude-opus-4-7-20260201 → claude-opus-4-7），
    // 视为 exact 命中；只有前缀回退（fallback）才算 estimated
    return { resolvedModel: aliasResolved, pricing: models[aliasResolved], normalized: false };
  }

  if (models[normalizedModel]) {
    return { resolvedModel: normalizedModel, pricing: models[normalizedModel], normalized: false };
  }

  // longest-prefix fallback（同 family / 同档位前缀）
  for (const knownModel of Object.keys(models).sort((a, b) => b.length - a.length)) {
    if (models[knownModel].exact_model_only || !normalizedModel.startsWith(`${knownModel}-`)) continue;

    // 跨档防护：剥掉 known 前缀后，若 suffix 仅是版本号数字段（如 `-7`、`-7-20260201`），
    // 视为独立新版本，拒绝回退。这是为了避免 `claude-opus-4-7` 被错误归到旧 `claude-opus-4`。
    const suffix = normalizedModel.slice(knownModel.length + 1); // 去掉 "knownModel-"
    if (/^\d+(?:[-.]\d+)*(?:-\d{6,8})?$/.test(suffix)) continue;

    return { resolvedModel: knownModel, pricing: models[knownModel], normalized: true };
  }

  return null;
}

function resolveModelPricing(
  catalog: PricingCatalog,
  provider: string,
  product: string,
  model: string,
): { resolvedModel: string; pricing: ModelPricing; normalized: boolean } | null {
  const products = catalog.providers[provider];
  if (!products) return null;

  const directModels = products[product]?.models;
  if (directModels) {
    const direct = resolveModelInProduct(catalog, directModels, model);
    if (direct) return direct;
  }

  // The product identifies the client entry point and may differ from the billing product.
  const matches = Object.entries(products)
    .filter(([name]) => name !== product)
    .map(([, value]) => resolveModelInProduct(catalog, value.models, model))
    .filter((value): value is NonNullable<typeof value> => value !== null);

  if (matches.length !== 1) return null;
  // Keep a unique cross-product reference and its evidence, but never label it exact.
  const match = matches[0];
  return { ...match, pricing: { ...match.pricing, force_estimated: true } };
}

/** 根据模型在定价目录中的唯一归属识别真实厂商。 */
export function resolveProviderForModel(
  model: string,
  fallbackProvider: string,
  catalog: PricingCatalog = defaultCatalog,
): string {
  // A configured third-party endpoint is authoritative: gateways may expose
  // Anthropic-compatible model aliases while applying their own billing.
  if (fallbackProvider !== 'anthropic' && fallbackProvider !== 'custom') {
    return fallbackProvider;
  }

  const { model: normalizedModel } = normalizePricingModel(model, catalog);
  const providers = Object.entries(catalog.providers)
    // These entries mirror a canonical provider for gateway/client records;
    // they must not make model ownership ambiguous during inference.
    .filter(([provider]) => provider !== 'custom' && provider !== 'opencode-go')
    .filter(([, products]) => Object.values(products).some(
      product => resolveModelInProduct(catalog, product.models, normalizedModel) !== null,
    ))
    .map(([provider]) => provider);

  return providers.length === 1 ? providers[0] : fallbackProvider;
}

/** 选阶梯：按总 input（含 cached + cache_write）命中。 */
function selectTier(tiers: PricingTier[], totalInputTokens: number): { tier: PricingTier; index: number } {
  for (let i = 0; i < tiers.length; i += 1) {
    const t = tiers[i];
    if (t.threshold === undefined || totalInputTokens <= t.threshold) {
      return { tier: t, index: i };
    }
  }
  return { tier: tiers[tiers.length - 1], index: tiers.length - 1 };
}

/** 折算成 USD。 */
function toUsd(amount: number, currency: ModelPricing['currency'], catalog: PricingCatalog): number {
  if (currency === 'USD') return amount;
  const rate = catalog.fx[currency];
  return rate ? amount / rate : amount;
}

export interface CalculateCostOptions {
  /** 自定义 catalog，便于 Worker 用 env 覆盖汇率等参数。 */
  catalog?: PricingCatalog;
  /**
   * 聚合 breakdown 包含的请求/事件数。
   * 阶梯模型若只能拿到汇总 token，按「平均单次 input」估算档位；
   * requestCount > 1 时 costStatus 会标为 estimated。
   * 精确路径请在 scanner 侧按单次 event 计算并把 costUSD 上传。
   */
  requestCount?: number;
  /** ISO usage day for dated SKU rates. If omitted, use today's UTC date for current rates. */
  usageDate?: string;
  /** Actual request time in Unix milliseconds, never the scan time or file mtime. */
  usageTime?: number;
  /** Evidence about per-request service tier and aggregation. */
  costEvidence?: import('../types.js').CostEvidence;
}

export function calculateCost(
  provider: string,
  product: string,
  model: string,
  tokens: CostCalcInput,
  options: CalculateCostOptions = {},
): CostCalcResult {
  const cat = options.catalog ?? defaultCatalog;
  const pricingIdentity = normalizePricingIdentity({ provider, product, model }, cat);
  const { baseModel } = splitPricingServiceTier(pricingIdentity.canonical.model);
  const serviceTier = pricingIdentity.canonical.serviceTier;
  const pricingProvider = pricingIdentity.canonical.provider;
  const pricingProduct = pricingIdentity.canonical.product;

  const reasoningTokens = tokens.reasoningOutputTokens ?? 0;
  const totalTokens =
    tokens.inputTokens +
    tokens.cachedInputTokens +
    tokens.cacheWriteTokens +
    tokens.outputTokens +
    reasoningTokens;

  const time = options.usageTime !== undefined ? new Date(options.usageTime) : undefined;
  const timedDay = time && Number.isFinite(time.getTime()) ? time.toISOString().slice(0, 10) : undefined;
  const observedDay = options.usageDate ?? timedDay;
  const historical = cat.providers[pricingProvider]?.[pricingProduct]?.historical_models?.[model];
  const match = historical && observedDay && observedDay >= historical.effective_from
    && observedDay <= historical.effective_to
    ? { resolvedModel: model, pricing: historical, normalized: false }
    : resolveModelPricing(cat, pricingProvider, pricingProduct, baseModel);
  const basePricing = match?.pricing;
  const usageDay = observedDay ?? ((basePricing?.effective_from || basePricing?.price_changes?.length)
    ? new Date().toISOString().slice(0, 10) : undefined);
  const resolved = match && (!usageDay || !basePricing?.effective_from || usageDay >= basePricing.effective_from)
    ? match : null;
  let pricing = resolved?.pricing;
  if (pricing?.price_changes && usageDay) {
    for (const { effective_from, ...change } of pricing.price_changes) {
      if (effective_from <= usageDay) pricing = { ...pricing, ...change };
    }
  }

  if (totalTokens === 0) {
    return {
      estimatedCostUsd: 0,
      costStatus: pricing?.force_estimated ? 'estimated' : 'exact',
      pricingVersion: cat.version,
      pricingIdentity,
      resolvedModel: resolved?.resolvedModel,
      isFree: pricing?.is_free,
      sourceUrl: pricing?.source_url,
      checkedAt: pricing?.checked_at,
    };
  }

  const ultrafastMultiplier = serviceTier === 'ultrafast' && resolved && !resolved.normalized
    ? getCodexUltrafastMultiplier(pricing?.codex_ultrafast, options, timedDay)
    : undefined;
  if (!resolved || !pricing || serviceTier === 'unpriced'
    || (serviceTier === 'ultrafast' && ultrafastMultiplier === undefined)) {
    return {
      estimatedCostUsd: 0,
      costStatus: 'unavailable',
      pricingVersion: cat.version,
      pricingIdentity,
      isFree: false,
    };
  }

  const { resolvedModel, normalized } = resolved;
  let costStatus: CostStatus = normalized || pricing.force_estimated
    || (!observedDay && pricing.price_changes?.length) ? 'estimated' : 'exact';
  if (serviceTier === 'ultrafast' && !timedDay) costStatus = 'estimated';
  if (options.costEvidence === 'assumed_standard' || options.costEvidence === 'unknown') {
    costStatus = 'estimated';
  }
  if (pricingProvider === 'openai' && (serviceTier === 'fast' || serviceTier === 'priority')
    && !(serviceTier === 'fast' ? OPENAI_FAST_MULTIPLIERS : OPENAI_PRIORITY_MULTIPLIERS)[resolvedModel]) {
    costStatus = 'estimated';
  }

  // 阶梯：按总 input（含 cached/cw）命中档位
  let unit: PricingTier;
  let matchedTierIndex: number | undefined;
  if (pricing.tiers && pricing.tiers.length > 0) {
    const totalIn = tokens.inputTokens + tokens.cachedInputTokens + tokens.cacheWriteTokens;
    const requestCount = Math.max(1, Math.floor(options.requestCount ?? 1));
    // 多事件汇总时用平均单请求 input 估档；单事件（requestCount=1）则精确。
    const tierInput = totalIn / requestCount;
    const selected = selectTier(pricing.tiers, tierInput);
    unit = selected.tier;
    matchedTierIndex = selected.index;
    if (requestCount > 1 && options.costEvidence !== 'per_request') costStatus = 'estimated';
  } else {
    unit = {
      input_per_million: pricing.input_per_million ?? 0,
      output_per_million: pricing.output_per_million ?? 0,
      cached_input_per_million: pricing.cached_input_per_million ?? null,
      cache_write_per_million: pricing.cache_write_per_million,
      cache_write_5m_per_million: pricing.cache_write_5m_per_million ?? 0,
      cache_write_1h_per_million: pricing.cache_write_1h_per_million ?? 0,
    };
  }

  // cache_write_5m/1h 在阶梯档位里如果没填，回退到顶层
  const cw5Rate = unit.cache_write_5m_per_million ?? pricing.cache_write_5m_per_million ?? 0;
  const cw1hRate = unit.cache_write_1h_per_million ?? pricing.cache_write_1h_per_million ?? 0;
  const hasGenericCacheWriteRate =
    unit.cache_write_per_million !== undefined || pricing.cache_write_per_million !== undefined;
  const genericCwRate = unit.cache_write_per_million ?? pricing.cache_write_per_million ?? 0;
  const cachedRate = unit.cached_input_per_million ?? pricing.cached_input_per_million ?? 0;
  const cacheWriteCost = hasGenericCacheWriteRate
    ? (tokens.cacheWriteTokens / 1_000_000) * genericCwRate
    : ((tokens.cacheWrite5mTokens ?? tokens.cacheWriteTokens) / 1_000_000) * cw5Rate +
      ((tokens.cacheWrite1hTokens ?? 0) / 1_000_000) * cw1hRate;

  const outputRate = unit.output_per_million ?? 0;
  let raw =
    (tokens.inputTokens / 1_000_000) * (unit.input_per_million ?? 0) +
    (tokens.cachedInputTokens / 1_000_000) * (cachedRate ?? 0) +
    cacheWriteCost +
    (tokens.outputTokens / 1_000_000) * outputRate +
    // Reasoning / thought tokens are billed at the output rate (xAI, o-series style).
    (reasoningTokens / 1_000_000) * outputRate;

  // 折算 currency → USD
  raw = toUsd(raw, pricing.currency, cat);

  const finalCost = raw * (ultrafastMultiplier
    ?? getServiceTierMultiplier(pricingProvider, pricingProduct, resolvedModel, serviceTier));

  return {
    estimatedCostUsd: Math.round(finalCost * 10000) / 10000,
    costStatus,
    pricingVersion: cat.version,
    pricingIdentity,
    resolvedModel,
    matchedTierIndex,
    isFree: pricing.is_free,
    sourceUrl: pricing.source_url,
    checkedAt: pricing.checked_at,
  };
}

function getCodexUltrafastMultiplier(
  rate: ModelPricing['codex_ultrafast'],
  { usageTime, usageDate, costEvidence }: CalculateCostOptions,
  timedDay: string | undefined,
): number | undefined {
  if (!rate || costEvidence === 'unknown' || costEvidence === 'assumed_standard') return undefined;
  const cutover = Date.parse(rate.change_at);
  if (usageTime !== undefined) {
    if (!timedDay || timedDay < rate.available_from) return undefined;
    return usageTime < cutover ? rate.multiplier : rate.multiplier_after;
  }

  // A device-local date with no offset is not a Pacific day. Use it only when
  // every possible instant in UTC−12..UTC+14 falls on the same side of the cutover.
  if (!usageDate || !/^\d{4}-\d{2}-\d{2}$/.test(usageDate)) return undefined;
  const midnight = new Date(`${usageDate}T00:00:00Z`);
  if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== usageDate) return undefined;
  const hour = 3_600_000;
  const earliest = midnight.getTime() - 14 * hour;
  const end = midnight.getTime() + 36 * hour;
  if (earliest < Date.parse(rate.available_from)) return undefined;
  if (end <= cutover) return rate.multiplier;
  if (earliest >= cutover) return rate.multiplier_after;
  return undefined;
}

/** Whether OpenAI publishes a separate Fast/Priority rate for this SKU. */
export function hasOpenAIFastMultiplier(model: string): boolean {
  const { baseModel } = splitPricingServiceTier(model);
  return OPENAI_FAST_MULTIPLIERS[baseModel] !== undefined
    || OPENAI_PRIORITY_MULTIPLIERS[baseModel] !== undefined;
}

export function getWorstCostStatus(statuses: CostStatus[]): CostStatus {
  if (statuses.includes('unavailable')) return 'unavailable';
  if (statuses.includes('estimated')) return 'estimated';
  return 'exact';
}

import { canonicalizeModelRoute, displayModelName, modelProviderHint } from '../model.js';
import { parseModelQualifiers, resolveModelRoute, type ModelRoute } from '../routing.js';
import type { PricingCatalog } from './types.js';
import { catalog as defaultCatalog } from './catalog.js';

export type PricingServiceTier = 'fast' | 'priority' | 'ultrafast' | 'unpriced' | null;

export interface PricingIdentityInput {
  provider: string;
  product: string;
  /** Wire lookup key; may include a request tier not present in the log's model name. */
  model: string;
  rawModel?: string;
}

export interface PricingIdentity {
  raw: PricingIdentityInput;
  canonical: {
    provider: string;
    product: string;
    model: string;
    serviceTier: PricingServiceTier;
  };
  route: ModelRoute;
  normalization: string | null;
  unavailableReason?: 'unverified-route' | 'unverified-selector';
}

export interface ModelIdentity {
  rawModel: string;
  pricingModelKey: string;
  pricingServiceTier: PricingServiceTier;
  canonicalModel: string;
  displayName: string;
  providerPrefix?: string;
  provider?: string;
  providerLabel?: string;
  pricingNormalization: string | null;
  route: ModelRoute;
}

/** Compatibility helper for callers supplying a bare Fast/Priority model key. */
export function splitPricingServiceTier(model: string): { baseModel: string; serviceTier: PricingServiceTier } {
  const match = /-(fast|priority)$/i.exec(model);
  return match ? { baseModel: model.slice(0, match.index), serviceTier: match[1].toLowerCase() as 'fast' | 'priority' }
    : { baseModel: model, serviceTier: null };
}

function exactAlias(model: string, catalog: PricingCatalog): string | undefined {
  return Object.hasOwn(catalog.aliases, model) ? catalog.aliases[model] : undefined;
}

function normalizeKey(
  key: string, catalog: PricingCatalog, literal: boolean, codex: boolean,
): { model: string; serviceTier: PricingServiceTier; normalization: string | null } {
  const q = parseModelQualifiers(key);
  const tier = q.serviceSelector;
  const serviceTier = literal ? null
    : tier === 'codex-unpriced-tier' || (tier === 'ultrafast' && !codex) ? 'unpriced' : tier ?? null;
  const base = literal ? key : q.baseModel;
  const model = exactAlias(base, catalog) ?? base;
  const rules = [!literal && q.contextWindow && `context-window:${q.contextWindow}`,
    !literal && q.effort && `effort:${q.effort}`, serviceTier && `service-tier:${serviceTier}`,
    model !== base && `model-alias:${base}->${model}`].filter(Boolean);
  return { model, serviceTier, normalization: rules.length ? rules.join(',') : null };
}

export function normalizePricingModel(model: string, catalog: PricingCatalog = defaultCatalog) {
  const key = resolveModelRoute(model).normalizedModel;
  return normalizeKey(key, catalog, exactAlias(key, catalog) !== undefined, false);
}

export function getPricingModelKey(model: string, catalog: PricingCatalog = defaultCatalog): string {
  return normalizePricingModel(model, catalog).model;
}

export function resolveModelIdentity(rawModel: string, catalog: PricingCatalog = defaultCatalog): ModelIdentity {
  const route = resolveModelRoute(rawModel);
  const pricing = normalizeKey(route.normalizedModel, catalog, exactAlias(route.normalizedModel, catalog) !== undefined, false);
  const providerHint = modelProviderHint(rawModel);
  const canonicalModel = canonicalizeModelRoute(route);
  return {
    rawModel, route, canonicalModel, displayName: displayModelName(canonicalModel),
    pricingModelKey: pricing.model, pricingServiceTier: pricing.serviceTier,
    providerPrefix: providerHint?.prefix, provider: providerHint?.id ?? route.vendor,
    providerLabel: providerHint?.label, pricingNormalization: pricing.normalization,
  };
}

/**
 * Caller product/provider are independent evidence. The route can veto an unsafe
 * lookup but cannot promote an agent/gateway name into a vendor billing account.
 */
export function normalizePricingIdentity(
  input: PricingIdentityInput,
  catalog: PricingCatalog = defaultCatalog,
  costEvidence?: import('../types.js').CostEvidence,
): PricingIdentity {
  const raw = { ...input };
  const rawProvider = input.provider.trim().toLowerCase();
  const rawProduct = input.product.trim().toLowerCase();
  const route = resolveModelRoute(input.rawModel ?? input.model);
  const keyRoute = input.rawModel == null || input.rawModel === input.model ? route : resolveModelRoute(input.model);
  let provider = rawProvider;
  let product = rawProduct;
  if (provider === 'openai-codex' || provider === 'openai_codex') {
    provider = 'openai';
    if (product === 'pi') product = 'codex';
  } else if (provider === 'xai' && product === 'pi') {
    product = 'grok-build';
  } else if (provider === 'github-copilot') {
    provider = 'github';
    if (product === 'pi') product = 'copilot-cli';
  }

  let key = keyRoute.normalizedModel;
  const rules: string[] = [];
  let unavailableReason: PricingIdentity['unavailableReason'];
  const supportedWrapper = (value: ModelRoute) => !value.unresolved && value.vendor === 'google'
    && provider === 'google' && rawProduct === 'antigravity'
    && (value.route?.prefix === 'agy-cli' || value.route?.prefix === 'antigravity');
  // Both the original string and client lookup key must pass the route check.
  // An explicitly catalogued full ID is allowed, never a shortened gateway key.
  for (const value of route === keyRoute ? [route] : [route, keyRoute]) {
    if (!value.normalizedModel.includes('/')) continue;
    if (supportedWrapper(value)) {
      rules.push(`route:${value.route!.prefix}->antigravity`);
      if (value === keyRoute) key = value.model;
      else if (value.model !== keyRoute.model) unavailableReason = 'unverified-route';
    } else if (value.normalizedModel !== key || !hasLiteralKey(catalog, provider, product, key)) {
      unavailableReason = 'unverified-route';
      key = value.normalizedModel;
      break;
    }
  }

  // Older Claude scanners dropped dates and context windows before sending the
  // key. Recover the original when the key matches that specific legacy form.
  if (!unavailableReason && rawProduct === 'claude-code' && route !== keyRoute && !route.normalizedModel.includes('/')) {
    const legacy = route.normalizedModel.replace(/\[\d+[a-z]*\]$/, '').replace(/-\d{8}$/, '');
    if (legacy !== route.normalizedModel && (key === legacy || key === `${legacy}-fast`)) {
      key = key === legacy ? route.normalizedModel : `${route.normalizedModel}-fast`;
      rules.push('restored-claude-source-model');
    }
  }

  const literal = hasLiteralKey(catalog, provider, product, key);
  const qualifiers = parseModelQualifiers(key);
  const sourceQualifiers = route.qualifiers;
  const pricing = normalizeKey(key, catalog, literal, provider === 'openai' && rawProduct === 'codex');
  const sameLiteralSource = literal && key === route.normalizedModel;
  const sourceTier = sourceQualifiers.serviceSelector;
  const codex = rawProduct === 'codex' && provider === 'openai';
  const legacyCodexStandard = codex && (sourceTier === 'fast' || sourceTier === 'priority') && !qualifiers.serviceSelector;
  // E: a recorded request tier is more specific than the model-name hint.
  const codexRequestTier = codex && costEvidence === 'per_request' && sourceQualifiers.baseModel === qualifiers.baseModel;
  if (!sameLiteralSource && !unavailableReason && (qualifiers.conflictingSelectors || sourceQualifiers.conflictingSelectors
      || (!literal && (qualifiers.effort || /[:\[\]]/.test(qualifiers.baseModel) || qualifiers.baseModel.endsWith('-tiered')))
      || (sourceQualifiers.effort && key !== route.normalizedModel)
      || (sourceTier && sourceTier !== qualifiers.serviceSelector && !legacyCodexStandard && !codexRequestTier)
      || (sourceQualifiers.contextWindow && sourceQualifiers.contextWindow !== qualifiers.contextWindow)
      || (!literal && qualifiers.contextWindow && !hasContextReference(provider, rawProduct, pricing.model, qualifiers.contextWindow)))) {
    unavailableReason = 'unverified-selector';
  }

  if ((provider === 'custom' || provider === 'opencode-go') && /^deepseek-/.test(pricing.model)) {
    product = 'deepseek-chat';
  }
  if (rawProduct === 'opencode' && ['deepseek-v4.1-flash-free', 'glm-5.3-flash-free'].includes(pricing.model)) {
    provider = 'opencode';
    product = 'opencode';
  }
  if (provider !== rawProvider) rules.push(`provider:${rawProvider}->${provider}`);
  if (product !== rawProduct) rules.push(`product:${rawProduct}->${product}`);
  if (pricing.normalization) rules.push(pricing.normalization);

  return {
    raw, route, unavailableReason,
    canonical: { provider, product, model: pricing.model, serviceTier: pricing.serviceTier },
    normalization: rules.length ? rules.join(';') : null,
  };
}

function hasLiteralKey(catalog: PricingCatalog, provider: string, product: string, key: string): boolean {
  const models = catalog.providers[provider]?.[product]?.models;
  const alias = exactAlias(key, catalog);
  return !!models && (Object.hasOwn(models, key) || (alias !== undefined && Object.hasOwn(models, alias)));
}

function hasContextReference(provider: string, product: string, model: string, window: string): boolean {
  // Keep the existing [1m] API-equivalent references. A window is a capacity
  // attribute, not the request's actual input length or the selected price tier.
  if (window !== '1m') return false;
  return (provider === 'anthropic' && product === 'claude-code' && model.startsWith('claude-'))
    || ((provider === 'deepseek' || provider === 'custom' || provider === 'opencode-go') && /^deepseek-/.test(model));
}

import type { PricingCatalog, PricingTier } from '@aiusage/shared';

type RateField = Exclude<keyof PricingTier, 'threshold'>;
type ModelMap = Record<string, unknown>;
export interface PricingProductResponse {
  models: ModelMap;
  historical_models: ModelMap;
}

// The Worker sends the shared catalog unchanged. Older Workers omitted fx and
// used flat *_usd fields; individual model entries are untrusted JSON.
export type PricingCatalogResponse = Pick<PricingCatalog, 'version' | 'aliases'> & {
  cnyPerUsd: number | null;
  providers: Record<string, Record<string, PricingProductResponse>>;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function validRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function parsePricingCatalog(value: unknown): PricingCatalogResponse {
  const data = record(value);
  const providers = record(data?.providers);
  const aliases = record(data?.aliases);
  if (typeof data?.version !== 'string' || !providers || !aliases) {
    throw new Error('Invalid pricing catalog');
  }
  const cny = record(data.fx)?.CNY;
  return {
    version: data.version,
    cnyPerUsd: validRate(cny) && cny > 0 ? cny : null,
    aliases: Object.fromEntries(Object.entries(aliases).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
    providers: Object.fromEntries(Object.entries(providers).map(([provider, products]) => [
      provider,
      Object.fromEntries(Object.entries(record(products) ?? {}).map(([product, value]) => {
        const data = record(value);
        return [product, { models: record(data?.models) ?? {}, historical_models: record(data?.historical_models) ?? {} }];
      })),
    ])),
  };
}

const numbers = new Intl.NumberFormat('en-US');
const usd = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', useGrouping: false, minimumFractionDigits: 2, maximumFractionDigits: 6,
});

export function formatPricingRate(rate: number | null): string {
  if (rate === null) return '--';
  if (rate > 0 && rate < 0.000001) return '<$0.000001';
  return usd.format(rate === 0 ? 0 : rate);
}

function isoDay(value: unknown): string | undefined {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
}

interface RateTier {
  bounds?: string;
  rates: Record<RateField, number | null>;
  genericCacheWrite: boolean;
}

function rateRows(model: Record<string, unknown>, cnyRate: number | null): RateTier[] {
  const exchange = model.currency === 'USD' ? 1 : model.currency === 'CNY' ? cnyRate : null;
  const malformedTiers = model.tiers != null && !Array.isArray(model.tiers);
  const tiers = Array.isArray(model.tiers) && model.tiers.length > 0 ? model.tiers : null;

  function rate(unit: Record<string, unknown>, field: RateField, fallback = false): number | null {
    // Fork: tier input/output never use the model's flat price; cache rates
    // fall back when the tier omits them (including null cache read).
    const source = fallback && unit[field] == null && !Object.hasOwn(unit, `${field}_usd`) ? model : unit;
    if (!Object.hasOwn(source, field)) {
      const legacy = source[`${field}_usd`];
      return validRate(legacy) ? legacy : null;
    }
    const raw = source[field];
    if (!validRate(raw) || exchange === null) return null;
    const converted = raw / exchange;
    return validRate(converted) && (converted !== 0 || raw === 0) ? converted : null;
  }

  let previous = 0;
  return (tiers ?? [model]).map((value, index) => {
    const unit = record(value);
    // Invalid tier entries have no trustworthy rate (including fallbacks).
    const read = (field: RateField, fallback = false) => unit && !malformedTiers ? rate(unit, field, fallback) : null;
    const genericField = 'cache_write_per_million';
    const genericCacheWrite = unit?.[genericField] !== undefined || model[genericField] !== undefined
      || Object.hasOwn(unit ?? {}, `${genericField}_usd`) || Object.hasOwn(model, `${genericField}_usd`);
    let bounds: string | undefined;
    if (tiers) {
      const upper = unit?.threshold;
      const lowerLabel = index === 0 ? '' : `> ${numbers.format(previous)}`;
      if (unit && Number.isFinite(previous) && validRate(upper) && Number.isSafeInteger(upper)
        && (index === 0 || upper > previous)) {
        bounds = `${lowerLabel ? `${lowerLabel} – ` : ''}≤ ${numbers.format(upper)}`;
        previous = upper;
      } else if (unit && upper === undefined && index === tiers.length - 1 && Number.isFinite(previous)) {
        bounds = lowerLabel || '≥ 0';
      } else {
        bounds = '--';
        previous = NaN;
      }
    }
    return {
      bounds,
      genericCacheWrite,
      rates: {
        input_per_million: read('input_per_million'),
        output_per_million: read('output_per_million'),
        cached_input_per_million: read('cached_input_per_million', true),
        cache_write_per_million: read(genericField, true),
        cache_write_5m_per_million: genericCacheWrite ? null : read('cache_write_5m_per_million', true),
        cache_write_1h_per_million: genericCacheWrite ? null : read('cache_write_1h_per_million', true),
      },
    };
  });
}

export function pricingDisplay(value: unknown, cnyRate: number | null) {
  let model = record(value) ?? {};
  const to = isoDay(model.effective_to);
  let from = isoDay(model.effective_from);
  const periods: Array<{ rows: RateTier[]; from?: string; to?: string; before?: string }> = [];

  // Window C's optional upgrade: each dated patch overlays the preceding
  // rates, in catalog order. Keep all periods visible rather than copy date
  // selection into the Dashboard. End boundaries use exclusive "Before".
  for (const value of Array.isArray(model.price_changes) ? model.price_changes : []) {
    const change = record(value);
    const next = isoDay(change?.effective_from);
    if (!change || !next || (from && next < from) || (to && next > to)) continue;
    if (next !== from) periods.push({ rows: rateRows(model, cnyRate), from, before: next });
    const { currency: _currency, ...override } = change;
    model = { ...model, ...override };
    from = next;
  }
  periods.push({ rows: rateRows(model, cnyRate), from, to });
  return periods;
}

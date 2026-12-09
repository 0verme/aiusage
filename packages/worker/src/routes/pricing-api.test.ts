import { describe, expect, it } from 'vitest';
import { getPricingCatalog, PRICING_VERSION, type PricingCatalog } from '@aiusage/shared';
import { handlePricingApi } from './pricing-api.js';

describe('pricing API', () => {
  it('is an uncached current pricing authority response', async () => {
    const response = handlePricingApi();
    const body = await response.json() as PricingCatalog;

    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(body.version).toBe(PRICING_VERSION);
    expect(body).toEqual(JSON.parse(JSON.stringify(getPricingCatalog())));
  });
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getPricingCatalog } from '@aiusage/shared';
import { I18N } from '../i18n';
import { PricingCatalogView } from '../pages/pricing-page';
import { formatPricingRate, parsePricingCatalog, pricingDisplay } from './pricing-display';

function renderCatalog(catalog: unknown) {
  return renderToStaticMarkup(createElement(PricingCatalogView, {
    catalog: parsePricingCatalog(catalog),
    isDark: false,
    t: I18N.en,
  }));
}

test('SSR renders every current and historical model and alias in the real pricing API payload', () => {
  const catalog = getPricingCatalog();
  const html = renderCatalog(JSON.parse(JSON.stringify(catalog)));
  for (const products of Object.values(catalog.providers)) {
    for (const [product, { models, historical_models }] of Object.entries(products)) {
      assert.ok(html.includes(`>${product}<`), product);
      for (const model of [...Object.keys(models), ...Object.keys(historical_models ?? {})]) {
        assert.ok(html.includes(`>${model}<`), `${product}/${model}`);
      }
    }
  }
  for (const alias of Object.keys(catalog.aliases)) assert.ok(html.includes(`>${alias}<`), alias);
  assert.doesNotMatch(html, /\$(NaN|Infinity)|>undefined</);
});

function fixture(models: Record<string, unknown>, fx?: unknown, historical_models?: Record<string, unknown>) {
  return { version: 'test', aliases: {}, fx, providers: { vendor: { product: { models, historical_models } } } };
}

function cells(html: string, model: string) {
  const row = html.split('<tr ').find((row) => row.includes(`>${model}<`));
  assert.ok(row, model);
  return [...row.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map(([, cell]) => cell);
}

test('keeps explicit zero separate from absent, null or invalid fields and supports older USD payloads', () => {
  const html = renderCatalog(fixture({
    broken: { currency: 'USD', input_per_million: NaN, input_per_million_usd: 99, cached_input_per_million: null, output_per_million: Infinity },
    malformed: null,
    free: { currency: 'USD', input_per_million: 0, output_per_million: 0 },
    mixed: { currency: 'USD', input_per_million: 1, input_per_million_usd: 99, cached_input_per_million: 0, output_per_million: undefined },
    legacy: { input_per_million_usd: 2, output_per_million_usd: 5, cached_input_per_million_usd: 0 },
    missingFx: { currency: 'CNY', input_per_million: 2, output_per_million: 0 },
    invalidCurrency: { currency: 'EUR', input_per_million: 2, output_per_million: 0 },
  }));
  for (const model of ['broken', 'malformed', 'missingFx', 'invalidCurrency']) {
    assert.deepEqual(cells(html, model).slice(1), ['--', '--', '--'], model);
  }
  assert.deepEqual(cells(html, 'free').slice(1), ['$0.00', '--', '$0.00']);
  assert.deepEqual(cells(html, 'mixed').slice(1), ['$1.00', '$0.00', '--']);
  assert.deepEqual(cells(html, 'legacy').slice(1), ['$2.00', '$0.00', '$5.00']);
});

test('renders separately dated original catalog entries and tier rates including fallback and generic writes', () => {
  const html = renderCatalog(fixture({
    dated: { currency: 'CNY', effective_from: '2026-09-01', input_per_million: 8, output_per_million: 16, cached_input_per_million: 0 },
    tiered: { currency: 'CNY', cached_input_per_million: 2, cache_write_1h_per_million: 6, tiers: [
      { threshold: 32_000, input_per_million: 4, output_per_million: 16, cached_input_per_million: null, cache_write_5m_per_million: 5 },
      { input_per_million: 8, output_per_million: 32, cached_input_per_million: 0, cache_write_per_million: 12, cache_write_5m_per_million: 99 },
    ] },
  }, { CNY: 2 }, {
    dated: { currency: 'USD', effective_from: '2026-08-01', effective_to: '2026-08-31', input_per_million: 0, output_per_million: 2 },
  }));
  assert.match(html, /Effective from.*2026-09-01/);
  assert.match(html, /Historical price.*2026-08-01.*2026-08-31/);
  assert.equal(html.split('>dated<').length - 1, 2);
  const [, ...firstTier] = cells(html, 'tiered');
  assert.deepEqual(firstTier, ['$2.00', '$1.00', '--', '$2.50', '$3.00', '$8.00']);
  assert.deepEqual(cells(html, '&gt; 32,000').slice(1), ['$4.00', '$0.00', '$6.00', '--', '--', '$16.00']);
  assert.match(html, /≤ 32,000/);
});

test('keeps dated partial overrides in separate periods without overwriting the base rates', () => {
  const html = renderCatalog(fixture({ changing: {
    currency: 'USD', effective_from: '2026-07-01', input_per_million: 1, cached_input_per_million: 0.1, output_per_million: 9,
    price_changes: [
      { effective_from: '2026-08-01', input_per_million: 2 },
      { effective_from: '2099-09-01', output_per_million: 11 },
    ],
  } }));
  assert.match(html, /Effective from 2026-07-01 · Before 2026-08-01.*\$1\.00.*\$0\.10.*\$9\.00/);
  assert.match(html, /Effective from 2026-08-01 · Before 2099-09-01.*\$2\.00.*\$0\.10.*\$9\.00/);
  assert.match(html, /Effective from 2099-09-01.*\$2\.00.*\$0\.10.*\$11\.00/);
});

test('invalid tiers and exchange rates do not invent dollar values or use flat tier input prices', () => {
  const [period] = pricingDisplay({
    currency: 'USD', input_per_million: 99, tiers: [null, { input_per_million: '2', output_per_million: 4 }],
  }, null);
  assert.deepEqual(period.rows.map((r) => r.rates.input_per_million), [null, null]);
  assert.deepEqual(period.rows.map((r) => r.rates.output_per_million), [null, 4]);
  assert.deepEqual(period.rows.map((r) => r.bounds), ['--', '--']);
  for (const invalid of [NaN, -1, Infinity, 0, '7.2', null]) {
    const cny = { currency: 'CNY', input_per_million: 5, output_per_million: 0 };
    assert.deepEqual(cells(renderCatalog(fixture({ cny }, { CNY: invalid })), 'cny').slice(1), ['--', '--', '--']);
  }
  assert.equal(formatPricingRate(0.00000004), '<$0.000001');
  assert.throws(() => parsePricingCatalog(null), /Invalid pricing catalog/);
});

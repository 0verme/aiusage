import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CostTrendTooltipContent } from '../components/cost-trend-chart';
import { ChartContainer } from '../components/ui/chart';

type Payload = NonNullable<ComponentProps<typeof CostTrendTooltipContent>['payload']>;

function renderTooltip(payload: Payload, unknownProviders?: ReadonlySet<string>) {
  return renderToStaticMarkup(createElement(ChartContainer, { config: {} },
    createElement(CostTrendTooltipContent, { active: true, payload, label: '2026-08-20', currency: 'USD', unknownProviders }),
  ));
}

test('cost tooltip sorts known amounts, hides only known zero and keeps unavailable amounts', () => {
  const payload: Payload = [
    { name: 'Low', value: 2 },
    { name: 'Free', value: 0 },
    { name: 'Unknown', value: 0 },
    { name: 'Missing' },
    { name: 'Invalid', value: NaN },
    { name: 'StringZero', value: '0' },
    { name: 'High', value: 8 },
    { name: 'Partial', value: 4 },
  ];
  const html = renderTooltip(payload, new Set(['Unknown', 'Partial']));
  assert.doesNotMatch(html, /Free|\$0\.00/);
  assert.match(html, /High.*\$8\.00.*Partial.*\$4\.00 \+ N\/A.*Low.*\$2\.00.*Unknown.*N\/A.*Missing.*N\/A.*Invalid.*N\/A.*StringZero.*N\/A/);
  assert.equal(payload[0].name, 'Low');
  assert.equal(payload.length, 8);
});

test('does not render an empty tooltip for a day with only known zero values', () => {
  const html = renderTooltip([{ name: 'Free', value: 0 }]);
  assert.doesNotMatch(html, /Aug 20|Free/);
});

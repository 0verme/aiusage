import { useMemo, type ComponentProps } from 'react';
import {
  Bar, BarChart, CartesianGrid, ResponsiveContainer, XAxis, YAxis,
} from 'recharts';
import {
  ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig,
} from './ui/chart';
import type { OverviewPayload } from '../hooks/use-overview';
import { getChartColors, providerLabel, PROVIDER_COLORS } from '../constants';
import { formatUsd, formatUsdFull, shortDate, longDate } from '../utils/format';
import { pivotProviderTrend } from '../utils/data';
import { EmptyState, ChartLegend } from './chart-helpers';
import { useIsDark } from '../hooks/use-dark';
import type { CurrencyMode } from '../hooks/use-cny-rate';

export function CostTrendTooltipContent({ active, label, payload, currency = 'auto', unknownProviders }: Pick<
  ComponentProps<typeof ChartTooltipContent>, 'active' | 'payload' | 'label'
> & { currency?: CurrencyMode; unknownProviders?: ReadonlySet<string> }) {
  if (!active || !payload?.length) return null;
  const items = payload.flatMap((item) => {
    const amount = typeof item.value === 'number' && Number.isFinite(item.value) ? item.value : null;
    const incomplete = unknownProviders?.has(String(item.dataKey ?? item.name));
    if (amount === 0 && !incomplete) return [];
    return [{ item, amount: amount === 0 ? null : amount, incomplete }];
  }).sort((a, b) => a.amount === b.amount ? 0 : (b.amount ?? -Infinity) - (a.amount ?? -Infinity));

  return (
    <ChartTooltipContent
      active={active}
      label={label}
      labelFormatter={longDate}
      payload={items.map(({ item, amount, incomplete }) => ({
        ...item,
        value: amount === null ? 'N/A' : `${formatUsdFull(amount, currency)}${incomplete ? ' + N/A' : ''}`,
      }))}
    />
  );
}

export function CostTrendChart({
  data,
  providerTrend,
  currency = 'auto',
}: {
  data: OverviewPayload['dailyTrend'];
  providerTrend: OverviewPayload['providerDailyTrend'];
  currency?: CurrencyMode;
}) {
  const isDark = useIsDark();
  const { data: pivoted, providers, unknownByDay } = useMemo(
    () => pivotProviderTrend(data, providerTrend),
    [data, providerTrend],
  );
  if (!data.length) return <EmptyState label="No data" />;

  const barW = data.length <= 7 ? 94 : data.length <= 30 ? 47 : 20;
  const fallback = getChartColors(isDark);
  const colorFor = (p: string, i: number) => PROVIDER_COLORS[p] ?? fallback[i % fallback.length];

  const config = Object.fromEntries(
    providers.map((p, i) => [p, { label: providerLabel(p), color: colorFor(p, i) }]),
  ) satisfies ChartConfig;

  return (
    <>
      <div className="chart-scroll">
        <ChartContainer config={config} className="chart-container trend-chart-container w-full">
          <ResponsiveContainer width="100%" height="100%">
          <BarChart data={pivoted} margin={{ top: 12, left: 4, right: 12, bottom: 0 }} barSize={barW}>
            <CartesianGrid vertical={false} strokeDasharray="3 3" className="stroke-slate-100 dark:stroke-white/[0.06]" />
            <XAxis
              dataKey="usageDate" tickLine={false} axisLine={false}
              tickMargin={12} tickFormatter={shortDate} minTickGap={36}
              className="fill-slate-400 dark:fill-slate-500" fontSize={11}
            />
            <YAxis
              tickLine={false} axisLine={false} width={48} tickMargin={8}
              tickFormatter={(v) => formatUsd(Number(v), currency)} className="fill-slate-400 dark:fill-slate-500" fontSize={11}
            />
            <ChartTooltip<number, string>
              cursor={{ fill: isDark ? 'rgba(51,65,85,0.3)' : '#f8fafc' }}
              content={({ active, label, payload }) => (
                <CostTrendTooltipContent
                  active={active}
                  label={label}
                  payload={payload}
                  currency={currency}
                  unknownProviders={unknownByDay.get(String(label))}
                />
              )}
            />
            {providers.map((p, i) => (
              <Bar
                key={p}
                dataKey={p}
                stackId="cost"
                fill={colorFor(p, i)}
                radius={i === providers.length - 1 ? [3, 3, 0, 0] : [0, 0, 0, 0]}
              />
            ))}
          </BarChart>
          </ResponsiveContainer>
        </ChartContainer>
      </div>
      {providers.length > 1 && (
        <ChartLegend
          items={providers.map((p, i) => ({
            label: providerLabel(p),
            color: colorFor(p, i),
          }))}
        />
      )}
    </>
  );
}

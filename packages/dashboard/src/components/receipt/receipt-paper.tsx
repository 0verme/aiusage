import { forwardRef, type ReactNode } from 'react';
import type { Locale } from '../../i18n';
import { formatCompact, formatNumber, formatPercent, formatUsdFull } from '../../utils/format';
import type { ReceiptData, Period } from '../../utils/receipt-data';
import { SITE_TITLE } from '../../site-config';
import { receiptCopy } from './copy';

const width = 400;
const ink = '#282820';
const muted = '#625f52';
const mono = "Menlo, Consolas, 'Courier New', monospace";
const sans = "'Helvetica Neue', Arial, 'PingFang SC', sans-serif";

function wrap(value: string, columns: number) {
  const lines = [''];
  let used = 0;
  for (const char of value) {
    const units = char.codePointAt(0)! > 255 ? 2 : 1;
    if (used + units > columns) { lines.push(''); used = 0; }
    lines[lines.length - 1] += char;
    used += units;
  }
  return lines;
}

interface Props { data: ReceiptData; period: Period; locale: Locale; labels: string[]; host: string }

export const ReceiptPaper = forwardRef<SVGSVGElement, Props>(function ReceiptPaper({ data, period, locale, labels, host }, ref) {
  const t = receiptCopy[locale];
  const nodes: ReactNode[] = [];
  let y = 29;
  function print(value: string, x: number, size = 13, anchor: 'start' | 'middle' | 'end' = 'start', weight = 400, color = ink) {
    nodes.push(<text key={nodes.length} x={x} y={y} fontSize={size} textAnchor={anchor} fontWeight={weight} fill={color}>{value}</text>);
  }
  function center(value: string, size: number, weight = 400, color = ink) {
    print(value, width / 2, size, 'middle', weight, color);
  }
  function rule() {
    nodes.push(<path key={nodes.length} d={`M24 ${y}h352`} stroke="#857f6e" strokeDasharray="4 4" />);
    y += 22;
  }
  function pair(label: string, value: string) {
    print(label, 24, 12, 'start', 400, muted);
    print(value, 376, 13, 'end', 600);
    y += 19;
  }
  const { total, kpis } = data;
  const money = (p: typeof total.pricing) => p.pricedRows
    ? formatUsdFull(p.knownUsd, 'USD') + (p.pricedRows < p.totalRows ? '*' : '') : '—';
  const partial = total.pricing.pricedRows < total.pricing.totalRows;
  const hasFilters = Object.values(data.scope).some(Boolean);

  center('★   ★   ★', 11);
  y += 38;
  nodes.push(<text key="masthead" x="200" y={y} textAnchor="middle" fontFamily={sans} fontWeight="900" fontSize="40" letterSpacing="-2.4" fill={ink}>AIUSAGE</text>);
  y += 22;
  center(locale === 'zh' ? 'AI 消费小票' : 'USAGE RECEIPT', 16, 700);
  y += 15;
  center('YOUR INTELLIGENCE RECEIPT', 10, 400, muted);
  y += 15;
  rule();
  pair(t.period, t[period] + '  /  UTC');
  pair(t.date, data.startDate === data.endDate ? data.startDate : data.startDate + ' – ' + data.endDate);
  const counts = (Object.keys(data.scope) as (keyof typeof data.scope)[])
    .filter(k => data.scope[k]).map(k => data.scope[k] + ' ' + t[k]);
  pair(t.scope, hasFilters ? t.filtered : t.all);
  const dimensions = [...data.selectedTools, ...data.selectedModels];
  const details = [...counts, ...dimensions.slice(0, 3), ...(dimensions.length > 3 ? ['…'] : []), ...labels];
  for (const line of wrap(details.join(' · '), 46).filter(Boolean)) {
    print(line, 24, 12); y += 16;
  }
  y -= 6; rule();
  print(t.model.toUpperCase(), 24, 11); print(t.tokens.toUpperCase(), 275, 11, 'end'); print('USD', 376, 11, 'end');
  y += 22;
  for (const [index, row] of data.lines.entries()) {
    const lines = wrap(row.model ?? t.others, 21);
    if (index === 0 && row.pricing.knownUsd > 0) {
      nodes.push(<rect key="highlight" x="18" y={y - 15} width="364" height={lines.length * 17 + 4} rx="2" fill="#ebd683" opacity=".8" />);
    }
    print(data.unavailable ? '—' : formatCompact(row.tokens), 275, 13, 'end');
    const cost = money(row.pricing);
    print(cost, 376, Math.min(13, 127 / cost.length), 'end');
    for (const line of lines) { print(line, 24, 13, 'start', 600); y += 17; }
    if (row.pricing.unverifiedUsd > 0.00005) pair(t.legacy, formatUsdFull(row.pricing.unverifiedUsd, 'USD'));
    y += 6;
  }
  rule();
  if (!data.unavailable) {
    pair(t.input, formatNumber(kpis.inputTokens)); pair(t.cached, formatNumber(kpis.cachedTokens));
    if (data.cacheWrite) pair(t.write, formatNumber(data.cacheWrite));
    pair(t.output, formatNumber(kpis.outputTokens));
    if (kpis.inputTokens + kpis.cachedTokens > 0) pair(t.hit, formatPercent(kpis.cacheHitRate));
  }
  pair(t.sessions, formatNumber(data.sessions));
  if (data.devices !== undefined) pair(t.active, formatNumber(data.devices));
  if (data.streak) pair(t.streak + ' (' + data.streakDate + ')', data.streak + ' ' + t.days);
  rule();
  pair(t.total, data.unavailable ? '—' : formatNumber(total.tokens));
  y += 2;
  print(t.cost, 24, 13, 'start', 700);
  y += 34;
  const amount = total.pricing.pricedRows ? money(total.pricing) : t.unknown;
  print(amount, 24, Math.min(34, 380 / amount.length), 'start', 700);
  nodes.push(<g key="stamp" transform={`translate(319 ${y - 14}) rotate(-9)`} fill="#a34435" stroke="#a34435">
    <rect x="-51" y="-15" width="102" height="33" rx="3" fill="none" strokeWidth="2.5"/>
    <rect x="-47" y="-11" width="94" height="25" rx="1" fill="none" strokeWidth=".7"/>
    <text y="7" textAnchor="middle" stroke="none" fontSize="17" fontWeight="800" letterSpacing="1">{t.stamp}</text>
  </g>);
  y += 20;
  if (partial) { print('— ' + t.unknown + (total.pricing.pricedRows ? '   * ' + t.partial : ''), 24, 11); y += 16; }
  if (total.pricing.unverifiedUsd > 0.00005) pair(t.legacy, formatUsdFull(total.pricing.unverifiedUsd, 'USD'));
  if (data.kpis.totalTokens > 0) { pair(t.coverage, formatPercent(data.coverage)); }
  print(t.note, 24, 11, 'start', 400, muted); y += 16;
  print(data.partialSync ? t.partialSync : t.sync, 24, 11, 'start', 400, muted); y += 18;
  if (data.updated) {
    print(t.updated + ' ' + data.updated.slice(0, 16).replace('T', ' ') + ' UTC', 24, 11, 'start', 400, muted);
    y += 17;
  }
  rule();
  const serial = data.startDate.replaceAll('-', '') + (data.startDate === data.endDate ? '' : '–' + data.endDate.replaceAll('-', ''));
  const bars = Array.from({ length: 60 }, (_, i) => (serial.charCodeAt(i % serial.length) + i * 7) % 3 + 1);
  let x = 200 - bars.reduce((sum, bar) => sum + bar + 1, 0) / 2;
  for (const bar of bars) {
    nodes.push(<rect key={nodes.length} x={x} y={y - 9} width={bar} height="21" fill={ink}/>);
    x += bar + 1;
  }
  y += 25; center('NO. ' + serial, 11); y += 19;
  for (const line of wrap(SITE_TITLE + ' · ' + host, 50)) { center(line, 11, 400, muted); y += 15; }
  const height = y + 8;
  const edge = `M0 0H400V${height - 5}` + 'l-5 5 -5 -5'.repeat(40) + 'Z';
  return <svg ref={ref} xmlns="http://www.w3.org/2000/svg" viewBox={`0 0 400 ${height}`} width={width} height={height}
    role="img" aria-label={t.title} fontFamily={mono}>
    <title>{t.title}</title>
    <desc>{[data.startDate, data.endDate, t.total, data.unavailable ? t.unknown : formatNumber(total.tokens), t.cost, amount, partial ? t.partial : undefined, t.sync].filter(Boolean).join(' · ')}</desc>
    <defs>
      <linearGradient id="receipt-stock" x2="1" y2=".16" gradientUnits="objectBoundingBox">
        <stop stopColor="#ece6d4"/><stop offset=".09" stopColor="#f9f5e7"/><stop offset=".72" stopColor="#faf6e9"/><stop offset="1" stopColor="#f0ead8"/>
      </linearGradient>
      <pattern id="receipt-fiber" width="7" height="9" patternUnits="userSpaceOnUse">
        <path d="M1 2h1m2 4h2M0 8h1" stroke="#59472c" strokeWidth=".65" opacity=".13"/>
      </pattern>
    </defs>
    <path d={edge} fill="url(#receipt-stock)"/><path d={edge} fill="url(#receipt-fiber)"/>
    {nodes}
  </svg>;
});

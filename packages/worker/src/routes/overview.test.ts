import { describe, expect, it } from 'vitest';
import {
  buildActivityWhere,
  buildDateWindow,
  buildSnapshotWhere,
  EFFECTIVE_OUTPUT_TOKENS_SQL,
  TOTAL_TOKENS_SQL,
  buildWhere,
  handleOverview,
  mergeProviderFacetItems,
  mergeProviderTrendRows,
  parseFilters,
} from './overview.js';
import { MAX_DASHBOARD_QUERY_BYTES, sqlUtf8Bytes } from '../utils/sql.js';
import type { Env } from '../types.js';

describe('provider canonical aggregation', () => {
  it('merges OpenAI aliases into one provider facet', () => {
    expect(mergeProviderFacetItems([
      { value: 'openai', label: 'openai', estimatedCostUsd: 10, eventCount: 1 },
      { value: 'openai-codex', label: 'openai-codex', estimatedCostUsd: 5, eventCount: 2 },
    ])).toEqual([
      { value: 'openai', label: 'openai', estimatedCostUsd: 15, eventCount: 3 },
    ]);
  });

  it('keeps unknown-cost provenance when merging providers without changing totals', () => {
    expect(mergeProviderTrendRows([
      { usage_date: '2026-08-20', provider: 'openai', model: 'gpt-5.6', estimated_cost_usd: 10, has_unknown_cost: 0 },
      { usage_date: '2026-08-20', provider: 'openai-codex', model: 'gpt-5.6-sol', estimated_cost_usd: 5, has_unknown_cost: 0 },
      { usage_date: '2026-08-20', provider: 'openai-codex', model: 'unknown', estimated_cost_usd: 0, has_unknown_cost: 1 },
      { usage_date: '2026-08-20', provider: 'opencode-go', model: 'deepseek-v4-flash', estimated_cost_usd: 2, has_unknown_cost: 0 },
    ])).toEqual([
      { usageDate: '2026-08-20', provider: 'deepseek', estimatedCostUsd: 2, hasUnknownCost: false },
      { usageDate: '2026-08-20', provider: 'openai', estimatedCostUsd: 15, hasUnknownCost: true },
    ]);
  });

  it('uses canonical provider SQL for provider filters', () => {
    const filters = parseFilters(new URL(
      'https://example.com/api/v1/public/overview?range=all&provider=openai-codex',
    ))!;
    const where = buildWhere(filters);

    expect(filters.provider).toEqual(['openai']);
    expect(where.whereClause).toContain("'openai-codex'");
    expect(where.whereClause).toContain("'deepseek'");
  });
});

describe('overview date windows', () => {
  it('builds inclusive windows that include today exactly once', () => {
    const now = new Date('2026-07-20T10:00:00.000Z');

    expect(buildDateWindow('7d', now)).toEqual({
      minDate: '2026-07-14',
      maxDate: '2026-07-20',
      days: 7,
    });
    expect(buildDateWindow('30d', now)).toEqual({
      minDate: '2026-06-21',
      maxDate: '2026-07-20',
      days: 30,
    });
    expect(buildDateWindow('180d', now)).toEqual({
      minDate: '2026-01-22',
      maxDate: '2026-07-20',
      days: 180,
    });
    expect(buildDateWindow('month', now)).toEqual({
      minDate: '2026-07-01',
      maxDate: '2026-07-20',
      days: 20,
    });
  });

  it('applies both bounds while preserving scalar facet filters', () => {
    const filters = parseFilters(new URL('https://example.com/api/v1/public/overview?range=7d&product=trae'))!;
    const where = buildWhere(filters);

    expect(where.whereClause).toContain('b.usage_date >= ?');
    expect(where.whereClause).toContain('b.usage_date <= ?');
    expect(where.whereClause).toContain('b.product IN (?, ?, ?)');
    expect(where.params).toEqual([
      expect.any(String),
      expect.any(String),
      'trae',
      'trae-cn',
      'trae-intl',
    ]);
  });

  it('checks snapshot completeness by date and device while omitting model filters', () => {
    const filters = parseFilters(new URL(
      'https://example.com/api/v1/public/overview?range=7d&deviceId=mac&model=gpt-6.1-sol',
    ))!;
    const where = buildSnapshotWhere(filters);
    expect(where.whereClause).toContain('d.usage_date >= ?');
    expect(where.whereClause).toContain('d.usage_date <= ?');
    expect(where.whereClause).toContain('d.device_id = ?');
    expect(where.whereClause).not.toContain('model');
    expect(where.params).toEqual([expect.any(String), expect.any(String), 'mac']);
  });

  it('parses repeated and comma-separated facets as multi-select values', () => {
    const filters = parseFilters(new URL(
      'https://example.com/api/v1/public/overview?range=30d&product=codex&product=claude-code&model=gpt-5,claude-opus',
    ));

    expect(filters?.product).toEqual(['codex', 'claude-code']);
    expect(filters?.model).toEqual(['gpt-5', 'claude-opus']);
  });
});

describe('activity interaction metric aggregation', () => {
  it('builds activity where clause without hardcoded product allowlist', () => {
    const filters = parseFilters(new URL(
      'https://example.com/api/v1/public/overview?range=all&product=pi',
    ))!;
    const where = buildActivityWhere(filters);

    expect(filters.product).toEqual(['pi']);
    expect(where.whereClause).toContain('a.product = ?');
    expect(where.params).toEqual(['pi']);
    // 不得包含限定 codex/claude-code 的硬编码过滤
    expect(where.whereClause).not.toContain('codex');
    expect(where.whereClause).not.toContain('claude-code');
  });

  it('keeps codex and claude-code activity filters working unchanged', () => {
    const filters = parseFilters(new URL(
      'https://example.com/api/v1/public/overview?range=all&product=codex&product=claude-code',
    ))!;
    const where = buildActivityWhere(filters);

    expect(where.whereClause).toContain('a.product IN (?, ?)');
    expect(where.params).toEqual(['codex', 'claude-code']);
  });

  it('applies provider filters through canonical provider SQL for activity', () => {
    const filters = parseFilters(new URL(
      'https://example.com/api/v1/public/overview?range=all&provider=openai-codex',
    ))!;
    const where = buildActivityWhere(filters);

    expect(filters.provider).toEqual(['openai']);
    expect(where.whereClause).toContain('openai-codex');
  });
});

describe('overview response contract', () => {
  it('subtracts only legacy Codex reasoning overlap from public output and total tokens', () => {
    expect(EFFECTIVE_OUTPUT_TOKENS_SQL).toContain("b.product = 'codex'");
    expect(EFFECTIVE_OUTPUT_TOKENS_SQL).toContain('COALESCE(b.output_tokens_includes_reasoning, 1)');
    expect(TOTAL_TOKENS_SQL).toContain('MAX(COALESCE(b.output_tokens, 0) - COALESCE(b.reasoning_output_tokens, 0), 0)');
    expect(TOTAL_TOKENS_SQL).toContain('COALESCE(b.reasoning_output_tokens, 0)');
  });

  it('returns every dashboard section while keeping generated SQL bounded', async () => {
    const queries: string[] = [];
    const DB = {
      prepare(sql: string) {
        queries.push(sql);
        return {
          bind() {
            return {
              first: async <T>() => null as T | null,
              all: async <T>() => ({ results: [] as T[] }),
            };
          },
        };
      },
    };
    const response = await handleOverview(
      new URL('https://example.com/api/v1/public/overview?range=30d'),
      {
        DB,
        PUBLIC_PROJECT_VISIBILITY: 'plain',
      } as unknown as Env,
    );
    const body = await response.json() as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(Object.keys(body)).toEqual(expect.arrayContaining([
      'totalDays',
      'activeDays',
      'totalEvents',
      'totalSessions',
      'costBearingEvents',
      'totalCostUsd',
      'costCoverage',
      'averageDailyCostUsd',
      'dailyTrend',
      'providerDailyTrend',
      'tokenComposition',
      'modelCostShare',
      'channelCostShare',
      'sankey',
      'heatmap',
      'interactionMetrics',
      'comparison',
      'filters',
    ]));
    const filters = body.filters as { options: Record<string, unknown> };
    expect(Object.keys(filters.options)).toEqual(expect.arrayContaining([
      'devices',
      'providers',
      'products',
      'channels',
      'models',
      'projects',
    ]));
    expect(queries.every((sql) => sqlUtf8Bytes(sql) < MAX_DASHBOARD_QUERY_BYTES)).toBe(true);
    expect(queries.some((sql) => sql.includes('snapshot_complete'))).toBe(true);
    expect(queries.find((sql) => sql.includes('AS has_unknown_cost'))).toContain(
      "MAX(CASE WHEN b.cost_status != 'unavailable' AND b.cost_source != 'legacy_unknown' THEN 0 ELSE 1 END)",
    );
    expect(body.costCoverage).toMatchObject({
      totalTokens: 0,
      coveragePercent: 100,
      snapshotDays: 0,
      completeSnapshotDays: 0,
      unverifiedSnapshotDays: 0,
      snapshotCompletenessPercent: 100,
      unpricedModels: [],
    });
  });
});

describe('receipt date selection', () => {
  it('validates exact calendar dates and keeps every selected dimension in the same query', () => {
    const url = new URL('https://example.org/?range=custom&startDate=2024-02-29&endDate=2024-03-01&deviceId=a,b&product=codex,pi&model=m1,m2&project=p1,p2');
    const filters = parseFilters(url)!;
    expect(filters.rangeDays).toBe(2);
    expect(buildWhere(filters).params).toEqual(['2024-02-29', '2024-03-01', 'a', 'b', 'codex', 'pi', 'm1', 'm2', 'p1', 'p2']);
    for (const invalid of ['2024-02-30', '2024-03-02', '', '2024-2-1']) {
      url.searchParams.set('startDate', invalid);
      expect(parseFilters(url)).toBeNull();
    }
  });
});

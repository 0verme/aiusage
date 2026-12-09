import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { handleOverview } from './overview.js';
import type { OverviewResponse } from '@aiusage/shared';
import type { Env } from '../types.js';

it('reconciles a filtered receipt against SQLite and picks up a late device on the next request', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const migrations = new URL('../../migrations/', import.meta.url);
    for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
      db.exec(readFileSync(new URL(name, migrations), 'utf8'));
    }
    const env = {
      PUBLIC_PROJECT_VISIBILITY: 'plain',
      DB: { prepare(sql: string) {
        const statement = db.prepare(sql);
        return { bind(...args: (string | number)[]) {
          return { first: async () => statement.get(...args) ?? null, all: async () => ({ results: statement.all(...args) }) };
        } };
      } },
    } as unknown as Env;
    async function query(params: string) {
      const response = await handleOverview(new URL('https://example.org/?' + params), env);
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      return await response.json() as OverviewResponse;
    }
    const scope = 'deviceId=a,b&product=codex,pi&project=p,q&model=deepseek-v4-flash,gpt-5';
    const custom = 'range=custom&startDate=2026-01-01&endDate=2026-01-01&' + scope;
    const insert = db.prepare(`INSERT INTO daily_usage_breakdown
      (device_id, usage_date, provider, product, model, project, project_display, input_tokens,
      cached_input_tokens, output_tokens, reasoning_output_tokens, estimated_cost_usd, cost_source, cost_status, created_at, updated_at)
      VALUES (?, '2026-01-01', 'openai', ?, ?, 'p', 'p', 4, 8, 6, 2, ?, ?, ?, '2026-01-02', '2026-01-02')`);
    for (const id of ['a', 'b']) {
      db.prepare("INSERT INTO devices (device_id,timezone,first_seen_at,last_seen_at) VALUES (?, 'UTC','2026-01-01','2026-01-01')").run(id);
      db.prepare("INSERT INTO daily_usage (device_id,usage_date,created_at,updated_at) VALUES (?,'2026-01-01','2026-01-02','2026-01-02')").run(id);
    }
    expect((await query(custom)).activeDays).toBe(0);
    expect((await query(custom)).costCoverage?.snapshotDays).toBe(2);
    expect((await query(custom.replaceAll('2026-01-01', '2026-01-03'))).costCoverage?.snapshotDays).toBe(0);
    insert.run('a', 'codex', 'deepseek-v4-flash', 1.5678, 'catalog_estimate', 'estimated');
    insert.run('a', 'pi', 'gpt-5', 0, 'unavailable', 'unavailable');
    insert.run('a', 'pi', 'excluded-model', 90, 'provider_actual', 'exact');
    const first = await query(custom);
    expect(first.activeDevices).toBe(1);
    expect(first.tokenComposition[0].totalTokens).toBe(38);
    expect(first.providerDailyTrend).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'openai', estimatedCostUsd: 0, hasUnknownCost: true }),
      expect.objectContaining({ provider: 'deepseek', estimatedCostUsd: 1.5678, hasUnknownCost: false }),
    ]));
    insert.run('b', 'pi', 'DeepSeek-V4-Flash-0731', 2, 'legacy_unknown', 'exact');
    const late = await query('range=latest&' + scope);
    expect(late.filters.selection.startDate).toBe('2026-01-01');
    expect(late.activeDevices).toBe(2);
    expect(late.modelCostShare).toHaveLength(2);
    expect(late.modelCostShare.reduce((sum, item) => sum + item.totalTokens, 0)).toBe(58);
    expect(late.modelCostShare.find(item => item.value === 'deepseek-v4-flash')?.pricing)
      .toEqual({ knownUsd: 1.5678, unverifiedUsd: 2, pricedRows: 1, totalRows: 2 });
    expect(late.totalCostUsd).toBe(3.5678);
    expect(late.providerDailyTrend).toContainEqual({
      usageDate: '2026-01-01', provider: 'deepseek', estimatedCostUsd: 3.5678, hasUnknownCost: true,
    });
    expect(late.costCoverage).toMatchObject({ coveredTokens: 18, unpricedTokens: 20, legacyUnknownTokens: 20 });
    expect((await query(custom)).modelCostShare).toEqual(late.modelCostShare);
  } finally { db.close(); }
});

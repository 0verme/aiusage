import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as zlib from 'node:zlib';
import { PRICING_VERSION } from '@aiusage/shared';
import { scanCodex, scanCodexDates } from '../codex.js';
import { calculateBreakdownCost } from '../../report.js';

// Helper to write a JSONL session file
async function writeSession(dir: string, filename: string, lines: object[]): Promise<void> {
  await mkdir(dir, { recursive: true });
  const content = lines.map((l) => JSON.stringify(l)).join('\n');
  await writeFile(join(dir, filename), content);
}

async function writeZstdSession(dir: string, filename: string, lines: object[]): Promise<void> {
  await mkdir(dir, { recursive: true });
  const content = lines.map((line) => JSON.stringify(line)).join('\n');
  await writeFile(join(dir, filename), zlib.zstdCompressSync(Buffer.from(content)));
}

function tokenCountEvent(
  timestamp: string,
  last: { input: number; cached: number; cacheWrite?: number; output: number; reasoning?: number },
  total: { input: number; cached: number; cacheWrite?: number; output: number; reasoning?: number },
  model = 'gpt-5-codex',
  cwd = '/Users/test/project',
  serviceTier?: string,
): object[] {
  // turn_context sets model/project
  const ctx = {
    type: 'turn_context',
    timestamp,
    payload: { model, cwd },
  };
  const ev = {
    type: 'event_msg',
    timestamp,
    payload: {
      type: 'token_count',
      ...(serviceTier ? { service_tier: serviceTier } : {}),
      info: {
        last_token_usage: {
          input_tokens: last.input,
          cached_input_tokens: last.cached,
          cache_write_input_tokens: last.cacheWrite ?? 0,
          output_tokens: last.output,
          reasoning_output_tokens: last.reasoning ?? 0,
        },
        total_token_usage: {
          input_tokens: total.input,
          cached_input_tokens: total.cached,
          cache_write_input_tokens: total.cacheWrite ?? 0,
          output_tokens: total.output,
          reasoning_output_tokens: total.reasoning ?? 0,
        },
      },
    },
  };
  return [ctx, ev];
}

let tmpDir: string;

beforeEach(async () => {
  tmpDir = join(tmpdir(), `aiusage-test-${Date.now()}`);
  await mkdir(join(tmpDir, 'sessions'), { recursive: true });
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

// ─── Fix 1: cached input is included in input_tokens — should NOT double-count ───

describe('Fix 1: non-cached input cost formula', () => {
  it('stores inputTokens as (input - cached) to avoid double-counting', async () => {
    // Codex JSONL: input_tokens INCLUDES cached_input_tokens
    // last_token_usage: input=10000, cached=8000 → non-cached = 2000
    const day = '2025-10-16';
    const sessionDir = join(tmpDir, 'sessions', '2025', '10', '16');
    const events = tokenCountEvent(
      `${day}T10:00:00.000Z`,
      { input: 10000, cached: 8000, output: 500 },
      { input: 10000, cached: 8000, output: 500 },
    );
    await writeSession(sessionDir, 'rollout-test.jsonl', events);

    const results = await scanCodex(day, tmpDir);
    expect(results).toHaveLength(1);
    const r = results[0];
    // inputTokens should be non-cached portion only: 10000 - 8000 = 2000
    expect(r.inputTokens).toBe(2000);
    expect(r.cachedInputTokens).toBe(8000);
    expect(r.outputTokens).toBe(500);
  });

  it('handles fully cached input (input === cached) without going negative', async () => {
    const day = '2025-10-16';
    const sessionDir = join(tmpDir, 'sessions', '2025', '10', '16');
    const events = tokenCountEvent(
      `${day}T10:00:00.000Z`,
      { input: 5000, cached: 5000, output: 200 },
      { input: 5000, cached: 5000, output: 200 },
    );
    await writeSession(sessionDir, 'rollout-test.jsonl', events);

    const results = await scanCodex(day, tmpDir);
    expect(results[0].inputTokens).toBe(0); // 5000 - 5000, no negative
    expect(results[0].cachedInputTokens).toBe(5000);
  });

  it('carves cache writes out of uncached input and prices them separately', async () => {
    const day = '2026-09-21';
    const sessionDir = join(tmpDir, 'sessions', '2026', '09', '21');
    const events = tokenCountEvent(
      `${day}T10:00:00.000Z`,
      { input: 100_000, cached: 60_000, cacheWrite: 30_000, output: 10_000 },
      { input: 100_000, cached: 60_000, cacheWrite: 30_000, output: 10_000 },
      'gpt-6-astra',
    );
    await writeSession(sessionDir, 'rollout-test.jsonl', events);

    const results = await scanCodex(day, tmpDir);
    expect(results[0].inputTokens).toBe(10_000);
    expect(results[0].cachedInputTokens).toBe(60_000);
    expect(results[0].cacheWriteTokens).toBe(30_000);
    expect(results[0].outputTokens).toBe(10_000);
    // 三类 input 不重复：0.01M*$10 + 0.06M*$1 + 0.03M*$12.5 + 0.01M*$50 = $1.035
    expect(results[0].costUSD).toBeCloseTo(1.035, 4);
    expect(results[0].pricingVersion).toBe(PRICING_VERSION);
  });

  it('never lets cache writes push uncached input negative', async () => {
    const day = '2026-09-21';
    const sessionDir = join(tmpDir, 'sessions', '2026', '09', '21');
    const events = tokenCountEvent(
      `${day}T10:00:00.000Z`,
      { input: 100, cached: 80, cacheWrite: 50, output: 5 },
      { input: 100, cached: 80, cacheWrite: 50, output: 5 },
      'gpt-6-astra',
    );
    await writeSession(sessionDir, 'rollout-test.jsonl', events);

    const results = await scanCodex(day, tmpDir);
    // cache write 被 clamp 到 input - cached 的剩余量
    expect(results[0].inputTokens).toBe(0);
    expect(results[0].cachedInputTokens).toBe(80);
    expect(results[0].cacheWriteTokens).toBe(20);
  });

  it('keeps cache write in the incremental delta when totals are emitted without last usage', async () => {
    const day = '2026-09-21';
    const sessionDir = join(tmpDir, 'sessions', '2026', '09', '21');
    const ctx = { type: 'turn_context', timestamp: `${day}T10:00:00.000Z`, payload: { model: 'gpt-6-astra', cwd: '/p' } };
    const totalsOnly = (ts: string, input: number, cached: number, cacheWrite: number, output: number) => ({
      type: 'event_msg',
      timestamp: ts,
      payload: { type: 'token_count', info: { total_token_usage: {
        input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: cacheWrite, output_tokens: output,
      } } },
    });
    await writeSession(sessionDir, 'rollout-test.jsonl', [
      ctx,
      totalsOnly(`${day}T10:00:01.000Z`, 100_000, 60_000, 30_000, 10_000),
      totalsOnly(`${day}T10:05:01.000Z`, 200_000, 120_000, 60_000, 20_000),
    ]);

    const results = await scanCodex(day, tmpDir);
    expect(results[0].eventCount).toBe(2);
    expect(results[0].inputTokens).toBe(20_000);
    expect(results[0].cachedInputTokens).toBe(120_000);
    expect(results[0].cacheWriteTokens).toBe(60_000);
    expect(results[0].outputTokens).toBe(20_000);
    // 两次相同增量的短请求，各 $1.035
    expect(results[0].costUSD).toBeCloseTo(2.07, 4);
  });

  it('accumulates multiple turns with correct non-cached split', async () => {
    const day = '2025-10-16';
    const sessionDir = join(tmpDir, 'sessions', '2025', '10', '16');
    // Turn 1: input=3000, cached=2000 → non-cached=1000
    // Turn 2: input=4000, cached=3000 → non-cached=1000
    const lines = [
      ...tokenCountEvent(
        `${day}T10:00:00.000Z`,
        { input: 3000, cached: 2000, output: 100 },
        { input: 3000, cached: 2000, output: 100 },
      ),
      ...tokenCountEvent(
        `${day}T10:05:00.000Z`,
        { input: 4000, cached: 3000, output: 150 },
        { input: 7000, cached: 5000, output: 250 },
      ),
    ];
    await writeSession(sessionDir, 'rollout-test.jsonl', lines);

    const results = await scanCodex(day, tmpDir);
    expect(results[0].inputTokens).toBe(2000);     // (3000-2000) + (4000-3000)
    expect(results[0].cachedInputTokens).toBe(5000); // 2000 + 3000
    expect(results[0].outputTokens).toBe(250);
  });
});

describe('Codex service tier', () => {
  it('does not infer a historical fast tier from current config.toml', async () => {
    const day = '2026-09-21';
    await writeFile(join(tmpDir, 'config.toml'), 'service_tier = "fast"\n');
    const sessionDir = join(tmpDir, 'sessions', '2026', '09', '21');
    const events = tokenCountEvent(
      `${day}T10:00:00.000Z`,
      { input: 10_000, cached: 8_000, output: 500 },
      { input: 10_000, cached: 8_000, output: 500 },
      'gpt-6-astra',
    );
    await writeSession(sessionDir, 'rollout-test.jsonl', events);

    const results = await scanCodex(day, tmpDir);
    expect(results[0].model).toBe('gpt-6-astra');
    expect(results[0].costEvidence).toBe('assumed_standard');
    expect(results[0].costUSD).toBeCloseTo(0.053, 4);
  });

  it('does not infer a historical priority tier from current config.toml', async () => {
    const day = '2026-09-21';
    await writeFile(join(tmpDir, 'config.toml'), 'service_tier = "priority"\n');
    const sessionDir = join(tmpDir, 'sessions', '2026', '09', '21');
    const events = tokenCountEvent(
      `${day}T10:00:00.000Z`,
      { input: 10_000, cached: 8_000, output: 500 },
      { input: 10_000, cached: 8_000, output: 500 },
      'gpt-6-astra',
    );
    await writeSession(sessionDir, 'rollout-test.jsonl', events);

    const results = await scanCodex(day, tmpDir);
    expect(results[0].model).toBe('gpt-6-astra');
    expect(results[0].costEvidence).toBe('assumed_standard');
    expect(results[0].costUSD).toBeCloseTo(0.053, 4);
  });

  it('does not infer GPT-5.5 priority from current config.toml', async () => {
    const day = '2026-06-22';
    await writeFile(join(tmpDir, 'config.toml'), 'service_tier = "priority"\n');
    const sessionDir = join(tmpDir, 'sessions', '2026', '06', '22');
    const events = tokenCountEvent(
      `${day}T10:00:00.000Z`,
      { input: 10000, cached: 8000, output: 500 },
      { input: 10000, cached: 8000, output: 500 },
      'gpt-5.5',
    );
    await writeSession(sessionDir, 'rollout-test.jsonl', events);

    const results = await scanCodex(day, tmpDir);
    expect(results).toHaveLength(1);
    expect(results[0].model).toBe('gpt-5.5');
  });

  it('does not add service tier suffix to unsupported Codex models', async () => {
    const day = '2026-06-22';
    await writeFile(join(tmpDir, 'config.toml'), 'service_tier = "priority"\n');
    const sessionDir = join(tmpDir, 'sessions', '2026', '06', '22');
    const events = tokenCountEvent(
      `${day}T10:00:00.000Z`,
      { input: 10000, cached: 8000, output: 500 },
      { input: 10000, cached: 8000, output: 500 },
      'codex-auto-review',
    );
    await writeSession(sessionDir, 'rollout-test.jsonl', events);

    const results = await scanCodex(day, tmpDir);
    expect(results).toHaveLength(1);
    expect(results[0].model).toBe('codex-auto-review');
  });

  it('does not infer GPT-5.6 Terra priority from current config.toml', async () => {
    const day = '2026-07-10';
    await writeFile(join(tmpDir, 'config.toml'), 'service_tier = "priority"\n');
    const sessionDir = join(tmpDir, 'sessions', '2026', '07', '10');
    const events = tokenCountEvent(
      `${day}T10:00:00.000Z`,
      { input: 10000, cached: 0, output: 500 },
      { input: 10000, cached: 0, output: 500 },
      'gpt-5.6-terra',
    );
    await writeSession(sessionDir, 'rollout-test.jsonl', events);

    const results = await scanCodex(day, tmpDir);
    expect(results[0].model).toBe('gpt-5.6-terra');
  });

  it('uses request-level fast evidence and prices it at 2x', async () => {
    const day = '2026-09-21';
    const sessionDir = join(tmpDir, 'sessions', '2026', '09', '21');
    await writeSession(sessionDir, 'rollout-test.jsonl', tokenCountEvent(
      `${day}T10:00:00.000Z`,
      { input: 10_000, cached: 8_000, output: 500 },
      { input: 10_000, cached: 8_000, output: 500 },
      'gpt-6-astra', '/p', 'fast',
    ));
    const results = await scanCodex(day, tmpDir);
    expect(results[0].model).toBe('gpt-6-astra-fast');
    expect(results[0].costEvidence).toBe('per_request');
    expect(results[0].costUSD).toBeCloseTo(0.106, 4);
  });
});

describe('Codex reasoning output is a disjoint token bucket', () => {
  it('splits source output and counts/bills reasoning only once', async () => {
    const day = '2026-10-05';
    const sessionDir = join(tmpDir, 'sessions', '2026', '10', '05');
    await writeSession(sessionDir, 'rollout-reasoning.jsonl', tokenCountEvent(
      `${day}T12:00:00.000Z`,
      { input: 100_000, cached: 0, output: 100_000, reasoning: 30_000 },
      { input: 100_000, cached: 0, output: 100_000, reasoning: 30_000 },
      'gpt-6.1-sol',
    ));
    const [row] = await scanCodex(day, tmpDir);
    expect(row).toMatchObject({ outputTokens: 70_000, sourceOutputTokens: 100_000, reasoningOutputTokens: 30_000, outputTokensIncludesReasoning: false, costGranularity: 'per_request' });
    expect(row.inputTokens + row.cachedInputTokens + row.cacheWriteTokens + row.outputTokens + row.reasoningOutputTokens).toBe(200_000);
    expect(row.costUSD).toBeCloseTo(1.2, 4);
  });
});

describe('Codex per-event costUSD (long-context tiers)', () => {
  it('accumulates exact costUSD for short GPT-5.6-terra requests', async () => {
    const day = '2026-07-10';
    const sessionDir = join(tmpDir, 'sessions', '2026', '07', '10');
    // two short events: 10k input each, 1k output each
    const e1 = tokenCountEvent(
      `${day}T10:00:00.000Z`,
      { input: 10_000, cached: 0, output: 1_000 },
      { input: 10_000, cached: 0, output: 1_000 },
      'gpt-5.6-terra',
    );
    const e2 = tokenCountEvent(
      `${day}T10:01:00.000Z`,
      { input: 10_000, cached: 0, output: 1_000 },
      { input: 20_000, cached: 0, output: 2_000 },
      'gpt-5.6-terra',
    );
    await writeSession(sessionDir, 'rollout-test.jsonl', [...e1, ...e2]);

    const results = await scanCodex(day, tmpDir);
    expect(results).toHaveLength(1);
    expect(results[0].eventCount).toBe(2);
    expect(results[0].costUSD).toBeGreaterThan(0);
    expect(results[0].pricingVersion).toBeTruthy();
    // each event: 10k * $2/M + 1k * $12/M = 0.02 + 0.012 = 0.032 → total 0.064
    expect(results[0].costUSD).toBeCloseTo(0.064, 4);
  });

  it('prices short and long context requests separately before aggregation', async () => {
    const day = '2026-07-10';
    const sessionDir = join(tmpDir, 'sessions', '2026', '07', '10');
    const short = tokenCountEvent(`${day}T10:00:00.000Z`,
      { input: 10_000, cached: 0, output: 1_000 },
      { input: 10_000, cached: 0, output: 1_000 }, 'gpt-6.1-terra');
    const long = tokenCountEvent(`${day}T10:01:00.000Z`,
      { input: 300_000, cached: 0, output: 1_000 },
      { input: 310_000, cached: 0, output: 2_000 }, 'gpt-6.1-terra');
    await writeSession(sessionDir, 'rollout-mixed-context.jsonl', [...short, ...long]);
    const [row] = await scanCodex(day, tmpDir);
    expect(row.eventCount).toBe(2);
    // Short $0.015; long $0.6075 at the published 272K+ tier.
    expect(row.costUSD).toBeCloseTo(0.6225, 4);
  });
});

// ─── Fix 2: deduplicate events with identical total_token_usage ───

describe('Fix 2: deduplication of duplicate events', () => {
  it('skips exact duplicate events (same total_token_usage emitted twice)', async () => {
    const day = '2025-10-16';
    const sessionDir = join(tmpDir, 'sessions', '2025', '10', '16');
    // Codex CLI emits each token_count event 2× with identical data
    const singleEvent = {
      type: 'event_msg',
      timestamp: `${day}T10:00:00.000Z`,
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 3000, cached_input_tokens: 2000, output_tokens: 100 },
          total_token_usage: { input_tokens: 3000, cached_input_tokens: 2000, output_tokens: 100 },
        },
      },
    };
    await writeSession(sessionDir, 'rollout-test.jsonl', [
      { type: 'turn_context', timestamp: `${day}T10:00:00.000Z`, payload: { model: 'gpt-5-codex', cwd: '/p' } },
      singleEvent,
      singleEvent, // exact duplicate
    ]);

    const results = await scanCodex(day, tmpDir);
    expect(results).toHaveLength(1);
    // Should count as 1 event, not 2
    expect(results[0].eventCount).toBe(1);
    expect(results[0].inputTokens).toBe(1000); // 3000-2000
    expect(results[0].cachedInputTokens).toBe(2000);
  });

  it('correctly counts 2 distinct turns even when totals are close', async () => {
    const day = '2025-10-16';
    const sessionDir = join(tmpDir, 'sessions', '2025', '10', '16');
    const lines = [
      { type: 'turn_context', timestamp: `${day}T10:00:00.000Z`, payload: { model: 'gpt-5-codex', cwd: '/p' } },
      // Turn 1 (emitted twice — only count once)
      {
        type: 'event_msg',
        timestamp: `${day}T10:00:01.000Z`,
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 3000, cached_input_tokens: 2000, output_tokens: 100 },
            total_token_usage: { input_tokens: 3000, cached_input_tokens: 2000, output_tokens: 100 },
          },
        },
      },
      {
        type: 'event_msg',
        timestamp: `${day}T10:00:01.400Z`, // 0.4s later, identical
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 3000, cached_input_tokens: 2000, output_tokens: 100 },
            total_token_usage: { input_tokens: 3000, cached_input_tokens: 2000, output_tokens: 100 },
          },
        },
      },
      // Turn 2 (new total)
      {
        type: 'event_msg',
        timestamp: `${day}T10:05:00.000Z`,
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 4000, cached_input_tokens: 3000, output_tokens: 150 },
            total_token_usage: { input_tokens: 7000, cached_input_tokens: 5000, output_tokens: 250 },
          },
        },
      },
      {
        type: 'event_msg',
        timestamp: `${day}T10:05:00.400Z`, // duplicate of turn 2
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 4000, cached_input_tokens: 3000, output_tokens: 150 },
            total_token_usage: { input_tokens: 7000, cached_input_tokens: 5000, output_tokens: 250 },
          },
        },
      },
    ];
    await writeSession(sessionDir, 'rollout-test.jsonl', lines);

    const results = await scanCodex(day, tmpDir);
    expect(results[0].eventCount).toBe(2); // 2 unique turns
    expect(results[0].inputTokens).toBe(2000);     // (3000-2000) + (4000-3000)
    expect(results[0].cachedInputTokens).toBe(5000); // 2000 + 3000
    expect(results[0].outputTokens).toBe(250);       // 100 + 150
  });

  it('does not drop real turns across sessions that each start with a zero total', async () => {
    const day = '2025-10-16';
    const dir = join(tmpDir, 'sessions', '2025', '10', '16');
    // 两个独立会话，开头都带一个全零 total（会话开头噪声）。
    // 旧逻辑下第二个会话的全零会命中第一个的签名而被丢弃，进而连累后续 delta 计算；
    // 修复后全零不参与去重，两个会话的真实 turn 都应保留。
    const zeroEvent = (ts: string) => ({
      type: 'event_msg',
      timestamp: ts,
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 },
          total_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 },
        },
      },
    });
    const realEvent = (ts: string, out: number) => ({
      type: 'event_msg',
      timestamp: ts,
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: out },
          total_token_usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: out },
        },
      },
    });
    const ctx = { type: 'turn_context', payload: { model: 'gpt-5-codex', cwd: '/p' } };
    await writeSession(dir, 'session-a.jsonl', [
      { ...ctx, timestamp: `${day}T10:00:00.000Z` },
      zeroEvent(`${day}T10:00:00.500Z`),
      realEvent(`${day}T10:00:05.000Z`, 80),
    ]);
    await writeSession(dir, 'session-b.jsonl', [
      { ...ctx, timestamp: `${day}T11:00:00.000Z` },
      zeroEvent(`${day}T11:00:00.500Z`),
      realEvent(`${day}T11:00:05.000Z`, 120),
    ]);

    const results = await scanCodex(day, tmpDir);
    expect(results[0].eventCount).toBe(2); // 两个会话各 1 笔真实 turn，全零不计
    expect(results[0].outputTokens).toBe(200); // 80 + 120
  });

  it('不会因两个独立 session 的累计 token 完全相同而误杀其中一个', async () => {
    const day = '2025-10-16';
    const dir = join(tmpDir, 'sessions', '2025', '10', '16');
    for (const id of ['session-a', 'session-b']) {
      await writeSession(dir, `${id}.jsonl`, [
        { type: 'session_meta', payload: { id, cwd: '/same-project' } },
        { type: 'turn_context', payload: { model: 'gpt-5-codex', cwd: '/same-project' } },
        {
          type: 'event_msg', timestamp: `${day}T10:00:00.000Z`,
          payload: { type: 'token_count', info: {
            total_token_usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10 },
            last_token_usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10 },
          } },
        },
      ]);
    }

    const results = await scanCodex(day, tmpDir);
    expect(results[0]).toEqual(expect.objectContaining({
      eventCount: 2, inputTokens: 100, cachedInputTokens: 100, outputTokens: 20,
    }));
  });

  it('同一 session 在活动目录和归档目录各一份时仍只统计一次', async () => {
    const day = '2025-10-16';
    const lines = [
      { type: 'session_meta', payload: { id: 'same-session', cwd: '/same-project' } },
      { type: 'turn_context', payload: { model: 'gpt-5-codex', cwd: '/same-project' } },
      {
        type: 'event_msg', timestamp: `${day}T10:00:00.000Z`,
        payload: { type: 'token_count', info: {
          total_token_usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10 },
          last_token_usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10 },
        } },
      },
    ];
    await writeSession(join(tmpDir, 'sessions', '2025', '10', '16'), 'active.jsonl', lines);
    const archivedLines = lines.map((line) => JSON.parse(
      JSON.stringify(line).replaceAll('/same-project', '/stale-archived-project'),
    ));
    await writeSession(join(tmpDir, 'archived_sessions', 'nested'), 'archived.jsonl', archivedLines);

    const results = await scanCodex(day, tmpDir);
    expect(results[0]).toEqual(expect.objectContaining({
      project: '/same-project', eventCount: 1, outputTokens: 10,
    }));
  });

  it('session_meta 的初始 workspace 优先于后续 turn_context cwd', async () => {
    const day = '2025-10-16';
    await writeSession(join(tmpDir, 'sessions', '2025', '10', '16'), 'workspace.jsonl', [
      { type: 'session_meta', payload: { id: 'workspace-session', cwd: '/origin-project' } },
      { type: 'turn_context', payload: { model: 'gpt-5-codex', cwd: '/later-cwd' } },
      {
        type: 'event_msg', timestamp: `${day}T10:00:00.000Z`,
        payload: { type: 'token_count', info: {
          total_token_usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10 },
          last_token_usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10 },
        } },
      },
    ]);

    const results = await scanCodex(day, tmpDir);
    expect(results[0]).toEqual(expect.objectContaining({ project: '/origin-project' }));
  });

  it('子会话跳过复制的父历史，只统计超过继承基线的自身 turn', async () => {
    const day = '2025-10-16';
    const dir = join(tmpDir, 'sessions', '2025', '10', '16');
    const parentId = '019e5b00-0000-7000-8000-000000000001';
    const childId = '019e5c03-0000-7000-8000-000000000001';
    await writeSession(dir, 'child.jsonl', [
      {
        type: 'session_meta',
        payload: {
          id: childId,
          forked_from_id: parentId,
          source: { subagent: { thread_spawn: { parent_thread_id: parentId } } },
          cwd: '/child-project',
        },
      },
      { type: 'session_meta', payload: { id: parentId, cwd: '/parent-project' } },
      { type: 'turn_context', payload: { turn_id: parentId, model: 'gpt-5-codex', cwd: '/parent-project' } },
      {
        type: 'event_msg', timestamp: `${day}T10:00:00.000Z`,
        payload: { type: 'token_count', info: {
          total_token_usage: { input_tokens: 300, cached_input_tokens: 200, output_tokens: 30, total_tokens: 330 },
          last_token_usage: { input_tokens: 300, cached_input_tokens: 200, output_tokens: 30, total_tokens: 330 },
        } },
      },
      {
        type: 'event_msg', timestamp: `${day}T10:00:00.500Z`,
        payload: { type: 'task_started', turn_id: childId },
      },
      { type: 'turn_context', payload: { turn_id: childId, model: 'gpt-5-codex' } },
      {
        type: 'event_msg', timestamp: `${day}T10:00:01.000Z`,
        payload: { type: 'token_count', info: {
          total_token_usage: { input_tokens: 300, cached_input_tokens: 200, output_tokens: 30, total_tokens: 330 },
          last_token_usage: { input_tokens: 250, cached_input_tokens: 180, output_tokens: 25, total_tokens: 275 },
        } },
      },
      {
        type: 'event_msg', timestamp: `${day}T10:00:02.000Z`,
        payload: { type: 'token_count', info: {
          total_token_usage: { input_tokens: 320, cached_input_tokens: 210, output_tokens: 32, total_tokens: 352 },
          last_token_usage: { input_tokens: 20, cached_input_tokens: 10, output_tokens: 2, total_tokens: 22 },
        } },
      },
    ]);

    const results = await scanCodex(day, tmpDir);
    expect(results).toEqual([
      expect.objectContaining({
        project: '/child-project', eventCount: 1, inputTokens: 10,
        cachedInputTokens: 10, outputTokens: 2,
      }),
    ]);
  });
});

// ─── Fix 3: fallback to delta when last_token_usage is absent ───

describe('Fix 3: delta fallback when last_token_usage is missing', () => {
  it('computes delta from total_token_usage when last_token_usage is absent', async () => {
    const day = '2025-10-16';
    const sessionDir = join(tmpDir, 'sessions', '2025', '10', '16');
    // Event 1: total=5000 input, no last_token_usage → delta = 5000-0 = 5000
    // Event 2: total=8000 input, no last_token_usage → delta = 8000-5000 = 3000
    const lines = [
      { type: 'turn_context', timestamp: `${day}T10:00:00.000Z`, payload: { model: 'gpt-5-codex', cwd: '/p' } },
      {
        type: 'event_msg',
        timestamp: `${day}T10:00:01.000Z`,
        payload: {
          type: 'token_count',
          info: {
            // no last_token_usage
            total_token_usage: { input_tokens: 5000, cached_input_tokens: 4000, output_tokens: 200 },
          },
        },
      },
      {
        type: 'event_msg',
        timestamp: `${day}T10:05:00.000Z`,
        payload: {
          type: 'token_count',
          info: {
            // no last_token_usage
            total_token_usage: { input_tokens: 8000, cached_input_tokens: 6000, output_tokens: 350 },
          },
        },
      },
    ];
    await writeSession(sessionDir, 'rollout-test.jsonl', lines);

    const results = await scanCodex(day, tmpDir);
    expect(results).toHaveLength(1);
    expect(results[0].eventCount).toBe(2);
    // Delta 1: input=5000, cached=4000 → non-cached=1000
    // Delta 2: input=3000 (8000-5000), cached=2000 (6000-4000) → non-cached=1000
    expect(results[0].inputTokens).toBe(2000);       // 1000 + 1000
    expect(results[0].cachedInputTokens).toBe(6000);  // 4000 + 2000
    expect(results[0].outputTokens).toBe(350);        // 200 + 150
  });

  it('skips events missing both last_token_usage and total_token_usage', async () => {
    const day = '2025-10-16';
    const sessionDir = join(tmpDir, 'sessions', '2025', '10', '16');
    await writeSession(sessionDir, 'rollout-test.jsonl', [
      { type: 'turn_context', timestamp: `${day}T10:00:00.000Z`, payload: { model: 'gpt-5-codex', cwd: '/p' } },
      {
        type: 'event_msg',
        timestamp: `${day}T10:00:01.000Z`,
        payload: { type: 'token_count', info: {} }, // no token data at all
      },
    ]);

    const results = await scanCodex(day, tmpDir);
    expect(results).toHaveLength(0);
  });
});

// ─── Fix 4: file glob matches all .jsonl files, not just rollout-* ───

describe('Fix 4: file glob includes all .jsonl files', () => {
  it('scans session files not prefixed with "rollout-"', async () => {
    const day = '2025-10-16';
    const sessionDir = join(tmpDir, 'sessions', '2025', '10', '16');
    const events = tokenCountEvent(
      `${day}T10:00:00.000Z`,
      { input: 3000, cached: 2000, output: 100 },
      { input: 3000, cached: 2000, output: 100 },
    );
    // Use a non-rollout filename
    await writeSession(sessionDir, 'session-abc123.jsonl', events);

    const results = await scanCodex(day, tmpDir);
    expect(results).toHaveLength(1);
    expect(results[0].inputTokens).toBe(1000);
  });

  it('scans both rollout-* and other .jsonl files in same directory', async () => {
    const day = '2025-10-16';
    const sessionDir = join(tmpDir, 'sessions', '2025', '10', '16');

    const eventsA = tokenCountEvent(
      `${day}T10:00:00.000Z`,
      { input: 2000, cached: 1000, output: 50 },
      { input: 2000, cached: 1000, output: 50 },
    );
    const eventsB = tokenCountEvent(
      `${day}T11:00:00.000Z`,
      { input: 4000, cached: 3000, output: 80 },
      { input: 4000, cached: 3000, output: 80 },
    );

    await writeSession(sessionDir, 'rollout-2025-10-16T10-00-00-abc.jsonl', eventsA);
    await writeSession(sessionDir, 'session-xyz.jsonl', eventsB);

    const results = await scanCodex(day, tmpDir);
    const total = results.reduce((s, r) => ({ inputTokens: s.inputTokens + r.inputTokens, cachedInputTokens: s.cachedInputTokens + r.cachedInputTokens }), { inputTokens: 0, cachedInputTokens: 0 });
    expect(total.inputTokens).toBe(2000);       // (2000-1000) + (4000-3000)
    expect(total.cachedInputTokens).toBe(4000); // 1000 + 3000
  });
});

describe('Codex Zstandard session archives', () => {
  it.skipIf(typeof zlib.zstdCompressSync !== 'function')(
    'streams .jsonl.zst sessions and deduplicates their archived JSONL copies',
    async () => {
      const day = '2026-08-10';
      const sessionMeta = {
        type: 'session_meta',
        timestamp: `${day}T09:00:00.000Z`,
        payload: { id: 'session-zstd-fixture' },
      };
      const usage = tokenCountEvent(
        `${day}T09:01:00.000Z`,
        { input: 12_000, cached: 8_000, output: 900, reasoning: 300 },
        { input: 12_000, cached: 8_000, output: 900, reasoning: 300 },
        'gpt-6.1-sol',
      );
      const sessionDir = join(tmpDir, 'sessions', '2026', '08', '10');
      const archiveDir = join(tmpDir, 'archived_sessions');
      await writeZstdSession(sessionDir, 'rollout-zstd.jsonl.zst', [sessionMeta, ...usage]);
      await writeSession(archiveDir, 'rollout-zstd-copy.jsonl', [sessionMeta, ...usage]);

      const result = await scanCodex(day, tmpDir);

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        eventCount: 1,
        inputTokens: 4_000,
        cachedInputTokens: 8_000,
        outputTokens: 600,
        reasoningOutputTokens: 300,
      });
    },
  );

  it.skipIf(typeof zlib.zstdCompressSync !== 'function')(
    'fails the whole scan on a corrupt compressed session instead of returning a partial day',
    async () => {
      const day = '2026-08-10';
      const sessionDir = join(tmpDir, 'sessions', '2026', '08', '10');
      await mkdir(sessionDir, { recursive: true });
      await writeFile(join(sessionDir, 'broken.jsonl.zst'), Buffer.from('not-zstandard'));

      await expect(scanCodex(day, tmpDir)).rejects.toThrow();
    },
  );
});

// ─── Integration: multiple fixes together ───

describe('Integration: real-world duplicate pattern', () => {
  it('handles the 2× duplicate emission pattern from Codex CLI correctly', async () => {
    // Simulates the actual Codex CLI behavior: every turn emits 2 identical events
    const day = '2025-10-16';
    const sessionDir = join(tmpDir, 'sessions', '2025', '10', '16');

    const makeDupTurn = (ts: string, last: { input: number; cached: number; output: number }, total: typeof last) => [
      {
        type: 'event_msg', timestamp: ts,
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: last.input, cached_input_tokens: last.cached, output_tokens: last.output }, total_token_usage: { input_tokens: total.input, cached_input_tokens: total.cached, output_tokens: total.output } } },
      },
      {
        type: 'event_msg', timestamp: `${ts.slice(0, -5)}0.400Z`, // 0.4s later, identical
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: last.input, cached_input_tokens: last.cached, output_tokens: last.output }, total_token_usage: { input_tokens: total.input, cached_input_tokens: total.cached, output_tokens: total.output } } },
      },
    ];

    const lines = [
      { type: 'turn_context', timestamp: `${day}T10:00:00.000Z`, payload: { model: 'gpt-5-codex', cwd: '/proj' } },
      // Turn 1: input=3000, cached=2000 → non-cached=1000
      ...makeDupTurn(`${day}T10:00:01.000Z`, { input: 3000, cached: 2000, output: 100 }, { input: 3000, cached: 2000, output: 100 }),
      // Turn 2: input=5000, cached=4000 → non-cached=1000
      ...makeDupTurn(`${day}T10:05:01.000Z`, { input: 5000, cached: 4000, output: 200 }, { input: 8000, cached: 6000, output: 300 }),
      // Turn 3: input=4000, cached=3500 → non-cached=500
      ...makeDupTurn(`${day}T10:10:01.000Z`, { input: 4000, cached: 3500, output: 150 }, { input: 12000, cached: 9500, output: 450 }),
    ];
    await writeSession(sessionDir, 'rollout-test.jsonl', lines);

    const results = await scanCodex(day, tmpDir);
    expect(results[0].eventCount).toBe(3);    // 3 unique turns (not 6)
    expect(results[0].inputTokens).toBe(2500);       // 1000+1000+500
    expect(results[0].cachedInputTokens).toBe(9500);  // 2000+4000+3500
    expect(results[0].outputTokens).toBe(450);        // 100+200+150
  });
});

// Codex protocol.rs TokenUsageRecord / ThreadSettingsAppliedEvent; T3 uses
// Codex app-server. Internal rollups are intentionally different from each request.
const ledgerDay = '2026-12-05';
const ledgerTime = `${ledgerDay}T12:00:00Z`;
const usage = (input: number, cached: number, output: number, reasoning = 0) => ({
  input_tokens: input, cached_input_tokens: cached, output_tokens: output,
  reasoning_output_tokens: reasoning, total_tokens: input + output,
});
const ledger = (responseId: string, tokens: ReturnType<typeof usage>, timestamp = ledgerTime, extra = {}) => ({
  type: 'token_usage_record', timestamp,
  payload: {
    thread_id: 'thread', turn_id: 'turn', root_turn_id: 'turn', session_id: 'process-1', response_id: responseId,
    usage: tokens, turn_token_usage: usage(50_000, 10_000, 5_000), thread_token_usage: usage(500_000, 100_000, 50_000),
    ...extra,
  },
});
const ledgerMeta = { type: 'session_meta', payload: { id: 'thread', cwd: '/project' } };
const ledgerContext = { type: 'turn_context', payload: { turn_id: 'turn', model: 'gpt-6.2-sol' } };
const settings = (tier?: string | null) => ({
  type: 'event_msg', payload: {
    type: 'thread_settings_applied', thread_id: 'thread', thread_settings: { service_tier: tier },
  },
});
const snapshot = (total: ReturnType<typeof usage>, last?: ReturnType<typeof usage>) => ({
  type: 'event_msg', timestamp: ledgerTime, payload: {
    type: 'token_count', info: { total_token_usage: total, last_token_usage: last },
  },
});

describe('Codex 请求 ledger', () => {
  it.each(['fast', 'priority'])('GPT-6.3 Astra %s 的缓存读写和推理费用计入本地报告', async tier => {
    const day = '2026-12-12';
    const req = { ...usage(100_000, 60_000, 10_000, 2_000), cache_write_input_tokens: 30_000 };
    await writeSession(join(tmpDir, 'sessions'), 'astra.jsonl', [
      ledgerMeta, ledgerContext,
      ledger('r1', req, `${day}T12:00:00Z`, { model: 'gpt-6.3-astra', service_tier: tier }),
    ]);
    const [row] = await scanCodex(day, tmpDir);
    expect(row).toMatchObject({
      model: `gpt-6.3-astra-${tier}`, costEvidence: 'per_request', pricingVersion: PRICING_VERSION, costUSD: 1.608,
    });
    expect(calculateBreakdownCost(row, new Set(), undefined, day)).toBe(1.608);
  });

  it('保留旧事件独有用量，只计一次新旧镜像，累计 gap 只补剩余增量', async () => {
    const old = usage(1_000, 100, 10);
    const first = usage(8_000, 1_000, 100, 40);
    const prev = usage(9_000, 1_100, 110, 40);
    await writeSession(join(tmpDir, 'sessions'), 'mixed.jsonl', [
      ledgerMeta, ledgerContext, snapshot(old, old),
      ledger('r1', first), snapshot(prev, first), snapshot(prev, first),
      // Stale duplicate does not drain pending compaction/incomplete observations.
      ledger('r2', usage(2_000, 100, 60, 10)), snapshot(prev, first),
      ledger('r3', usage(3_000, 200, 90, 20)),
      // Delta also contains a legacy-only increment (500 input, 20 output).
      snapshot(usage(14_500, 1_400, 280, 70)),
      snapshot(usage(15_000, 1_400, 300, 70), usage(500, 0, 20)),
      // Ledger-only completion at EOF isn't lost.
      ledger('r4', usage(100, 0, 5, 1)),
    ]);
    const rows = await scanCodex(ledgerDay, tmpDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      eventCount: 7, inputTokens: 13_700, cachedInputTokens: 1_400,
      outputTokens: 234, reasoningOutputTokens: 71, sourceOutputTokens: 305,
      outputTokensIncludesReasoning: false, costSource: 'catalog_estimate',
    });
  });

  it('累计量已完全由新事件解释时忽略未更新的 last_token_usage', async () => {
    const first = usage(1_000, 100, 50);
    await writeSession(join(tmpDir, 'sessions'), 'spending.jsonl', [
      ledgerMeta, ledgerContext, snapshot(first, first),
      ledger('', usage(600, 200, 40)), snapshot(usage(1_600, 300, 90), first),
    ]);
    const [row] = await scanCodex(ledgerDay, tmpDir);
    expect(row).toMatchObject({ eventCount: 2, inputTokens: 1_300, cachedInputTokens: 300, sourceOutputTokens: 90 });
  });

  it.skipIf(typeof zlib.zstdCompressSync !== 'function')('在进程重试及压缩归档副本去重，不误杀相同 token 的不同响应', async () => {
    const req = usage(1_000, 100, 100, 20);
    const lines = [
      ledgerMeta, ledgerContext, ledger('r1', req), snapshot(req, req),
      ledger('r1', req, `${ledgerDay}T12:00:01Z`, { session_id: 'resumed-process' }),
      snapshot(usage(2_000, 200, 200, 40), req),
      ledger('r2', req, ledgerTime, { session_id: 'resumed-process' }),
      snapshot(usage(3_000, 300, 300, 60), req),
      ledger('copied-parent', req, ledgerTime, { thread_id: 'parent' }),
    ];
    await writeSession(join(tmpDir, 'sessions'), 'thread.jsonl', lines);
    await writeZstdSession(join(tmpDir, 'archived_sessions'), 'thread-copy.jsonl.zst', lines);
    const [row, ...rest] = await scanCodex(ledgerDay, tmpDir);
    expect(rest).toHaveLength(0);
    expect(row).toMatchObject({ eventCount: 2, inputTokens: 1_800, cachedInputTokens: 200, sourceOutputTokens: 200 });
  });

  it('按事件处理同一 turn 切档、请求字段优先、清空档位和未知档位', async () => {
    const req = usage(100_000, 0, 100_000, 40_000);
    await writeSession(join(tmpDir, 'sessions'), 'tiers.jsonl', [
      ledgerMeta, settings('ultrafast'), ledgerContext,
      ledger('u1', req, ledgerTime, { model: 'gpt-6.2-sol-20261205' }),
      ledger('u2', req, ledgerTime, { service_tier: 'fast' }),
      settings('standard'), ledger('s1', req),
      settings('experimental'), ledger('unknown', req),
      settings(), ledger('cleared', req),
      ledger('unsupported-sku', req, ledgerTime, { service_tier: 'priority', model: 'gpt-5.4' }),
    ]);
    const rows = await scanCodex(ledgerDay, tmpDir);
    const byModel = new Map(rows.map(row => [row.model, row]));
    expect(byModel.get('gpt-6.2-sol-ultrafast')).toMatchObject({
      rawModel: 'gpt-6.2-sol-20261205', pricingModelKey: 'gpt-6.2-sol-ultrafast',
      costEvidence: 'per_request', costUSD: 3.6, outputTokens: 60_000,
      reasoningOutputTokens: 40_000, outputTokensIncludesReasoning: false,
    });
    expect(byModel.get('gpt-6.2-sol-fast')).toMatchObject({ costUSD: 2.4, eventCount: 1 });
    expect(byModel.get('gpt-6.2-sol')).toMatchObject({ costUSD: 2.4, eventCount: 2 });
    const unpriced = byModel.get('gpt-6.2-sol-codex-unpriced-tier')!;
    expect(unpriced.costEvidence).toBe('unknown');
    expect(unpriced.costUSD).toBeUndefined();
    expect(byModel.get('gpt-5.4-codex-unpriced-tier')).toMatchObject({ costEvidence: 'unknown' });
    expect(byModel.get('gpt-5.4-codex-unpriced-tier')?.costUSD).toBeUndefined();
    const warnings = new Set<string>();
    expect(calculateBreakdownCost(unpriced, warnings, undefined, ledgerDay)).toBe(0);
    expect([...warnings].join()).toContain('暂无定价');
  });

  it('逐请求按 Pacific 切价后再聚合，同版本报告不退回按日猜价', async () => {
    const req = usage(100_000, 0, 100_000, 40_000);
    await writeSession(join(tmpDir, 'sessions'), 'boundary.jsonl', [
      ledgerMeta, ledgerContext, settings('ultrafast'),
      ledger('before', req, '2027-02-28T23:59:59.999-08:00'),
      ledger('after', req, '2027-03-01T08:00:00.000Z'),
      ledger('no-offset', req, '2027-03-01T08:01:00.000'),
    ]);
    const rows = await scanCodexDates(['2027-02-28', '2027-03-01'], tmpDir);
    let total = 0;
    let priced = 0;
    let unpriced = 0;
    for (const [day, group] of rows) {
      for (const row of group) {
        if (row.costUSD !== undefined) priced += row.eventCount;
        else unpriced += row.eventCount;
        total += calculateBreakdownCost(row, new Set(), undefined, day);
      }
    }
    expect(priced).toBe(2);
    expect(unpriced).toBe(1);
    expect(total).toBeCloseTo(10.8, 4);
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { scanClaudeDates } from '../claude.js';

// ─── helpers ────────────────────────────────────────────────────────────────

async function writeJsonl(dir: string, filename: string, lines: object[]): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, filename), lines.map(l => JSON.stringify(l)).join('\n'));
}

function claudeRecord(opts: {
  timestamp: string;
  requestId: string;
  model: string;
  cwd?: string;
  inputTokens: number;
  outputTokens: number;
  cacheRead?: number;
  cacheWrite5m?: number;
  cacheWrite1h?: number;
}): object {
  return {
    timestamp: opts.timestamp,
    requestId: opts.requestId,
    cwd: opts.cwd ?? '/Users/test/project',
    message: {
      id: `msg_${opts.requestId}`,
      model: opts.model,
      usage: {
        input_tokens: opts.inputTokens,
        output_tokens: opts.outputTokens,
        cache_read_input_tokens: opts.cacheRead ?? 0,
        cache_creation_input_tokens: (opts.cacheWrite5m ?? 0) + (opts.cacheWrite1h ?? 0),
        cache_creation: {
          ephemeral_5m_input_tokens: opts.cacheWrite5m ?? 0,
          ephemeral_1h_input_tokens: opts.cacheWrite1h ?? 0,
        },
      },
    },
  };
}

let tmpDir: string;
// baseDirs that getClaudeProjectDirs() will use: tmpDir/projects
// stats-cache lives at: tmpDir/stats-cache.json

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'aiusage-claude-test-'));
  await mkdir(join(tmpDir, 'projects'), { recursive: true });
  vi.stubEnv('ANTHROPIC_BASE_URL', '');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(tmpDir, { recursive: true, force: true });
});

// ─── JSONL scanning ──────────────────────────────────────────────────────────

describe('JSONL scanning', () => {
  it('returns data for a date that has JSONL records', async () => {
    const projectDir = join(tmpDir, 'projects', '-Users-test-project');
    await writeJsonl(projectDir, 'session.jsonl', [
      claudeRecord({
        timestamp: '2026-01-15T10:00:00.000Z',
        requestId: 'req_001',
        model: 'claude-opus-4-5-20251101',
        inputTokens: 1000,
        outputTokens: 200,
        cacheRead: 5000,
        cacheWrite5m: 3000,
      }),
    ]);

    const result = await scanClaudeDates(['2026-01-15'], join(tmpDir, 'projects'));
    const breakdowns = result.get('2026-01-15')!;
    expect(breakdowns).toHaveLength(1);
    const b = breakdowns[0];
    expect(b.model).toBe('claude-opus-4-5-20251101');
    expect(b.inputTokens).toBe(1000);
    expect(b.outputTokens).toBe(200);
    expect(b.cachedInputTokens).toBe(5000);
    expect(b.cacheWriteTokens).toBe(3000);
  });

  it('deduplicates repeated records with the same messageId+requestId', async () => {
    const projectDir = join(tmpDir, 'projects', '-Users-test-project');
    // Same messageId+requestId in 3 files (session replay pattern): identical token counts
    await writeJsonl(projectDir, 'session1.jsonl', [
      claudeRecord({ timestamp: '2026-01-15T10:00:00.000Z', requestId: 'req_001', model: 'claude-sonnet-4-5-20250929', inputTokens: 500, outputTokens: 200 }),
    ]);
    await writeJsonl(projectDir, 'session2.jsonl', [
      claudeRecord({ timestamp: '2026-01-15T10:00:00.000Z', requestId: 'req_001', model: 'claude-sonnet-4-5-20250929', inputTokens: 500, outputTokens: 200 }),
    ]);
    await writeJsonl(projectDir, 'session3.jsonl', [
      claudeRecord({ timestamp: '2026-01-15T10:00:00.000Z', requestId: 'req_001', model: 'claude-sonnet-4-5-20250929', inputTokens: 500, outputTokens: 200 }),
    ]);

    const result = await scanClaudeDates(['2026-01-15'], join(tmpDir, 'projects'));
    const [b] = result.get('2026-01-15')!;
    expect(b.outputTokens).toBe(200); // counted once, not 3×
    expect(b.inputTokens).toBe(500);
    expect(b.eventCount).toBe(1);     // single event despite 3 files
  });

  it.each([true, false])('matches mixed requestId replicas and stream updates (parent has requestId: %s)', async (parentHasRequest) => {
    const projects = join(tmpDir, 'projects');
    const parent = join(projects, 'project');
    const sessionId = 'session';
    const record = (requestId: string | undefined, output: number, second: string, costUSD: number) => ({
      timestamp: `2026-01-15T12:00:${second}Z`, sessionId, requestId, costUSD,
      message: { id: 'msg_shared', model: 'claude-sonnet-4-5-20250929', usage: {
        input_tokens: 100, output_tokens: output, cache_read_input_tokens: 500,
        cache_creation_input_tokens: 40,
      } },
    });
    await writeJsonl(parent, `${sessionId}.jsonl`, [record(parentHasRequest ? 'first' : undefined, 10, '00', 0.01)]);
    await writeJsonl(join(parent, sessionId, 'subagents'), 'agent.jsonl', [
      { ...record(parentHasRequest ? undefined : 'first', 25, '01', 0.02), isSidechain: true },
    ]);
    await writeJsonl(join(projects, 'mirror'), 'copy.jsonl', [record('first', 10, '00', 0.01)]);

    const breakdowns = (await scanClaudeDates(['2026-01-15'], projects)).get('2026-01-15')!;
    expect(breakdowns).toHaveLength(1);
    expect(breakdowns[0]).toMatchObject({
      eventCount: 1, sessionCount: 1, inputTokens: 100, outputTokens: 25,
      cachedInputTokens: 500, cacheWriteTokens: 40, costUSD: 0.02, costSource: 'client_estimate',
      project: parent, rawModel: 'claude-sonnet-4-5-20250929', pricingModelKey: 'claude-sonnet-4-5-20250929',
    });
  });

  it('keeps distinct requests and repeated IDs in independent sessions', async () => {
    const projects = join(tmpDir, 'projects');
    const project = join(projects, 'project');
    const record = (sessionId: string, requestId: string | undefined, output: number, second: string) => ({
      timestamp: `2026-01-15T12:00:${second}Z`, sessionId, requestId,
      message: { id: 'msg_shared', model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: output } },
    });
    await writeJsonl(project, 'first.jsonl', [record('first', 'a', 10, '00'), record('first', 'b', 20, '01')]);
    await writeJsonl(join(project, 'first', 'subagents'), 'agent.jsonl', [
      record('first', undefined, 20, '01'), // replica of b, not a
      record('first', undefined, 30, '02'), // cannot attribute to either retry (same input for both)
      record('first', undefined, 30, '02'), // exact copy even though the request is unknown
    ]);
    await writeJsonl(project, 'second.jsonl', [record('second', 'a', 10, '00')]);
    await writeJsonl(project, 'third.jsonl', [record('third', undefined, 40, '03')]);

    const [b] = (await scanClaudeDates(['2026-01-15'], projects)).get('2026-01-15')!;
    expect(b).toMatchObject({ eventCount: 5, sessionCount: 3, inputTokens: 500, outputTokens: 110 });
  });

  it('keeps a billed retry while matching a streaming snapshot by its unique input signature', async () => {
    const projects = join(tmpDir, 'projects');
    const project = join(projects, 'project');
    const row = (requestId: string | undefined, second: string, input: number, output: number) => ({
      requestId, timestamp: `2026-01-15T12:00:${second}Z`,
      message: { id: 'shared', model: 'claude-sonnet-4-6', usage: { input_tokens: input, output_tokens: output } },
    });
    await writeJsonl(project, 'parent.jsonl', [row('req-1', '00', 100, 10), row('req-2', '02', 51, 5)]);
    await writeJsonl(join(project, 'parent', 'subagents'), 'agent.jsonl', [row(undefined, '01', 100, 20)]);
    const [b] = (await scanClaudeDates(['2026-01-15'], projects)).get('2026-01-15')!;
    expect(b).toMatchObject({ eventCount: 2, sessionCount: 1, inputTokens: 151, outputTokens: 25 });
  });

  it('uses parent path and UUID to identify a nested sidechain copy with a different sessionId', async () => {
    const projects = join(tmpDir, 'projects');
    const project = join(projects, 'project');
    const parent = {
      uuid: 'entry-id', timestamp: '2026-01-15T12:00:00Z', sessionId: 'parent', requestId: 'req-1',
      message: { id: 'shared', model: 'claude-sonnet-4-6', usage: { input_tokens: 22, output_tokens: 7 } },
    };
    const sidechain = { ...parent, sessionId: 'agent', requestId: undefined };
    await writeJsonl(project, 'parent.jsonl', [parent]);
    await writeJsonl(join(project, 'parent', 'subagents'), 'agent.jsonl', [
      { ...sidechain, message: { ...parent.message, usage: { input_tokens: 22, output_tokens: 9 } } },
      { ...sidechain, requestId: 'req-2' }, // distinct bill, even though the UUID was reused
    ]);
    await writeJsonl(project, 'independent.jsonl', [{ ...sidechain, sessionId: 'independent' }]);

    const [b] = (await scanClaudeDates(['2026-01-15'], projects)).get('2026-01-15')!;
    expect(b).toMatchObject({ eventCount: 3, sessionCount: 3, inputTokens: 66, outputTokens: 23 });
  });

  it('keeps a requestless record with incompatible input evidence even in the same session', async () => {
    const projects = join(tmpDir, 'projects');
    const row = {
      timestamp: '2026-01-15T12:00:00Z', sessionId: 'session', requestId: 'req-1',
      message: { id: 'shared', model: 'claude-sonnet-4-6', usage: { input_tokens: 22, output_tokens: 7 } },
    };
    await writeJsonl(join(projects, 'project'), 'session.jsonl', [
      row, { ...row, requestId: undefined, message: { ...row.message, usage: { input_tokens: 50, output_tokens: 7 } } },
    ]);
    const [b] = (await scanClaudeDates(['2026-01-15'], projects)).get('2026-01-15')!;
    expect(b).toMatchObject({ eventCount: 2, sessionCount: 1, inputTokens: 72, outputTokens: 14 });
  });

  it('缺少 requestId 时按 message.id 去重，并合并流式快照的字段最大值', async () => {
    const projectDir = join(tmpDir, 'projects', '-Users-test-project');
    await writeJsonl(projectDir, 'session.jsonl', [
      {
        type: 'assistant', timestamp: '2026-01-15T10:00:00.000Z', cwd: '/Users/test/project',
        message: { id: 'msg_stream', model: 'claude-opus-4-8', usage: {
          input_tokens: 100, cache_read_input_tokens: 300, output_tokens: 20,
        } },
      },
      {
        type: 'assistant', timestamp: '2026-01-15T10:00:01.000Z', cwd: '/Users/test/project',
        message: { id: 'msg_stream', model: 'claude-opus-4-8', usage: {
          input_tokens: 150, cache_read_input_tokens: 250, output_tokens: 40,
        } },
      },
    ]);

    const [b] = (await scanClaudeDates(['2026-01-15'], join(tmpDir, 'projects'))).get('2026-01-15')!;
    expect(b).toEqual(expect.objectContaining({
      eventCount: 1,
      inputTokens: 150,
      cachedInputTokens: 300,
      outputTokens: 40,
    }));
  });

  it('缓存写入总量使用权威字段，并随流式快照更新明细', async () => {
    const projectDir = join(tmpDir, 'projects', '-Users-test-project');
    await writeJsonl(projectDir, 'session.jsonl', [
      {
        type: 'assistant', timestamp: '2026-01-15T10:00:00.000Z', cwd: '/Users/test/project',
        message: { id: 'msg_cache', model: 'claude-opus-4-8', usage: {
          input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 100,
          cache_creation: { ephemeral_5m_input_tokens: 60, ephemeral_1h_input_tokens: 30 },
        } },
      },
      {
        type: 'assistant', timestamp: '2026-01-15T10:00:01.000Z', cwd: '/Users/test/project',
        message: { id: 'msg_cache', model: 'claude-opus-4-8', usage: {
          input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 120,
          cache_creation: { ephemeral_5m_input_tokens: 70, ephemeral_1h_input_tokens: 50 },
        } },
      },
    ]);

    const [b] = (await scanClaudeDates(['2026-01-15'], join(tmpDir, 'projects'))).get('2026-01-15')!;
    expect(b).toEqual(expect.objectContaining({
      eventCount: 1,
      cacheWriteTokens: 120,
      cacheWrite5mTokens: 70,
      cacheWrite1hTokens: 50,
    }));
  });

  it('从显式字段或模型前缀识别兼容模型供应商', async () => {
    // 固定 fallback 端点为 anthropic，避免宿主环境导出的 ANTHROPIC_BASE_URL 干扰前缀推断
    await writeFile(join(tmpDir, 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' },
    }));
    const projectDir = join(tmpDir, 'projects', '-Users-test-project');
    await writeJsonl(projectDir, 'session.jsonl', [
      {
        type: 'assistant', timestamp: '2026-01-15T10:00:00.000Z', cwd: '/Users/test/project',
        message: { id: 'msg_custom', model: 'model_api/experimental_0630', usage: {
          input_tokens: 100, output_tokens: 20,
        } },
      },
    ]);

    const [b] = (await scanClaudeDates(['2026-01-15'], join(tmpDir, 'projects'))).get('2026-01-15')!;
    expect(b.provider).toBe('model_api');
  });

  it('识别 Claude Code 记录中的 DeepSeek，保留上下文窗口证据', async () => {
    const projectDir = join(tmpDir, 'projects', '-Users-test-project');
    await writeJsonl(projectDir, 'session.jsonl', [
      claudeRecord({
        timestamp: '2026-01-15T10:00:00.000Z',
        requestId: 'req_ds_pro',
        model: 'deepseek-v4-pro',
        inputTokens: 1000,
        outputTokens: 200,
        cacheRead: 500,
      }),
      claudeRecord({
        timestamp: '2026-01-15T10:00:01.000Z',
        requestId: 'req_ds_flash',
        model: 'deepseek-v4-flash[1M]',
        inputTokens: 500,
        outputTokens: 100,
      }),
    ]);

    const breakdowns = (await scanClaudeDates(['2026-01-15'], join(tmpDir, 'projects'))).get('2026-01-15')!;
    const byModel = new Map(breakdowns.map(b => [b.model, b]));
    expect(byModel.get('deepseek-v4-pro')?.provider).toBe('deepseek');
    expect(byModel.get('deepseek-v4-flash[1M]')?.provider).toBe('deepseek');
    expect(byModel.has('deepseek-v4-flash')).toBe(false);
  });

  it('returns empty array for a date with no JSONL data and no stats-cache', async () => {
    const result = await scanClaudeDates(['2025-11-01'], join(tmpDir, 'projects'));
    expect(result.get('2025-11-01')).toEqual([]);
  });

  it('不让包装或模型厂商覆盖已配置端点，保留原始路由和 Fast 证据', async () => {
    await writeFile(join(tmpDir, 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'http://localhost:3000' },
    }));
    const raw = 'group/auto-claude-opus-4-8[1M]:high';
    await writeJsonl(join(tmpDir, 'projects', 'gateway'), 'session.jsonl', [{
      timestamp: '2026-01-15T10:00:00Z',
      message: { id: 'gateway-msg', model: raw, usage: { input_tokens: 100, output_tokens: 20, speed: 'fast' } },
    }]);
    const [row] = (await scanClaudeDates(['2026-01-15'], join(tmpDir, 'projects'))).get('2026-01-15')!;
    expect(row).toMatchObject({ provider: 'custom', product: 'claude-code', rawModel: raw, pricingModelKey: `${raw}-fast` });
  });

  it('第三方端点优先于兼容的 Anthropic 模型名称', async () => {
    await writeFile(join(tmpDir, 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'https://api.futurevendor.com/anthropic' },
    }));
    const projectDir = join(tmpDir, 'projects', '-Users-test-project');
    await writeJsonl(projectDir, 'session.jsonl', [
      claudeRecord({
        timestamp: '2026-01-15T10:00:00.000Z',
        requestId: 'req_custom',
        model: 'claude-opus-4-8',
        inputTokens: 1000,
        outputTokens: 200,
      }),
    ]);

    const [breakdown] = (await scanClaudeDates(['2026-01-15'], join(tmpDir, 'projects'))).get('2026-01-15')!;
    expect(breakdown.provider).toBe('futurevendor');
  });
});

describe('stats-cache safety', () => {
  it('does not fabricate per-model input/output from aggregate stats-cache data', async () => {
    await writeFile(join(tmpDir, 'stats-cache.json'), JSON.stringify({
      dailyModelTokens: [
        { date: '2025-12-25', tokensByModel: { 'claude-opus-4-5': 500_000 } },
      ],
    }));

    const result = await scanClaudeDates(['2025-12-25'], join(tmpDir, 'projects'));
    expect(result.get('2025-12-25')).toEqual([]);
  });
});

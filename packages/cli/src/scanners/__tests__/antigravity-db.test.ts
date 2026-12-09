import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readAntigravityConversation } from '../antigravity-db.js';
import { scanAntigravityDates } from '../antigravity.js';

// All protobuf values, request IDs and filesystem paths in these fixtures are
// fictional. No local messages, account data or authentication is included.
type Field = [number, number | bigint | string | Buffer];
const time = Date.parse('2026-11-23T10:00:00Z') / 1000;
function vint(value: number | bigint): Buffer {
  const bytes: number[] = [];
  let remaining = BigInt(value);
  do {
    const byte = Number(remaining & 127n);
    remaining >>= 7n;
    bytes.push(byte | (remaining ? 128 : 0));
  } while (remaining);
  return Buffer.from(bytes);
}
function proto(...fields: Field[]): Buffer {
  return Buffer.concat(fields.flatMap(([field, value]) => {
    if (typeof value === 'number' || typeof value === 'bigint') return [vint(field * 8), vint(value)];
    const buffer = typeof value === 'string' ? Buffer.from(value) : value;
    return [vint(field * 8 + 2), vint(buffer.length), buffer];
  }));
}
function gen(value: Buffer, model = 'Gemini 4 Neon (High)', seconds: number | null = time, retry: Buffer[] = []): Buffer {
  return proto([1, proto([4, value], ...(model ? [[21, model] as Field] : []),
    ...(seconds ? [[9, proto([4, proto([1, seconds])])] as Field] : []),
    ...retry.map(item => [17, proto([2, item])] as Field))]);
}
function step(value: Buffer, model = 'Gemini 4 Hydrogen', seconds: number | null = time, retry: Buffer[] = []): Buffer {
  return proto([9, value], ...(model ? [[24, proto([12, model])] as Field] : []),
    ...(seconds ? [[1, proto([1, seconds])] as Field] : []),
    ...retry.map(item => [28, proto([2, item])] as Field));
}
let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'aiusage-agy-db-')); });
afterEach(async () => {
  vi.restoreAllMocks();
  vi.doUnmock('node:sqlite');
  await rm(directory, { recursive: true, force: true });
});
async function database(root: string, name: string, generators: Array<[number, Buffer]> = [], steps: Array<[number, Buffer]> = [], workspace = '/fictional/Orchestrator Project'): Promise<string> {
  await mkdir(join(root, 'conversations'), { recursive: true });
  const path = join(root, 'conversations', `${name}.db`);
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB, body BLOB); CREATE TABLE trajectory_metadata_blob (data BLOB)');
    const generatorInsert = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    const stepInsert = db.prepare('INSERT INTO steps VALUES (?, ?, ?)');
    for (const [idx, data] of generators) generatorInsert.run(idx, data);
    for (const [idx, data] of steps) stepInsert.run(idx, data, Buffer.from('private-body-must-not-be-parsed'));
    db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?)').run(proto([1, proto([1, `file://${workspace.replaceAll(' ', '%20')}`])]));
  } finally { db.close(); }
  return path;
}

describe('Antigravity call evidence', () => {
  it('prefers step completedAt and concrete model over mismatched gen_metadata same-index fallback', async () => {
    const day1 = Date.parse('2026-11-28T10:00:00Z') / 1000;
    const day3Start = Date.parse('2026-11-30T23:59:44Z') / 1000;
    const day3Done = Date.parse('2026-12-01T00:00:08Z') / 1000;
    const callUsage = proto([1, 1535], [2, 100], [3, 25], [5, 500], [11, 'resp-day3']);
    // gen_metadata row idx=1 lacks its own clock and model strings, while steps idx=1 belongs to an unrelated earlier day/model.
    const genRow = gen(callUsage, '', null);
    const unrelatedStep1 = step(proto([2, 10], [3, 5], [11, 'resp-day1']), 'Gemini 4 Neon (High)', day1);
    // Real matching step lives at a different index (idx=5) with field 8 completedAt (+ nanos) > field 1 createdAt.
    const realStep5 = proto(
      [9, callUsage],
      [24, proto([1, 1535])],
      [1, proto([1, day3Start])],
      [8, proto([1, day3Done], [2, 191_000_000])],
    );
    const dbPath = await database(directory, 'mismatched-idx', [[1, genRow]], [[1, unrelatedStep1], [5, realStep5]]);
    const conv = await readAntigravityConversation(dbPath);
    const day3Record = conv.records.find(item => item.responseId === 'resp-day3');
    expect(day3Record).toMatchObject({
      model: 'gemini-4-neon-xhigh',
      input: 100,
      cached: 500,
      output: 25,
    });
    expect(day3Record?.timestamp?.toISOString()).toBe('2026-12-01T00:00:08.191Z');
  });

  it('uses same-index step clocks, retains step-only calls in mixed stores and counts retries once', async () => {
    const main = proto([2, 20], [3, 10], [9, 4], [11, 'response-main'], [7, 'turn-main']);
    const retry = proto([2, 3], [3, 2], [11, 'response-retry'], [7, 'turn-main']);
    await database(directory, 'retries', [[1, gen(main, '', null, [retry])]], [
      [1, step(main, 'Gemini 4 Neon (High)', time, [retry])],
      [2, step(proto([2, 9], [3, 4]), 'Gemini 4 Hydrogen', time)],
    ]);
    const rows = (await scanAntigravityDates(['2026-11-23'], directory)).get('2026-11-23')!;
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ model: 'gemini-4-neon-high', eventCount: 2, inputTokens: 23, outputTokens: 8, reasoningOutputTokens: 4 }),
      expect.objectContaining({ model: 'gemini-4-hydrogen', eventCount: 1, inputTokens: 9 }),
    ]));
  });

  it('uses actual executor models beneath Orchestrator labels but keeps concrete display efforts over generic aliases', async () => {
    const orchestrator = proto([1, proto([4, proto([2, 7], [3, 2], [11, 'executor-hydrogen'])],
      [21, 'Gemini Pro Orchestrator'], [19, 'gemini-4-hydrogen-low'])]);
    const alias = proto([1, proto([4, proto([2, 11], [3, 4], [11, 'display-neon'])],
      [21, 'Gemini 4 Neon (High)'], [19, 'gemini-default'])]);
    const stepExecutor = proto([1, proto([4, proto([2, 3], [3, 2], [11, 'executor-carbon'])],
      [21, 'Gemini Pro Orchestrator'], [19, 'gemini-default'])]);
    await database(directory, 'selectors', [[1, orchestrator], [2, alias], [3, stepExecutor]], [
      [1, step(proto(), 'Gemini 4 Hydrogen (Low)')],
      [2, step(proto(), 'Gemini 4 Neon (High)')],
      [3, step(proto(), 'Gemini 4 Carbon (High)')],
    ]);
    const rows = (await scanAntigravityDates(['2026-11-23'], directory)).get('2026-11-23')!;
    expect(rows.map(row => row.model).sort()).toEqual(['gemini-4-carbon-high', 'gemini-4-hydrogen-low', 'gemini-4-neon-high']);
  });

  it('keeps enriched anonymous step snapshots and their original copy identities', async () => {
    const original = await database(directory, 'old-copy', [[1, gen(proto([2, 7], [3, 2]))]]);
    await copyFile(original, join(directory, 'conversations', 'live-copy.db'));
    const live = new DatabaseSync(join(directory, 'conversations', 'live-copy.db'));
    live.prepare('INSERT INTO steps VALUES (?, ?, NULL)').run(1, step(proto([2, 7], [3, 2], [5, 11]), 'Gemini 4 Neon (High)'));
    live.close();
    const rows = (await scanAntigravityDates(['2026-11-23'], directory)).get('2026-11-23')!;
    expect(rows).toEqual([expect.objectContaining({ eventCount: 1, inputTokens: 7, cachedInputTokens: 11, outputTokens: 2 })]);
  });

  it('deduplicates a renamed database copy even when the call has no request identifiers', async () => {
    const path = await database(directory, 'original', [[1, gen(proto([2, 9], [3, 4]))]]);
    await copyFile(path, join(directory, 'conversations', 'copied.db'));
    const [row] = (await scanAntigravityDates(['2026-11-23'], directory)).get('2026-11-23')!;
    expect(row).toMatchObject({ eventCount: 1, sessionCount: 1, inputTokens: 9, outputTokens: 4 });
    const copied = new DatabaseSync(join(directory, 'conversations', 'copied.db'));
    copied.exec('DELETE FROM trajectory_metadata_blob');
    copied.prepare('INSERT INTO trajectory_metadata_blob VALUES (?)').run(proto([1, proto([1, 'file:///fictional/other-workspace'])]));
    copied.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(2, gen(proto([2, 5], [3, 2]), 'Gemini 4 Neon (High)', time + 60));
    copied.close();
    const totals = (await scanAntigravityDates(['2026-11-23'], directory)).get('2026-11-23')!;
    expect(totals.reduce((sum, item) => sum + item.eventCount, 0)).toBe(2);
    expect(totals.reduce((sum, item) => sum + item.inputTokens, 0)).toBe(14);
  });

  it('extracts usage and independent retries from a large carrier without serializing unrelated fields', async () => {
    const opaque = 'private fixture'.repeat(8000);
    const blob = proto([1, proto([4,proto([2,10],[7,'turn'],[11,'first'])],
      [17,proto([2,proto([2,7],[7,'turn'],[11,'retry'])])], [9,proto([4,proto([1,time])])], [31,opaque])]);
    await database(directory, 'large', [[1,blob]]);
    const rows=(await scanAntigravityDates(['2026-11-23'],directory,undefined,{sources:[]})).get('2026-11-23');
    expect(rows).toEqual([expect.objectContaining({eventCount:2,inputTokens:17})]);
    expect(JSON.stringify(rows)).not.toContain('private fixture');
  });

  it('uses the readonly sqlite3 fallback when node:sqlite is unavailable', async () => {
    const path = await database(directory, 'sqlite3', [[1, gen(proto([2, 19], [3, 5], [11, 'fallback-call']))]]);
    vi.resetModules();
    let attemptedNativeImport = false;
    vi.doMock('node:sqlite', () => {
      attemptedNativeImport = true;
      throw new Error('Node 18 does not provide node:sqlite');
    });
    const fallback = await import('../antigravity-db.js');
    const result = await fallback.readAntigravityConversation(path);
    expect(result.records).toEqual([expect.objectContaining({ input: 19, output: 5 })]);
    expect(attemptedNativeImport).toBe(true);
  });
});

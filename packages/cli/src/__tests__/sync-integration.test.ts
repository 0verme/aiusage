import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AIUsageConfig } from '../config.js';
import { SYNC_LOG_LIMIT, SYNC_LOG_NAME } from '../sync-log.js';

type Upload = { days: Array<{ usageDate: string; breakdowns: Array<{ inputTokens: number }> }>; device: { timezone: string } };
let bundles: string;
let home: string;
let server: Server;
let port: number;
let requests: Upload[];
let respond: (upload: Upload, target: string) => number | Promise<number>;
let errorCode: string | undefined;
const cleanups: Array<() => void> = [];
const clockFile = () => join(home, 'clock.txt');
const owners = () => join(home, '.aiusage', 'config.json.sync-owners');
const configPath = () => join(home, '.aiusage', 'config.json');
const clock = (iso: string) => writeFile(clockFile(), iso);
const config = async () => JSON.parse(await readFile(configPath(), 'utf8')) as AIUsageConfig;

beforeAll(async () => {
  bundles = await mkdtemp(join(tmpdir(), 'aiusage bundles '));
  await build({
    bundle: true, platform: 'node', target: 'node18', format: 'esm', outExtension: { '.js': '.mjs' },
    entryPoints: ['src/cli.ts', 'src/daily-sync.ts'], outdir: bundles,
    banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);` },
  });
  await writeFile(join(bundles, 'clock.cjs'), `
    const {readFileSync} = require('node:fs');
    const RealDate = Date;
    const now = () => RealDate.parse(readFileSync(process.env.FIXTURE_CLOCK, 'utf8'));
    global.Date = new Proxy(RealDate, {
      construct(target, args) { return new target(...(args.length ? args : [now()])); },
      get(target, key) { return key === 'now' ? now : target[key]; }
    });`);
});

afterAll(async () => { if (bundles) await rm(bundles, { recursive: true, force: true }); });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aiusage 模拟 HOME '));
  requests = [];
  respond = () => 200;
  errorCode = undefined;
  server = createServer(async (req, res) => {
    if (req.url !== '/api/v2/ingest/daily') { res.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const upload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Upload;
    requests.push(upload);
    const status = await respond(upload, req.headers.authorization ?? '');
    if (status === 0) { res.destroy(); return; } // offline / lost connection
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      daysProcessed: upload.days.length, costSummary: {}, error: { code: errorCode, message: 'fixture unavailable' },
    }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No mock port');
  port = address.port;
  await mkdir(join(home, '.aiusage'));
  await writeFile(configPath(), JSON.stringify({
    deviceId: 'test-device', pricing: { mode: 'offline' },
    targets: [{ name: 'mock', apiBaseUrl: `http://127.0.0.1:${port}`, siteId: 'fixture', deviceToken: 'only-mock' }],
  }));
  await clock('2026-10-12T12:00:00Z');
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  server?.closeAllConnections();
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  if (home) await rm(home, { recursive: true, force: true });
});

function launch(args: string[], daily = false, timezone = 'UTC') {
  const bundle = join(bundles, daily ? 'daily-sync.mjs' : 'cli.mjs');
  // No real account, scanner path overrides, pricing URL, or proxy is inherited.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: home, TMP: home,
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TZ: timezone,
    XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, FIXTURE_CLOCK: clockFile(),
    NODE_OPTIONS: `--require ${JSON.stringify(join(bundles, 'clock.cjs'))}`,
    AIUSAGE_REPO_ROOT: home, AIUSAGE_CLI_BUNDLE: join(bundles, 'cli.mjs'),
  };
  const child = spawn(process.execPath, [bundle, ...args], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.setEncoding('utf8').on('data', text => { out += text; });
  child.stderr.setEncoding('utf8').on('data', text => { err += text; });
  cleanups.push(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string; err: string }>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, out, err }));
  });
  return { child, done };
}

async function event(iso: string, tokens = 100) {
  const dir = join(home, '.claude', 'projects', 'fixture');
  await mkdir(dir, { recursive: true });
  await appendFile(join(dir, 'fixture.jsonl'), JSON.stringify({
    type: 'assistant', timestamp: iso, requestId: `req-${iso}`, cwd: home,
    message: { id: `msg-${iso}`, model: 'claude-sonnet-4-5-20250929', usage: { input_tokens: tokens, output_tokens: 10 } },
  }) + '\n');
}

function holdResponse() {
  let release!: () => void;
  let arrived!: () => void;
  const entered = new Promise<void>(resolve => { arrived = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  respond = async () => { arrived(); await pending; return 200; };
  cleanups.push(release);
  return { entered, release };
}

describe('packaged CLI / loopback ingest', () => {
  it('binds evidence to the pre-scan revision; a corrupt second source never uploads the healthy part', async () => {
    await event('2026-10-11T12:00:00Z');
    const root = join(home, '.gemini', 'antigravity');
    const session = join(root, 'brain', 'fixture-private-id');
    await mkdir(session, { recursive: true });
    await writeFile(join(session, 'task.md.metadata.json'), JSON.stringify({ updatedAt:'2026-10-11T12:00:00Z' }));
    expect((await launch(['sync','--yesterday']).done).code).toBe(0);
    const payload = requests[0].days[0];
    expect(payload).toMatchObject({ antigravitySnapshot: { version:1, revision:1, sources:[expect.stringMatching(/^[a-f0-9]{64}$/)] } });
    expect(payload.breakdowns).toEqual(expect.arrayContaining([expect.objectContaining({ product:'antigravity', antigravityEvents:[[expect.stringMatching(/^[a-f0-9]{64}$/),0,0,0,0,0]] })]));
    expect(JSON.stringify(payload)).not.toContain('fixture-private-id');
    const dir = join(root, 'conversations'); await mkdir(dir); await writeFile(join(dir,'broken.db'), 'bad db');
    expect((await launch(['sync','--yesterday']).done).code).toBe(1);
    expect(requests).toHaveLength(1);
    await rm(join(dir,'broken.db'));
    expect((await launch(['sync','--yesterday']).done).code).toBe(0);
    expect(requests[1].days[0]).toMatchObject({antigravitySnapshot:{revision:3}});
  });
  it('does not admit concurrent initial contenders or let a loser upload', async () => {
    await event('2026-10-11T12:00:00Z');
    const held = holdResponse();
    const a = launch(['sync', '--yesterday']);
    const b = launch(['sync', '--yesterday']);
    const rejected = await Promise.race([a.done, b.done]);
    expect(rejected).toMatchObject({ code: 1, err: expect.stringContaining('AIUSAGE_SYNC_BUSY') });
    held.release();
    const results = await Promise.all([a.done, b.done]);
    expect(results.filter(result => result.code === 0)).toHaveLength(requests.length);
    expect(requests.length).toBeLessThanOrEqual(1);
    await expect(readdir(owners())).resolves.toEqual([]);
  }, 12_000);

  it('serializes two sync processes, CSV import, daily-sync and config writes; releases on success', async () => {
    await event('2026-10-11T12:00:00Z');
    await writeFile(join(home, '使用 report.csv'), 'usage_date_utc,model_version,usage_input_tokens_no_cache\n2026-10-11,claude-sonnet-4-5,40\n');
    const held = holdResponse();
    const first = launch(['sync', '--yesterday']);
    await held.entered;
    const commands = [['sync', '--yesterday'], ['import', '使用 report.csv'], [], ['config', 'set', 'device.alias', 'renamed']];
    for (const args of commands) {
      const result = await launch(args, args.length === 0).done;
      expect(result).toMatchObject({ code: 1, err: expect.stringContaining(`AIUSAGE_SYNC_BUSY; PID ${first.child.pid}`) });
      expect(result.out).not.toMatch(/扫描 \d+ 天|Importing from/);
    }
    expect(requests).toHaveLength(1);
    held.release();
    expect(await first.done).toMatchObject({ code: 0 });
    await expect(readdir(owners())).resolves.toEqual([]);
    expect(await launch(['import', '使用 report.csv']).done).toMatchObject({ code: 0 });
    expect(requests).toHaveLength(2);
    expect((await config()).targets?.[0].lastSuccessfulUploadAt).toBeDefined();
  }, 12_000);

  it('keeps a competing managed sync out while import uploads; rotates only the next owned log', async () => {
    await event('2026-10-11T12:00:00Z');
    await writeFile(join(home, 'import.csv'), 'usage_date_utc,model_version,usage_input_tokens_no_cache\n2026-10-11,claude-sonnet-4-5,40\n');
    const log = join(home, '.aiusage', SYNC_LOG_NAME);
    await writeFile(log, Buffer.alloc(SYNC_LOG_LIMIT, 'x'));
    const held = holdResponse();
    const first = launch(['import', 'import.csv']);
    await held.entered;
    expect(await launch(['sync', '--scheduled', 'closed', '--managed-log']).done).toMatchObject({ code: 1 });
    await expect(stat(`${log}.1`)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await stat(log)).size).toBe(SYNC_LOG_LIMIT);
    held.release();
    expect(await first.done).toMatchObject({ code: 0 });
    expect(await launch(['sync', '--scheduled', 'closed', '--managed-log']).done).toMatchObject({ code: 0 });
    expect((await stat(`${log}.1`)).size).toBe(SYNC_LOG_LIMIT);
    expect(await readFile(log, 'utf8')).toContain('uploadedDays');
  }, 12_000);

  it('does not reap an old heartbeat while the owner lives, but recovers immediately after forced exit', async () => {
    await event('2026-10-11T12:00:00Z');
    const held = holdResponse();
    const first = launch(['sync', '--yesterday']);
    await held.entered;
    const [owner] = await readdir(owners());
    const marker = join(owners(), owner);
    const old = new Date('2020-01-01T00:00:00Z');
    await utimes(marker, old, old);
    expect((await stat(marker)).mtimeMs).toBe(old.getTime());
    expect(await launch(['sync', '--yesterday']).done).toMatchObject({ code: 1, err: expect.stringContaining('AIUSAGE_SYNC_BUSY') });
    first.child.kill('SIGKILL');
    expect((await first.done).code).not.toBe(0);
    await expect(readdir(owners())).resolves.toEqual([owner]);
    held.release();
    expect(await launch(['sync', '--yesterday']).done).toMatchObject({ code: 0 });
    await expect(readdir(owners())).resolves.toEqual([]);
  }, 12_000);

  it.each([
    ['UTC', '2026-10-12T23:59:00Z', '2026-10-13T00:02:00Z', '2026-10-12T23:58:00Z'],
    ['America/Los_Angeles', '2026-10-13T06:59:00Z', '2026-10-13T07:02:00Z', '2026-10-13T06:58:00Z'],
    ['Asia/Shanghai', '2026-10-12T15:59:00Z', '2026-10-12T16:02:00Z', '2026-10-12T15:58:00Z'],
  ])('rescans the late tail of a run crossing local midnight (%s)', async (tz, before, after, tail) => {
    await clock(before);
    await event('2026-10-12T12:00:00Z');
    const held = holdResponse();
    const first = launch(['sync', '--scheduled', 'live'], false, tz);
    await held.entered;
    expect(requests[0].device.timezone).toBe(tz);
    expect(requests[0].days[0]).toMatchObject({ usageDate: '2026-10-12', breakdowns: [{ inputTokens: 100 }] });
    await event(tail, 50);
    await clock(after);
    held.release();
    expect(await first.done).toMatchObject({ code: 0 });
    expect((await config()).targets?.[0].scheduledSync?.through).toBe('2026-10-11');
    // Next T+1 invocation scans yesterday again and does not upload today's events.
    await event(after);
    expect(await launch([], true, tz).done).toMatchObject({ code: 0 });
    expect(requests[1].days).toMatchObject([{ usageDate: '2026-10-12', breakdowns: [{ inputTokens: 150 }] }]);
  }, 12_000);

  it('preserves exact hand-run selectors; wrapper forwards --lookback 1 as yesterday and today', async () => {
    await event('2026-10-11T12:00:00Z');
    await event('2026-10-12T11:00:00Z');
    for (const args of [['--today'], ['--yesterday'], ['--lookback', '1']]) {
      expect(await launch(args, true).done).toMatchObject({ code: 0 });
    }
    expect(requests.map(req => req.days.map(day => day.usageDate))).toEqual([
      ['2026-10-12'], ['2026-10-11'], ['2026-10-11', '2026-10-12'],
    ]);
    expect((await config()).targets?.[0].scheduledSync).toBeUndefined();
  }, 12_000);

  it('keeps a scheduled conflict pending but still uploads later clean days', async () => {
    await event('2026-10-11T12:00:00Z');
    errorCode = 'SCAN_CONFLICT';
    respond = upload => upload.days.some(day => day.usageDate === '2026-10-11') ? 409 : 200;
    expect(await launch(['sync', '--scheduled', 'closed']).done).toMatchObject({ code: 1, err: expect.stringContaining('SCAN_CONFLICT') });
    await clock('2026-10-13T12:00:00Z');
    await event('2026-10-12T12:00:00Z');
    expect(await launch(['sync', '--scheduled', 'closed']).done).toMatchObject({ code: 1, err: expect.stringContaining('2026-10-11') });
    expect(requests.map(req => req.days.map(day => day.usageDate))).toEqual([
      ['2026-10-11'], ['2026-10-11', '2026-10-12'], ['2026-10-11'], ['2026-10-12'],
    ]);
    expect((await config()).targets?.[0].scheduledSync?.through).toBe('2026-10-10');
  }, 12_000);

  it('retries a first failed run after missed triggers without resending old dates to a healthy target', async () => {
    const original = await config();
    original.targets!.push({ ...original.targets![0], name: 'second', deviceToken: 'second-mock' });
    await writeFile(configPath(), JSON.stringify(original));
    await event('2026-10-11T12:00:00Z');
    respond = (_, target) => target === 'Bearer only-mock' ? 0 : 200;
    expect(await launch(['sync', '--scheduled', 'closed', '--managed-log']).done).toMatchObject({ code: 1 });
    expect((await config()).targets?.map(target => target.scheduledSync?.through)).toEqual(['2026-10-10', '2026-10-11']);
    expect(await readFile(join(home, '.aiusage', 'sync-managed.log'), 'utf8')).toContain('Scheduled sync failed');
    respond = () => 200;
    await clock('2026-10-15T12:00:00Z');
    await event('2026-10-12T12:00:00Z');
    await event('2026-10-14T12:00:00Z');
    await event('2026-10-15T11:00:00Z');
    expect(await launch([], true).done).toMatchObject({ code: 0 });
    expect(requests.slice(2).map(req => req.days.map(day => day.usageDate))).toEqual([
      ['2026-10-11', '2026-10-12', '2026-10-14'], ['2026-10-12', '2026-10-14'],
    ]);
    expect((await config()).targets?.map(target => target.scheduledSync?.through)).toEqual(['2026-10-14', '2026-10-14']);
  }, 12_000);
});

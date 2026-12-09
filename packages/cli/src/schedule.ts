import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir, platform, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { SYNC_LOG_NAME } from './sync-log.js';

const execFileAsync = promisify(execFile);

const LABEL = 'com.aiusage.sync';
const PLIST_PATH = join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const LOG_PATH = join(homedir(), '.aiusage', SYNC_LOG_NAME);
const CRON_MARKER = '# aiusage-sync';

export interface ScheduleStatus {
  enabled: boolean;
  interval?: number;
  intervalLabel?: string;
  path?: string;
  command?: string;
  logPath?: string;
  includeToday?: boolean;
  managedMode?: 'live' | 'closed';
  external?: boolean;
}

export function parseInterval(value: string): { seconds: number; label: string } {
  const match = value.match(/^(\d+)(m|h|d)$/);
  if (!match) throw new Error('--every 格式错误，示例: 30m, 1h, 2h, 1d');
  const num = parseInt(match[1], 10);
  const unit = match[2];
  let seconds: number;
  switch (unit) {
    case 'm': seconds = num * 60; break;
    case 'h': seconds = num * 3600; break;
    case 'd': seconds = num * 86400; break;
    default: throw new Error('不支持的时间单位');
  }
  if (seconds < 300) throw new Error('间隔不能少于 5 分钟');
  if (seconds > 86400) throw new Error('间隔不能超过 1 天');
  return { seconds, label: value };
}

export function formatInterval(seconds: number): string {
  if (seconds >= 86400 && seconds % 86400 === 0) return `${seconds / 86400}d`;
  if (seconds >= 3600 && seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

export async function enableSchedule(intervalSeconds: number, options: { includeToday?: boolean } = {}): Promise<ScheduleStatus> {
  const includeToday = options.includeToday ?? true;
  if (platform() === 'darwin') return enableLaunchd(intervalSeconds, includeToday);
  if (platform() === 'linux') return enableCron(intervalSeconds, includeToday);
  throw new Error(EXTERNAL_SCHEDULER);
}

export async function disableSchedule(): Promise<void> {
  if (platform() === 'darwin') return disableLaunchd();
  if (platform() === 'linux') return disableCron();
  throw new Error(EXTERNAL_SCHEDULER);
}

export const EXTERNAL_SCHEDULER = '此平台需使用外部定时任务（Windows: Task Scheduler）；迁移说明: docs/daily-sync.md';

export async function getScheduleStatus(): Promise<ScheduleStatus> {
  if (platform() === 'darwin') return getLaunchdStatus();
  if (platform() === 'linux') return getCronStatus();
  return { enabled: false, external: true };
}

// ── resolve paths ──

export function resolveCommandPaths(): { nodePath: string; scriptPath: string } {
  const entryPath = process.argv[1];
  if (!entryPath) throw new Error('无法解析当前 aiusage 命令路径');
  const scriptPath = realpathSync(resolve(entryPath));
  if (/[/\\](?:_npx[/\\]|npx-)/.test(scriptPath)) {
    throw new Error(
      '检测到通过 npx 运行；请用路径稳定的已构建 CLI 配置定时任务。',
    );
  }
  return { nodePath: process.execPath, scriptPath };
}

// ── macOS launchd ──

function syncArgs(includeToday: boolean): string[] {
  return ['sync', '--scheduled', ...(includeToday ? ['live'] : ['closed', '--yesterday']), '--managed-log'];
}

export function buildLaunchdPlist(nodePath: string, scriptPath: string, intervalSeconds: number, includeToday: boolean): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${escapeXml(nodePath)}</string>`,
    `    <string>${escapeXml(scriptPath)}</string>`,
    ...syncArgs(includeToday).map(arg => `    <string>${arg}</string>`),
    '  </array>',
    '  <key>StartInterval</key>',
    `  <integer>${intervalSeconds}</integer>`,
    '  <key>ProcessType</key>',
    '  <string>Background</string>',
    '  <key>LowPriorityIO</key>',
    '  <true/>',
    '  <key>Nice</key>',
    '  <integer>10</integer>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

async function enableLaunchd(intervalSeconds: number, includeToday: boolean): Promise<ScheduleStatus> {
  const { nodePath, scriptPath } = resolveCommandPaths();
  await mkdir(dirname(PLIST_PATH), { recursive: true });
  const plist = buildLaunchdPlist(nodePath, scriptPath, intervalSeconds, includeToday);
  try { await execFileAsync('launchctl', ['unload', PLIST_PATH]); } catch (error) { void error; }
  await writeFile(PLIST_PATH, plist, 'utf-8');
  await execFileAsync('launchctl', ['load', PLIST_PATH]);

  return {
    enabled: true,
    interval: intervalSeconds,
    intervalLabel: formatInterval(intervalSeconds),
    path: PLIST_PATH,
    logPath: LOG_PATH,
    includeToday,
    managedMode: includeToday ? 'live' : 'closed',
  };
}

async function disableLaunchd(): Promise<void> {
  try { await execFileAsync('launchctl', ['unload', PLIST_PATH]); } catch (error) { void error; }
  try { await unlink(PLIST_PATH); } catch (error) { void error; }
}

async function getLaunchdStatus(): Promise<ScheduleStatus> {
  try {
    return parseLaunchdStatus(await readFile(PLIST_PATH, 'utf-8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { enabled: false };
  }
}

export function parseLaunchdStatus(content: string): ScheduleStatus {
  const match = content.match(/<key>StartInterval<\/key>\s*<integer>(\d+)<\/integer>/);
  const interval = match ? parseInt(match[1], 10) : undefined;
  const argsXml = content.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)?.[1] ?? '';
  const args = [...argsXml.matchAll(/<string>([^<]+)<\/string>/g)].map(m => unescapeXml(m[1]));
  const log = content.match(/<key>StandardOutPath<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
  return {
    enabled: true,
    interval,
    intervalLabel: interval ? formatInterval(interval) : undefined,
    path: PLIST_PATH,
    command: args.length ? args.map(shellQuote).join(' ') : undefined,
    logPath: args.includes('--managed-log') ? LOG_PATH : log && unescapeXml(log),
    ...scheduleMode(args.slice(3)),
  };
}

// ── Linux cron ──

async function enableCron(intervalSeconds: number, includeToday: boolean): Promise<ScheduleStatus> {
  const { nodePath, scriptPath } = resolveCommandPaths();
  const line = buildCronLine(nodePath, scriptPath, intervalSeconds, includeToday);
  const previous = removeManagedCron(await readCrontab());
  await writeCrontab(`${previous}${line}\n`);
  return parseCronStatus(line);
}

export function buildCronLine(nodePath: string, scriptPath: string, intervalSeconds: number, includeToday: boolean): string {
  const argv = [nodePath, scriptPath].map(path => shellQuote(path).replace(/%/g, '\\%'));
  return `${secondsToCron(intervalSeconds)} ${[...argv, ...syncArgs(includeToday)].join(' ')} ${CRON_MARKER}`;
}

function removeManagedCron(content: string): string {
  const rest = content.split('\n').filter(line => !isManagedCron(line)).join('\n');
  return rest && !rest.endsWith('\n') ? rest + '\n' : rest;
}

function isManagedCron(line: string): boolean {
  return !line.trimStart().startsWith('#') && line.trimEnd().endsWith(` ${CRON_MARKER}`);
}

async function readCrontab(): Promise<string> {
  try {
    const { stdout } = await execFileAsync('crontab', ['-l'], { env: { ...process.env, LC_ALL: 'C' } });
    return stdout;
  } catch (error) {
    if (/^no crontab for /i.test(String((error as { stderr?: string }).stderr).trim())) return '';
    throw error;
  }
}

async function disableCron(): Promise<void> {
  const previous = await readCrontab();
  if (previous.split('\n').some(isManagedCron)) await writeCrontab(removeManagedCron(previous));
}

async function getCronStatus(): Promise<ScheduleStatus> {
  try {
    return parseCronStatus(await readCrontab());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { enabled: false, external: true };
    throw error;
  }
}

export function parseCronStatus(content: string): ScheduleStatus {
  const line = content.split('\n').find(isManagedCron)?.trimEnd();
  if (!line) return { enabled: false };
  const interval = cronToSeconds(line);
  const cmd = line.slice(0, -CRON_MARKER.length).trimEnd().match(/^(?:\S+\s+){5}(.+?)(?:\s+>>\s+(\S+).*)?$/);
  // Generated commands end with plain flags, after the shell-quoted paths.
  const args = cmd?.[1].split(/\s+sync\s+/).at(-1)?.split(/\s+/) ?? [];
  return {
    enabled: true,
    interval,
    intervalLabel: interval ? formatInterval(interval) : undefined,
    command: cmd?.[1],
    logPath: args.includes('--managed-log') ? LOG_PATH : cmd?.[2],
    ...scheduleMode(args),
  };
}

function scheduleMode(args: string[]): Pick<ScheduleStatus, 'includeToday' | 'managedMode'> {
  const index = args.indexOf('--scheduled');
  const mode = index < 0 ? undefined : args[index + 1];
  if (mode === 'live' || mode === 'closed') return { includeToday: mode === 'live', managedMode: mode };
  if (args.some(arg => arg === '--today' || arg === '--lookback' || arg.startsWith('--lookback='))) return { includeToday: true };
  if (args.includes('--yesterday')) return { includeToday: false };
  return {};
}

async function writeCrontab(content: string): Promise<void> {
  const temp = await mkdtemp(join(tmpdir(), 'aiusage-cron-'));
  const tmpFile = join(temp, 'crontab');
  try {
    await writeFile(tmpFile, content, 'utf-8');
    await execFileAsync('crontab', [tmpFile]);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

function secondsToCron(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `*/${minutes} * * * *`;
  if (minutes === 60) return '0 * * * *';
  const hours = Math.round(seconds / 3600);
  if (hours < 24) return `0 */${hours} * * *`;
  return '10 0 * * *';
}

function cronToSeconds(cronLine: string): number | undefined {
  const parts = cronLine.trim().split(/\s+/);
  if (parts.length < 5) return undefined;
  const [minute, hour] = parts;
  if (minute === '0' && hour === '*') return 3600;
  const minMatch = minute.match(/^\*\/(\d+)$/);
  if (minMatch) return parseInt(minMatch[1], 10) * 60;
  const hourMatch = hour.match(/^\*\/(\d+)$/);
  if (hourMatch && minute === '0') return parseInt(hourMatch[1], 10) * 3600;
  if (minute === '10' && hour === '0') return 86400;
  return undefined;
}

function shellQuote(value: string): string {
  if (/[\r\n]/.test(value)) throw new Error('Invalid newline in scheduler path');
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function unescapeXml(value: string): string {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

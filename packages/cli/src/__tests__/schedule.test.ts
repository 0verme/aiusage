import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCronLine, buildLaunchdPlist, parseCronStatus, parseInterval, parseLaunchdStatus, resolveCommandPaths } from '../schedule.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('schedule', () => {
  it.skipIf(process.platform === 'win32')('resolves volatile command shims to the stable package script', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aiusage-schedule-'));
    tempDirs.push(root);

    const stableScript = join(root, 'node_modules', '@aiusage', 'cli', 'dist', 'cli.js');
    await mkdir(dirname(stableScript), { recursive: true });
    await writeFile(stableScript, '#!/usr/bin/env node\n', 'utf-8');

    const shimPath = join(root, 'fnm_multishells', '1234', 'bin', 'aiusage');
    await mkdir(dirname(shimPath), { recursive: true });
    await symlink(stableScript, shimPath);

    const originalArgv = process.argv;
    process.argv = [originalArgv[0] ?? 'node', shimPath];
    try {
      const paths = resolveCommandPaths();
      await expect(realpath(paths.scriptPath)).resolves.toBe(await realpath(stableScript));
    } finally {
      process.argv = originalArgv;
    }
  });

  it('parses schedule intervals', () => {
    expect(parseInterval('5m')).toEqual({ seconds: 300, label: '5m' });
    expect(parseInterval('2h')).toEqual({ seconds: 7200, label: '2h' });
  });

  it('distinguishes legacy launchd and cron commands from managed modes without changing them', () => {
    const rendered = buildLaunchdPlist('/node', '/cli', 300, true);
    const old = rendered.replace(/<string>--scheduled<\/string>\s*<string>live<\/string>\s*<string>--managed-log<\/string>/, '<string>--today</string>');
    expect(parseLaunchdStatus(old)).toMatchObject({ enabled: true, includeToday: true, interval: 300 });
    expect(parseLaunchdStatus(old).managedMode).toBeUndefined();
    expect(parseLaunchdStatus(old.replace('--today', '--yesterday')).includeToday).toBe(false);
    expect(parseLaunchdStatus(old.replace('<string>--today</string>', '<string>--lookback</string><string>1</string>')).includeToday).toBe(true);
    const cron = '10 0 * * * /node /aiusage sync --yesterday >> /home/user/.aiusage/sync.log 2>&1 # aiusage-sync';
    expect(parseCronStatus(cron)).toMatchObject({ interval: 86400, includeToday: false, logPath: '/home/user/.aiusage/sync.log' });
    expect(parseCronStatus(cron).managedMode).toBeUndefined();
    expect(parseCronStatus('# ' + cron).enabled).toBe(false);
  });

  it('renders macOS paths as separate XML arguments and does not redirect to a rotated log', async () => {
    const plist = buildLaunchdPlist('/Library/Node & Tools/node', '/Users/Test User/用量 & 日志/cli.js', 3600, false);
    expect(plist).toContain('<string>/Users/Test User/用量 &amp; 日志/cli.js</string>');
    expect(plist).toMatch(/<key>ProcessType<\/key>\s*<string>Background<\/string>/);
    expect(plist).toMatch(/<key>LowPriorityIO<\/key>\s*<true\/>/);
    expect(plist).toMatch(/<key>Nice<\/key>\s*<integer>10<\/integer>/);
    expect(plist).not.toMatch(/StandardOutPath|StandardErrorPath/);
    const status = parseLaunchdStatus(plist);
    expect(status).toMatchObject({ intervalLabel: '1h', managedMode: 'closed', includeToday: false });
    expect(status.command).toContain('/Users/Test User/用量 & 日志/cli.js');
    if (process.platform === 'darwin') {
      const root = await mkdtemp(join(tmpdir(), 'aiusage plist '));
      tempDirs.push(root);
      const path = join(root, 'com.aiusage.sync.plist');
      await writeFile(path, plist);
      expect(execFileSync('/usr/bin/plutil', ['-lint', path], { encoding: 'utf8' })).toContain('OK');
    }
  });

  it('quotes cron paths and preserves the scheduled mode without shell log redirection', () => {
    const line = buildCronLine('/opt/node tools/bin/node', "/home/user's/百分号%/cli.js", 3600, true);
    expect(line).toContain(String.raw`0 * * * * '/opt/node tools/bin/node' '/home/user'\''s/百分号\%/cli.js' sync --scheduled live --managed-log`);
    expect(line).not.toContain('>>');
    expect(parseCronStatus(line)).toMatchObject({ interval: 3600, managedMode: 'live', includeToday: true });
    expect(parseCronStatus(buildCronLine('/node', '/cli', 86400, false)).managedMode).toBe('closed');
  });

  it('keeps Windows Exec paths and the quoted script argument separate, in closed mode', async () => {
    const xml = await readFile(new URL('../../../../docs/aiusage-daily-sync-task.xml', import.meta.url), 'utf8');
    expect(xml).toContain('encoding="UTF-8"');
    expect(xml).toContain(String.raw`<Command>C:\Program Files\nodejs\node.exe</Command>`);
    expect(xml).toContain(String.raw`<Arguments>"C:\AIUsage\packages\cli\dist\daily-sync.js" -- --scheduled closed --yesterday --managed-log</Arguments>`);
    expect(xml).toContain('<StartWhenAvailable>true</StartWhenAvailable>');
    expect(xml).toContain('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>');
  });
});

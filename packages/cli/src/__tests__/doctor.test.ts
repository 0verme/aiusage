import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const mockHomedir = vi.fn();

vi.mock('node:os', async () => {
  const actual = await vi.importActual<typeof import('node:os')>('node:os');
  return {
    ...actual,
    homedir: () => mockHomedir(),
  };
});

vi.mock('../config.js', () => ({
  readConfig: async () => ({ deviceId: 'dev-1', targets: [] }),
  getConfigPath: () => join(homeDir, 'config.json'),
}));

vi.mock('../api.js', () => ({
  fetchHealth: async () => ({ siteId: 'site-1' }),
}));

vi.mock('../schedule.js', () => ({
  getScheduleStatus: async () => ({ enabled: false }),
}));

let homeDir: string;

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), 'aiusage-doctor-'));
  mockHomedir.mockReturnValue(homeDir);
  vi.stubEnv('XDG_DATA_HOME', join(homeDir, '.local', 'share'));
  vi.stubEnv('XDG_CONFIG_HOME', join(homeDir, '.config'));
  vi.stubEnv('APPDATA', join(homeDir, 'AppData', 'Roaming'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', '');
  await writeFile(join(homeDir, 'config.json'), '{}');
});

afterEach(async () => {
  await rm(homeDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('runDoctor', () => {
  it('counts Claude session files across configured, named and Cowork roots without following interior symlinks', async () => {
    const custom = join(homeDir, 'configured');
    const desktop = process.platform === 'darwin' ? join(homeDir, 'Library', 'Application Support')
      : process.platform === 'win32' ? join(homeDir, 'AppData', 'Roaming') : join(homeDir, '.config');
    const cowork = join(desktop, 'Claude', 'local-agent-mode-sessions', 'org', 'session', '.claude');
    vi.stubEnv('CLAUDE_CONFIG_DIR', custom);
    for (const config of [join(homeDir, '.claude'), join(homeDir, '.claude-second'), custom, cowork]) {
      const project = join(config, 'projects', '-work', 'archive');
      await mkdir(project, { recursive: true });
      await writeFile(join(project, 'session.jsonl'), '{}');
      await writeFile(join(project, 'notes.txt'), '{}');
    }
    const defaultRoot = join(homeDir, '.claude');
    await symlink(defaultRoot, join(homeDir, '.claude-alias'), 'junction');
    await symlink(join(custom, 'projects', '-work'), join(defaultRoot, 'projects', '-linked'), 'junction');
    await writeFile(join(defaultRoot, 'projects', 'not-a-project.jsonl'), '{}');

    const { runDoctor } = await import('../doctor.js');
    expect(await runDoctor('en')).toContainEqual({
      group: 'Tools', name: 'Claude Code', status: 'ok', message: '4 session files found',
    });
  });

  it('checks for Cursor local state data', async () => {
    await mkdir(join(homeDir, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage'), { recursive: true });
    await writeFile(
      join(homeDir, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb'),
      'sqlite-placeholder',
    );

    const { runDoctor } = await import('../doctor.js');
    const checks = await runDoctor('en');

    expect(checks).toContainEqual(
      expect.objectContaining({
        group: 'Tools',
        name: 'Cursor',
        status: 'ok',
        message: '1 session found',
      }),
    );
  });

  it('detects Kimi Code sessions from the new data directory', async () => {
    const sessionDir = join(
      homeDir,
      '.kimi-code',
      'sessions',
      'wd_aiusage_123456789abc',
      'session-1',
      'agents',
      'main',
    );
    await mkdir(sessionDir, { recursive: true });
    await writeFile(join(sessionDir, 'wire.jsonl'), '{}\n');

    const { runDoctor } = await import('../doctor.js');
    const checks = await runDoctor('en');

    expect(checks).toContainEqual(
      expect.objectContaining({
        group: 'Tools',
        name: 'Kimi Code',
        status: 'ok',
        message: '1 session found',
      }),
    );
  });

  it('detects OpenCode channel databases', async () => {
    const dataDir = join(homeDir, '.local', 'share', 'opencode');
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, 'opencode-next.db'), '');

    const { runDoctor } = await import('../doctor.js');
    const checks = await runDoctor('en');

    expect(checks).toContainEqual(
      expect.objectContaining({
        group: 'Tools',
        name: 'OpenCode',
        status: 'ok',
        message: '1 database(s), 0 legacy message(s) found',
      }),
    );
  });
});

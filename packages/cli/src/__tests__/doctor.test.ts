import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  await writeFile(join(homeDir, 'config.json'), '{}');
});

afterEach(async () => {
  await rm(homeDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('runDoctor', () => {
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

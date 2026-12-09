import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findClaudeSessionFiles, getClaudeProjectDirs } from '../claude-paths.js';

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aiusage-claude-paths-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function projects(root: string) {
  const path = join(root, 'projects');
  await mkdir(path, { recursive: true });
  return path;
}

describe('getClaudeProjectDirs', () => {
  it('combines configured, default and immediate named profiles, resolving only valid roots', async () => {
    const custom = join(home, 'configured');
    const defaults = await projects(join(home, '.claude'));
    const legacy = await projects(join(home, '.config', 'claude'));
    const named = await projects(join(home, '.claude-office'));
    const customProjects = await projects(custom);
    await projects(join(home, 'nested', '.claude-ignore'));
    await writeFile(join(home, '.claude-file'), 'not a directory');
    await mkdir(join(home, '.claude-bogus'));
    await writeFile(join(home, '.claude-bogus', 'projects'), 'not a directory');
    await symlink(join(home, '.claude'), join(home, '.claude-alias'), 'junction');
    await symlink(join(home, 'nonexistent'), join(home, '.claude-dangling'), 'junction');

    expect(await getClaudeProjectDirs({
      homeDir: home, env: {}, configDirEnv: ` ${custom}, ${join(home, '.claude-alias')}, ${custom}, ${join(home, 'absent')} `,
    })).toEqual([customProjects, join(home, '.claude-alias', 'projects'), legacy, named]);
    expect(await getClaudeProjectDirs({ homeDir: home, env: {} })).toEqual([legacy, defaults, named]);
  });

  it('preserves explicit and configured-project override semantics without falling back on invalid paths', async () => {
    await projects(join(home, '.claude'));
    const explicit = await projects(join(home, 'fixture'));
    const copy = join(home, 'fixture-link');
    await symlink(explicit, copy, 'junction');
    const options = { homeDir: home, env: {}, configuredProjectsDirs: [explicit, copy] };
    expect(await getClaudeProjectDirs(options)).toEqual([explicit]);
    expect(await getClaudeProjectDirs({ ...options, explicitProjectsDir: copy })).toEqual([copy]);
    expect(await getClaudeProjectDirs({ ...options, explicitProjectsDir: join(home, 'missing') })).toEqual([]);
  });

  it.each(['darwin', 'linux', 'win32'] as const)('bounds Cowork discovery on %s without scanning workspace payloads', async platform => {
    const env = { APPDATA: join(home, 'roaming'), XDG_CONFIG_HOME: join(home, 'xdg') };
    const desktop = platform === 'darwin' ? join(home, 'Library', 'Application Support')
      : platform === 'win32' ? env.APPDATA : env.XDG_CONFIG_HOME;
    const root = join(desktop, 'Claude', 'local-agent-mode-sessions');
    const atDepthEight = await projects(join(root, 'org', ...Array(7).fill('allowed'), '.claude'));
    const valid = await projects(join(root, 'team', 'local', '.claude'));
    await projects(join(root, 'team', 'local', 'workspace', '.claude'));
    await projects(join(root, 'team', 'skills', '.claude'));
    await projects(join(root, 'team', 'mnt', 'workspace', '.claude'));
    await projects(join(root, 'remote', ...Array(8).fill('too-deep'), '.claude'));
    const outside = join(home, 'outside');
    await projects(join(outside, '.claude'));
    await symlink(outside, join(root, 'symlinked-session'), 'junction');
    await mkdir(join(root, 'invalid', '.claude'), { recursive: true });
    await writeFile(join(root, 'invalid', '.claude', 'projects'), 'not a directory');
    const belowInvalid = await projects(join(root, 'invalid', 'real-session', '.claude'));

    expect(await getClaudeProjectDirs({ homeDir: home, platform, env })).toEqual([belowInvalid, atDepthEight, valid]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('skips an unreadable root and an unreadable subtree without dropping readable siblings', async () => {
    const invalid = await projects(join(home, '.claude-private'));
    const valid = await projects(join(home, '.claude'));
    const readable = join(valid, 'project', 'archive');
    const hidden = join(valid, 'project', 'private');
    await mkdir(readable, { recursive: true });
    await mkdir(hidden, { recursive: true });
    await writeFile(join(hidden, 'hidden.jsonl'), '{}');
    await writeFile(join(readable, 'session.jsonl'), '{}');
    await chmod(invalid, 0);
    await chmod(hidden, 0);
    try {
      const dirs = await getClaudeProjectDirs({ homeDir: home, env: {} });
      expect(dirs).toEqual([valid]);
      const files = [];
      for await (const { filePath } of findClaudeSessionFiles(dirs)) files.push(filePath);
      expect(files).toEqual([join(readable, 'session.jsonl')]);
    } finally {
      await chmod(invalid, 0o700);
      await chmod(hidden, 0o700);
    }
  });
});

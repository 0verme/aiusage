import { constants } from 'node:fs';
import { access, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MAX_COWORK_DISCOVERY_DEPTH = 8;
const COWORK_NON_SESSION_DIRS = new Set(['rpm', 'skills', 'mnt', 'uploads', 'outputs', 'node_modules']);

export interface ClaudeProjectDirOptions {
  /** Already-resolved projects directories; explicit arguments override autodiscovery. */
  explicitProjectsDir?: string;
  configuredProjectsDirs?: readonly string[];
  homeDir?: string;
  configDirEnv?: string;
  /** Keep callers that process message content on the original configured/default roots. */
  discoverExtraProfiles?: boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

export async function getClaudeProjectDirs(options: ClaudeProjectDirOptions = {}): Promise<string[]> {
  const candidates = options.explicitProjectsDir ? [options.explicitProjectsDir]
    : options.configuredProjectsDirs?.length ? [...options.configuredProjectsDirs]
      : await discoverProjectCandidates(options);

  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const candidate of candidates) {
    if (!candidate.trim()) continue;
    try {
      const canonical = await realpath(candidate);
      if (seen.has(canonical) || !(await stat(canonical)).isDirectory()) continue;
      await access(canonical, constants.R_OK | constants.X_OK);
      seen.add(canonical);
      // Retain the first logical path for project attribution and its config's settings.json.
      dirs.push(candidate);
    } catch {
      // Missing, non-directory, dangling and inaccessible roots do not block other profiles.
    }
  }
  return dirs;
}

async function discoverProjectCandidates(options: ClaudeProjectDirOptions): Promise<string[]> {
  const home = options.homeDir ?? homedir();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  // CLAUDE_CONFIG_DIR is additive, in explicit order before default and named profiles.
  const candidates = (options.configDirEnv ?? env.CLAUDE_CONFIG_DIR ?? '')
    .split(',').map(path => path.trim()).filter(Boolean).map(root => join(root, 'projects'));
  candidates.push(join(home, '.config', 'claude', 'projects'), join(home, '.claude', 'projects'));
  if (options.discoverExtraProfiles === false) return candidates;
  for (const entry of await readDirs(home)) {
    if (/^\.claude-.+/.test(entry.name) && (entry.isDirectory() || entry.isSymbolicLink())) {
      candidates.push(join(home, entry.name, 'projects'));
    }
  }

  const desktop = platform === 'darwin' ? join(home, 'Library', 'Application Support')
    : platform === 'win32' ? (env.APPDATA?.trim() || join(home, 'AppData', 'Roaming'))
      : (env.XDG_CONFIG_HOME?.trim() || join(home, '.config'));
  await discoverCoworkProjects(join(desktop, 'Claude', 'local-agent-mode-sessions'), 0, candidates);
  return candidates;
}

async function discoverCoworkProjects(dir: string, depth: number, candidates: string[]): Promise<void> {
  const entries = await readDirs(dir);
  if (entries.some(entry => entry.name === '.claude' && entry.isDirectory())) {
    const config = join(dir, '.claude');
    if ((await readDirs(config)).some(entry => entry.name === 'projects' && entry.isDirectory())) {
      candidates.push(join(config, 'projects'));
      return; // Don't descend into the rest of a recognized session's workspace.
    }
  }
  if (depth >= MAX_COWORK_DISCOVERY_DEPTH) return;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || COWORK_NON_SESSION_DIRS.has(entry.name)) continue;
    await discoverCoworkProjects(join(dir, entry.name), depth + 1, candidates);
  }
}

export interface ClaudeSessionFile {
  projectsDir: string;
  projectDir: string;
  filePath: string;
}

/** Discover regular session JSONL files only below project directories, including nested archives.
 * Inside a selected projects root, never follow file or directory symlinks. No mtime filter.
 */
export async function* findClaudeSessionFiles(projectsDirs: readonly string[]): AsyncGenerator<ClaudeSessionFile> {
  for (const projectsDir of projectsDirs) {
    for (const project of await readDirs(projectsDir)) {
      if (!project.isDirectory()) continue;
      const projectDir = join(projectsDir, project.name);
      const pending = [projectDir];
      while (pending.length) {
        const dir = pending.pop()!;
        for (const entry of await readDirs(dir)) {
          const filePath = join(dir, entry.name);
          if (entry.isDirectory()) pending.push(filePath);
          else if (entry.isFile() && entry.name.endsWith('.jsonl')) yield { projectsDir, projectDir, filePath };
        }
      }
    }
  }
}

async function readDirs(dir: string) {
  try {
    return (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    // A missing or unreadable subtree is not a reason to drop its siblings.
    return [];
  }
}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildActivityReport } from '../activity.js';
import { scanMemorySessions } from '../memory-sessions.js';
import { scanClaudeDates } from '../scanners/claude.js';
import { dateKey } from '../scanners/utils.js';

const timestamp = '2026-06-24T12:00:00.000Z';
const dates = [dateKey(new Date(timestamp))];
const project = '-tmp-example';
let root: string;
let projects: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'aiusage-activity-claude-'));
  projects = join(root, '.claude', 'projects');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const prompt = (content: unknown, metadata: Record<string, unknown> = {}) => ({
  type: 'user', timestamp, sessionId: 'session', cwd: '/tmp/example',
  message: { role: 'user', content }, ...metadata,
});

const queued = (kind: string, source_uuid?: string) => ({
  type: 'attachment', timestamp, sessionId: 'session',
  attachment: { type: 'queued_command', origin: { kind }, prompt: '排队发送', source_uuid },
});

async function jsonl(file: string, records: unknown[]) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, records.map(record => JSON.stringify(record)).join('\n'));
}

function activity(claudeProjectsDirs: string[] | undefined = [projects]) {
  return buildActivityReport('today', {
    dates, claudeProjectsDirs, codexDir: join(root, 'no-codex'), piDir: join(root, 'no-pi'),
  });
}

async function count(record: unknown, relativeFile = 'session.jsonl') {
  await jsonl(join(projects, project, relativeFile), [record]);
  const report = await activity();
  expect(report.daily[0]?.userMessageCount).toBe(report.totals.userMessageCount);
  return report.totals.userMessageCount;
}

const human = { kind: 'human' };
const summary = 'This session is being continued from a previous conversation that ran out of context.\n\nSummary: earlier turn';

describe('Claude human activity', () => {
  it.each([
    ['plain text', prompt('请检查这一段')],
    ['text and a reminder block', prompt([{ type: 'text', text: '看看附件' }, { type: 'text', text: '<system-reminder>context</system-reminder>' }])],
    ['literal XML', prompt('<example>请帮我审查这段 XML</example>')],
    ['literal caveat', prompt('Caveat: please review this paragraph')],
    ['literal tool-result syntax', prompt('How does <tool_result> work?', { toolUseResult: null, sourceToolUseID: '' })],
    ['false tool-result sentinel', prompt('Human follow-up', { toolUseResult: false })],
    ['a sidechain flag alone', prompt('Human follow-up', { isSidechain: true })],
    ['an explicit human in a sidechain', prompt('Human follow-up', { isSidechain: true, agentId: 'a', origin: human })],
    ['a compact flag alone', prompt('Human follow-up', { isCompactSummary: true })],
    ['quoted continuation text', prompt(summary, { origin: human })],
    ['a visibility flag alone', prompt('Human follow-up', { isVisibleInTranscriptOnly: true })],
    ['a hidden human turn', prompt('Human follow-up', { isVisibleInTranscriptOnly: true, isSidechain: true, origin: human })],
    ['an SDK relay with human provenance', prompt('Human follow-up', { promptSource: 'sdk', origin: human })],
    ['SDK source alone is ambiguous', prompt('Human follow-up', { promptSource: 'sdk' })],
    ['unknown future origin', prompt('Human follow-up', { origin: { kind: 'future' } })],
    ['human attachment-only turn', prompt([{ type: 'image' }])],
    ['human queued turn', queued('human')],
  ])('keeps %s', async (_label, record) => {
    expect(await count(record)).toBe(1);
  });

  it.each([
    ['reminder envelope', prompt('<system-reminder>injected</system-reminder>')],
    ['task notification envelope', prompt('<task-notification>done</task-notification>')],
    ['scheduled task envelope with human transport', prompt('<scheduled-task name="daily">automated run</scheduled-task>', { origin: human })],
    ['local command output envelope', prompt('<local-command-stdout>output</local-command-stdout>')],
    ['system source', prompt('injected', { promptSource: 'system' })],
    ['known machine provenance', prompt('injected', { origin: { kind: 'task-notification' } })],
    ['legacy meta context', prompt('Base directory for this skill: /tmp/example', { isMeta: true })],
    ['tool result with explanatory text', prompt([{ type: 'tool_result', content: 'result' }, { type: 'text', text: 'next step' }])],
    ['legacy tool result payload', prompt('stdout', { toolUseResult: { stdout: 'result' }, origin: human })],
    ['legacy tool source reference', prompt('stdout', { sourceToolAssistantUUID: 'assistant' })],
    ['sidechain seed with agent id', prompt('delegate task', { isSidechain: true, agentId: 'a' })],
    ['compaction summary', prompt(summary, { isCompactSummary: true })],
    ['hidden context restoration', prompt(summary, { isVisibleInTranscriptOnly: true })],
    ['hidden sidechain context', prompt('copied agent context', { isVisibleInTranscriptOnly: true, isSidechain: true })],
    ['machine queued turn', queued('task-notification')],
    ['empty prompt', prompt([{ type: 'text', text: '\t ' }])],
    ['a non-message line with user-shaped content', prompt('not a prompt', { type: 'system' })],
  ])('excludes %s', async (_label, record) => {
    expect(await count(record)).toBe(0);
  });

  it('uses subagent location only with corroborating metadata', async () => {
    const file = 'session/subagents/agent-a.jsonl';
    expect(await count(prompt('automatic seed', { isSidechain: true }), file)).toBe(0);
    expect(await count(prompt('human input without a sidechain flag'), file)).toBe(1);
  });

  it('dedupes identified mirrors, but preserves repeated and independent prompts', async () => {
    const profile = join(root, '.claude-work', 'projects');
    const archive = join(profile, project, 'archive', '2020', 'renamed.jsonl');
    const original = prompt('repeat', { uuid: 'same' });
    const mirror = prompt('repeat', { uuid: 'same', cwd: '/tmp/wrong-mirror-project' });
    await jsonl(join(projects, project, 'session.jsonl'), [
      original, prompt('repeat', { uuid: 'next' }), prompt('repeat'), prompt('repeat'),
      prompt('排队发送', { uuid: 'from-queue' }),
    ]);
    await jsonl(archive, [mirror, queued('human', 'from-queue'), prompt('repeat', { uuid: 'same', sessionId: 'other' })]);
    await utimes(archive, new Date('2020-01-01'), new Date('2020-01-01'));
    // Use the root alias only on platforms where creating directory symlinks is allowed in CI.
    const dirs = [profile, projects];
    if (process.platform !== 'win32') {
      const alias = join(root, 'projects-alias');
      await symlink(projects, alias, 'dir');
      await symlink(archive, join(projects, project, 'linked.jsonl'));
      dirs.push(alias);
    }
    const report = await activity(dirs);
    expect(report.totals).toMatchObject({ filesScanned: 2, sessionsScanned: 2, userMessageCount: 6 });
    expect(report.items.filter(item => item.kind === 'user_message')).toMatchObject([{ project: '/tmp/example', count: 6 }]);
  });

  it('retains unresolved file-local identities and separate local usage dates', async () => {
    const noSession = prompt('hello', { uuid: 'same', sessionId: undefined });
    const nextDay = '2026-06-25T12:00:00.000Z';
    await jsonl(join(projects, project, 'one.jsonl'), [noSession, prompt('hello', { uuid: 'day' })]);
    await jsonl(join(projects, project, 'two.jsonl'), [noSession, prompt('hello', { uuid: 'day', timestamp: nextDay })]);
    const report = await buildActivityReport('7d', {
      dates: [...dates, dateKey(new Date(nextDay))], claudeProjectsDirs: [projects],
      codexDir: join(root, 'no-codex'), piDir: join(root, 'no-pi'),
    });
    expect(report.daily.map(day => day.userMessageCount)).toEqual([3, 1]);
  });

  it('counts usage even when a turn is excluded from interaction metrics', async () => {
    await jsonl(join(projects, project, 'session.jsonl'), [
      prompt('<task-notification>completed</task-notification>'),
      { type: 'assistant', timestamp, sessionId: 'session', requestId: 'req', costUSD: 0.012, message: {
        role: 'assistant', id: 'msg', model: 'claude-sonnet-4-5',
        usage: { input_tokens: 500, output_tokens: 50, cache_read_input_tokens: 100 },
        content: [{ type: 'tool_use', id: 'tool', name: 'Read' }],
      } },
    ]);
    const report = await activity();
    expect(report.totals).toMatchObject({ userMessageCount: 0, sessionsScanned: 1, exactCount: 1 });
    expect((await scanClaudeDates(dates, projects)).get(dates[0])).toMatchObject([{
      inputTokens: 500, outputTokens: 50, cachedInputTokens: 100, eventCount: 1, sessionCount: 1, costUSD: 0.012,
    }]);
  });

  it('discovers alternate profiles without widening Work Memory sources or changing its parser', async () => {
    // os.homedir uses a different env var on Windows.
    vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', root);
    vi.stubEnv('CLAUDE_CONFIG_DIR', '');
    const profile = join(root, '.claude-work', 'projects');
    await jsonl(join(projects, project, 'session.jsonl'), [
      prompt('human input', { uuid: 'human' }),
      prompt(summary, { uuid: 'summary', isCompactSummary: true }),
      prompt('<system-reminder>restored</system-reminder>', { uuid: 'context' }),
    ]);
    await jsonl(join(profile, project, 'archive', 'extra.jsonl'), [prompt('alternate profile', { uuid: 'extra', sessionId: 'extra' })]);
    const opts = { dates, codexDir: join(root, 'no-codex'), piDir: join(root, 'no-pi') };
    const memory = await scanMemorySessions(opts);
    const report = await buildActivityReport('today', opts);
    expect(report.totals).toMatchObject({ filesScanned: 2, userMessageCount: 2 });
    expect(memory).toHaveLength(1);
    expect(memory[0].messages.map(message => message.text)).toEqual([
      'human input', summary, '<system-reminder>restored</system-reminder>',
    ]);
  });
});

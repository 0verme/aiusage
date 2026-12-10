import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { resolveModelRoute, type IngestBreakdown, type ModelRoute } from '@aiusage/shared';
import { runWithConcurrency, type ProjectFields } from './utils.js';
import { findClaudeSessionFiles, getClaudeProjectDirs, type ClaudeSessionFile } from './claude-paths.js';
import { claudeUsageGroup, resolveClaudeUsage, sessionKey, type ClaudeUsageRecord, type ClaudeUsageSnapshot } from './claude-usage.js';

const FILE_CONCURRENCY = 16;
const MAX_LINE_BYTES = 64 * 1024 * 1024; // 64 MB

interface ClaudeRecord {
  timestamp?: string;
  requestId?: string;
  uuid?: string;
  sessionId?: string;
  isSidechain?: boolean;
  cwd?: string;
  costUSD?: number;
  providerId?: string;
  provider_id?: string;
  provider?: string;
  message?: {
    id?: string;
    model?: string;
    providerId?: string;
    provider_id?: string;
    provider?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_creation?: {
        ephemeral_5m_input_tokens?: number;
        ephemeral_1h_input_tokens?: number;
      };
      speed?: 'standard' | 'fast';
    };
  };
}

async function readEndpointProvider(projectsDir: string): Promise<string> {
  try {
    const raw = await readFile(join(projectsDir, '..', 'settings.json'), 'utf-8');
    const settings = JSON.parse(raw) as { env?: { ANTHROPIC_BASE_URL?: string } };
    return providerFromBaseUrl(settings.env?.ANTHROPIC_BASE_URL ?? process.env.ANTHROPIC_BASE_URL) ?? 'anthropic';
  } catch {
    return providerFromBaseUrl(process.env.ANTHROPIC_BASE_URL) ?? 'anthropic';
  }
}

function providerFromBaseUrl(value?: string): string | undefined {
  if (!value) return undefined;
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    if (!hostname || hostname === 'localhost' || /^\d+(?:\.\d+){3}$/.test(hostname)) return 'custom';
    const knownProviders = [
      'anthropic', 'openai', 'google', 'deepseek', 'moonshot', 'alibaba',
      'zhipu', 'github', 'sourcegraph', 'xai', 'openrouter', 'siliconflow',
    ];
    const known = knownProviders.find(provider => hostname.split('.').includes(provider));
    if (known) return known;
    const labels = hostname.split('.').filter(Boolean);
    return labels.length >= 2 ? labels[labels.length - 2] : labels[0] || 'custom';
  } catch {
    return 'custom';
  }
}

export async function scanClaude(
  targetDate: string,
  claudeDir?: string,
  projectAliases?: Record<string, string>,
): Promise<IngestBreakdown[]> {
  const groupedByDate = await scanClaudeDates([targetDate], claudeDir, projectAliases);
  return groupedByDate.get(targetDate) ?? [];
}

export async function scanClaudeDates(
  targetDates: string[],
  claudeDir?: string,
  projectAliases?: Record<string, string>,
): Promise<Map<string, IngestBreakdown[]>> {
  const days = new Map<string, Map<string, { breakdown: IngestBreakdown; sessions: Set<string> }>>();
  for (const day of targetDates) days.set(day, new Map());
  if (!days.size) return new Map();

  const sources = await getClaudeProjectDirs({ explicitProjectsDir: claudeDir });
  const profiles = new Map<string, { provider: string; order: number }>();
  const files: ClaudeSessionFile[] = [];
  for await (const file of findClaudeSessionFiles(sources)) {
    files.push(file);
    if (!profiles.has(file.projectsDir)) {
      profiles.set(file.projectsDir, { provider: await readEndpointProvider(file.projectsDir), order: profiles.size });
    }
  }

  const messages = new Map<string, ClaudeUsageRecord[]>();
  const targetDateSet = new Set(days.keys());
  await runWithConcurrency(files, FILE_CONCURRENCY, async (file) => {
    await processJsonlFile(file, profiles.get(file.projectsDir)!, projectAliases, targetDateSet, (record, messageId) => {
      if (!messageId) {
        aggregate(record, record.snapshot, sessionKey(record));
        return;
      }
      const key = claudeUsageGroup(record, messageId);
      const versions = messages.get(key);
      if (versions) versions.push(record);
      else messages.set(key, [record]);
    });
  });
  for (const versions of messages.values()) {
    for (const { record, snapshot, sessionKey } of resolveClaudeUsage(versions)) aggregate(record, snapshot, sessionKey);
  }

  return new Map([...days].map(([date, groups]) => [date, [...groups.values()].map(({ breakdown, sessions }) => ({
    ...breakdown, sessionCount: sessions.size,
  }))]));

  function aggregate(record: ClaudeUsageRecord, snapshot: ClaudeUsageSnapshot, sessionKey: string) {
    const { usageDate, provider, rawModel, model, fields } = record;
    const groups = days.get(usageDate)!;
    const key = JSON.stringify([provider, rawModel, model, fields.project]);
    let group = groups.get(key);
    if (!group) {
      group = {
        sessions: new Set(),
        breakdown: {
          provider, product: 'claude-code', channel: 'cli', model,
          // Keep model identity and client cost provenance separate from the pricing key.
          rawModel, pricingModelKey: model,
          ...fields,
          eventCount: 0, inputTokens: 0, cachedInputTokens: 0,
          cacheWriteTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0,
          outputTokens: 0, reasoningOutputTokens: 0, costUSD: 0, costSource: 'client_estimate',
        },
      };
      groups.set(key, group);
    }
    group.sessions.add(sessionKey);
    const b = group.breakdown;
    b.eventCount++;
    b.inputTokens += snapshot.input;
    b.cachedInputTokens += snapshot.cached;
    b.cacheWriteTokens += snapshot.cacheWrite;
    b.cacheWrite5mTokens = (b.cacheWrite5mTokens ?? 0) + snapshot.cache5m;
    b.cacheWrite1hTokens = (b.cacheWrite1hTokens ?? 0) + snapshot.cache1h;
    b.outputTokens += snapshot.output;
    b.costUSD = (b.costUSD ?? 0) + snapshot.costUSD;
  }
}

/** Stream JSONL, keeping only the accounting metadata for the requested days. */
async function processJsonlFile(
  { filePath, projectDir }: ClaudeSessionFile,
  profile: { provider: string; order: number },
  aliases: Record<string, string> | undefined,
  targetDates: ReadonlySet<string>,
  accept: (record: ClaudeUsageRecord, messageId: string | undefined) => void,
): Promise<void> {
  const fileName = basename(filePath, '.jsonl');
  const parts = relative(projectDir, filePath).split(sep);
  const subagentIndex = parts.lastIndexOf('subagents');
  const inSubagents = subagentIndex > 0;
  // parent.jsonl and parent/subagents/agent.jsonl share a file owner.
  const ownerPath = inSubagents ? join(projectDir, ...parts.slice(0, subagentIndex)) : filePath.slice(0, -'.jsonl'.length);
  const fallbackFields = resolveProject(projectDir, aliases);
  const input = createReadStream(filePath, { encoding: 'utf-8' });
  try {
    const rl = createInterface({ input, crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line || Buffer.byteLength(line) > MAX_LINE_BYTES) continue;
      let record: ClaudeRecord | null;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = parseTimestamp(record?.timestamp);
      if (!record || !ts) continue;
      const usageDate = toDateKey(ts);
      if (!targetDates.has(usageDate)) continue;
      const message = record.message;
      if (!message?.usage) continue;
      const rawModel = typeof message.model === 'string' ? message.model : 'unknown';
      if (rawModel === '<synthetic>') continue;

      const usage = message.usage;
      const route = resolveModelRoute(rawModel);
      // Decorate the wire key with request-level Fast without discarding any
      // snapshot, namespace or capacity selector already present in the log.
      const key = rawModel.trim() || 'unknown';
      const model = usage.speed === 'fast' && route.qualifiers.serviceSelector !== 'fast' ? `${key}-fast` : key;
      const provider = resolveClaudeProvider(record, route, profile.provider);
      const isSidechain = inSubagents || record.isSidechain === true;
      const cwd = nonEmptyString(record.cwd);
      const sessionId = nonEmptyString(record.sessionId);
      const requestId = nonEmptyString(record.requestId);
      const cacheCreation = usage.cache_creation;
      let cache5m = clampToken(cacheCreation?.ephemeral_5m_input_tokens);
      const cache1h = clampToken(cacheCreation?.ephemeral_1h_input_tokens);
      const cacheSplit = cache5m + cache1h > 0;
      const cacheWrite = clampToken(usage.cache_creation_input_tokens) || cache5m + cache1h;
      if (!cacheSplit) cache5m = cacheWrite;

      accept({
        usageDate, time: ts.getTime(), uuid: nonEmptyString(record.uuid), sessionId, requestId,
        fileOwner: ownerPath, filePath, sourceOrder: profile.order, isSidechain,
        // Prefer the parent transcript over a sidechain or renamed mirror.
        // Resolve ties independently of I/O order.
        rank: (isSidechain ? 8 : fileName === sessionId ? 0 : 4)
          + (cwd ? 0 : 2) + (requestId ? 0 : 1),
        rawModel, model, provider, fields: cwd ? resolveProject(cwd, aliases) : fallbackFields,
        snapshot: {
          input: clampToken(usage.input_tokens), cached: clampToken(usage.cache_read_input_tokens),
          cacheWrite, cache5m, cache1h, cacheSplit,
          output: clampToken(usage.output_tokens), costUSD: clampToken(record.costUSD),
        },
      }, nonEmptyString(message.id));
    }
  } catch {
    // The file may have been moved or made unreadable during the scan.
  } finally {
    input.destroy();
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function clampToken(value: number | undefined): number {
  return Math.max(Number.isFinite(value) ? value! : 0, 0);
}

function resolveClaudeProvider(record: ClaudeRecord, route: ModelRoute, fallbackProvider: string): string {
  const explicit = nonEmptyString(
    record.message?.providerId
    ?? record.message?.provider_id
    ?? record.message?.provider
    ?? record.providerId
    ?? record.provider_id
    ?? record.provider,
  )?.trim().toLowerCase();
  if (explicit && explicit !== 'anthropic') return explicit;
  // Configured endpoints outrank a family hint. Some compatibility endpoints
  // hardcode `anthropic` in the transcript even when billing elsewhere.
  if (fallbackProvider !== 'anthropic' && fallbackProvider !== 'unknown') return fallbackProvider;
  if (route.route) return route.route.prefix;
  if (route.namespace) return route.namespace.prefix;
  if (route.sourcePrefix) return route.sourcePrefix.toLowerCase();
  return route.vendor ?? fallbackProvider;
}

function parseTimestamp(value?: string): Date | null {
  if (typeof value !== 'string' || !value) return null;
  const date = new Date(value);
  return isNaN(date.getTime()) ? null : date;
}

function toDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function resolveProject(rawPath: string, aliases?: Record<string, string>): ProjectFields {
  const parts = rawPath.split(/[\\/]/).filter(Boolean);
  const project = parts[parts.length - 1] || 'unknown';
  const alias = aliases?.[rawPath] ?? aliases?.[project];
  return { project: rawPath, projectDisplay: project, projectAlias: alias };
}

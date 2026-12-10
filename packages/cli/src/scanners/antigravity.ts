import { createHash } from 'node:crypto';
import { readdir, realpath, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { IngestBreakdown } from '@aiusage/shared';
import { accumulate, dateKey, finalize, inferProviderFromModel, initDateMap, parseTs, resolveProjectFields, scannerModelFields } from './utils.js';
import { deduplicateAntigravityUsage, isConcreteAntigravityModel, readAntigravityConversation, rememberAntigravityModel, type AntigravityUsage } from './antigravity-db.js';
export { parseGeneration, ANTIGRAVITY_MODEL_IDS } from './antigravity-db.js';

function missing(error: unknown) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
async function entries(dir: string) {
  try { return await readdir(dir, { withFileTypes: true }); }
  catch (error) { if (missing(error)) return []; throw error; }
}

export async function discoverAntigravityRoots(baseDir?: string, homeDir = homedir(), env = process.env) {
  if (baseDir) return [baseDir];
  const configured = env.ANTIGRAVITY_DATA_DIR?.split(',').map(v => v.trim()).filter(Boolean);
  const roots = configured?.length ? [...configured] : [
    ...['antigravity', 'antigravity-cli', 'antigravity-ide', 'antigravity-backup'].map(name => join(homeDir, '.gemini', name)),
    join(homeDir, '.config', 'antigravity'),
  ];
  const providers = join(homeDir, '.t3', 'userdata', 'providers', 'antigravity');
  for (const entry of await entries(providers)) {
    if (entry.isDirectory() || entry.isSymbolicLink()) roots.push(join(providers, entry.name, 'antigravity-acp'));
  }
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const root of roots.sort()) {
    const path = await realpath(root).catch(error => {
      if (missing(error) && !configured?.includes(root)) return root;
      throw error;
    });
    if (!seen.has(path)) unique.push(root);
    seen.add(path);
  }
  return unique;
}

type Channel = 'cli' | 'ide';
async function readData(baseDir?: string) {
  const records: AntigravityUsage[] = [];
  const contexts = new Map<string, { session: string; project: string; channel: Channel }>();
  const legacy = new Map<string, { timestamp: Date; channel: Channel }>();
  const withUsage = new Set<string>();
  const learned = new Map<number, string | null>();
  const sources: string[] = [];
  const source = (path: string) => sources.push(createHash('sha256').update(path).digest('hex'));
  for (const root of await discoverAntigravityRoots(baseDir)) {
    const channel = /antigravity-(?:cli|acp)[\\/]*$/.test(root) ? 'cli' : 'ide';
    const dir = join(root, 'conversations');
    const files = (await entries(dir)).filter(e => e.name.endsWith('.db')).map(e => e.name).sort();
    for (const file of files) {
      const db = await readAntigravityConversation(join(dir, file)); // never skip a failed or vanished DB
      for (const [id, model] of db.learnedModels ?? []) rememberAntigravityModel(learned, id, model);
      source(join(dir, file));
      if (db.records.length) withUsage.add(db.sessionId);
      for (const r of db.records) {
        const fallbackId = `${root}:${r.fallbackId}`;
        contexts.set(fallbackId, { session: db.sessionId, project: db.project, channel });
        records.push({ ...r, fallbackId });
      }
    }
    for (const [sub, name] of [['brain', 'task.md.metadata.json'], ['browser_recordings', 'metadata.json']]) {
      for (const e of await entries(join(root, sub))) {
        if (!e.isDirectory()) continue;
        const raw = await readFile(join(root, sub, e.name, name), 'utf8').catch(error => {
          if (missing(error)) return undefined;
          throw error;
        });
        if (raw === undefined) continue;
        const metadata = JSON.parse(raw);
        const timestamp = parseTs(sub === 'brain' ? metadata.updatedAt : metadata.highlights?.[0]?.start_time ?? metadata.highlights?.[0]?.end_time);
        if (!timestamp) continue;
        source(join(root, sub, e.name, name));
        const previous = legacy.get(e.name);
        if (!previous || timestamp < previous.timestamp) legacy.set(e.name, { timestamp, channel });
      }
    }
  }
  for (const id of withUsage) legacy.delete(id);
  for (const r of records) {
    const model = r.modelId && learned.get(r.modelId);
    if (model && !isConcreteAntigravityModel(r.model) && !r.model.startsWith('MODEL_PLACEHOLDER')) r.model = model;
  }
  return { records: deduplicateAntigravityUsage(records), contexts, legacy, sources: sources.sort() };
}

export async function discoverAntigravityDbDates(baseDir?: string) {
  const { records, legacy } = await readData(baseDir);
  return new Set([...records.map(r => dateKey(r.timestamp!)), ...[...legacy.values()].map(r => dateKey(r.timestamp))]);
}

/** Evidence is attached only during sync, never in local report output. */
export async function scanAntigravityDates(targetDates: string[], baseDir?: string, projectAliases?: Record<string, string>, evidence?: { sources: string[] }) {
  const grouped = initDateMap(new Set(targetDates));
  if (!grouped.size) return finalize(grouped);
  const data = await readData(baseDir);
  if (evidence) evidence.sources = data.sources;
  const sessions = new Map<IngestBreakdown, Set<string>>();
  function add(day: string, id: string, session: string, project: string, channel: Channel, model: string, tokens: Pick<AntigravityUsage, 'input' | 'cached' | 'cacheWrite' | 'output' | 'reasoning'>) {
    const rows = grouped.get(day);
    if (!rows) return;
    const provider = inferProviderFromModel(model, 'google');
    const key = JSON.stringify([provider, channel, project, model]);
    const fields = project === 'unknown' && id.startsWith('legacy:') ? { project } : resolveProjectFields(project, projectAliases);
    accumulate(rows, key, { provider, product: 'antigravity', channel, ...scannerModelFields(model), ...fields,
      inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 }, tokens);
    const row = rows.get(key)!;
    const ids = sessions.get(row) ?? new Set();
    ids.add(session); sessions.set(row, ids); row.sessionCount = ids.size;
    if (evidence) (row.antigravityEvents ??= []).push([createHash('sha256').update(id).digest('hex'), tokens.input, tokens.cached, tokens.cacheWrite, tokens.output, tokens.reasoning]);
  }
  for (const r of data.records) {
    const { session, project, channel } = data.contexts.get(r.fallbackId)!;
    const id = r.responseId ? `response:${r.responseId}` : r.providerMessageId ? `provider:${r.providerMessageId}` : `carrier:${r.sourceId}`;
    add(dateKey(r.timestamp!), id, session, project, channel, r.model, r);
  }
  for (const [session, r] of data.legacy) add(dateKey(r.timestamp), `legacy:${session}`, session, 'unknown', r.channel, 'unknown', { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0 });
  return finalize(grouped);
}

import type { ProjectFields } from './utils.js';

export interface ClaudeUsageSnapshot {
  input: number;
  cached: number;
  cacheWrite: number;
  cache5m: number;
  cache1h: number;
  cacheSplit: boolean;
  output: number;
  costUSD: number;
}

/** Only accounting metadata is retained from JSONL; never message content. */
export interface ClaudeUsageRecord {
  usageDate: string;
  time: number;
  uuid?: string;
  requestId?: string;
  sessionId?: string;
  fileOwner: string;
  filePath: string;
  sourceOrder: number;
  isSidechain: boolean;
  rank: number;
  rawModel: string;
  model: string;
  provider: string;
  fields: ProjectFields;
  snapshot: ClaudeUsageSnapshot;
}

interface UsageEvent {
  record: ClaudeUsageRecord;
  snapshot: ClaudeUsageSnapshot;
  sessionKey: string;
}

export function claudeUsageGroup(record: ClaudeUsageRecord, messageId: string): string {
  return JSON.stringify([record.usageDate, record.rawModel, record.model, messageId]);
}

/** Resolve one day/model/message bucket after all files have been read. A missing
 * ID must not get assigned to whichever request happened to be read first.
 */
export function resolveClaudeUsage(records: ClaudeUsageRecord[]): UsageEvent[] {
  if (records.length === 1) {
    const [record] = records;
    return [{ record, snapshot: record.snapshot, sessionKey: sessionKey(record) }];
  }
  const parents = new Map<string, ClaudeUsageRecord[]>();
  for (const record of records) {
    if (record.sessionId && !record.isSidechain) add(parents, record.fileOwner, record);
  }

  const sessions = new Map<string, ClaudeUsageRecord[]>();
  for (const record of records) {
    // A sidechain can carry a different sessionId. Only cross that boundary
    // under its actual parent path and with independent evidence of a copy.
    const parentIds = new Set(parents.get(record.fileOwner)?.filter(parent =>
      !record.sessionId || (record.isSidechain && sameSidechainEvent(record, parent)),
    ).map(parent => parent.sessionId!));
    const parentId = parentIds.size === 1 ? [...parentIds][0] : undefined;
    add(sessions, parentId ? `session:${parentId}` : sessionKey(record), record);
  }

  const events: UsageEvent[] = [];
  const legacy = new Map<string, Array<{ event: UsageEvent; requestId?: string }>>();
  for (const [session, rows] of sessions) {
    const requests = new Map<string, ClaudeUsageRecord[]>();
    const anonymous: ClaudeUsageRecord[] = [];
    for (const row of rows) {
      if (row.requestId) add(requests, row.requestId, row);
      else anonymous.push(row);
    }

    // Match only against original requested versions, never against other inferred matches.
    const versions = [...requests.entries()];
    const matches = new Map<string, ClaudeUsageRecord[]>();
    for (const row of anonymous) {
      const id = matchRequest(row, versions);
      // Without any competing request IDs, versions of the same session/message
      // can be merged. If attribution failed amidst retries, only collapse exact replicas.
      add(matches, id ? `request:${id}` : requests.size ? replicaKey(row) : 'anonymous', row);
    }
    for (const [id, versions] of requests) {
      const inferred = matches.get(`request:${id}`) ?? [];
      matches.delete(`request:${id}`);
      emit([...versions, ...inferred], id);
    }
    for (const rows of matches.values()) emit(rows);

    function emit(versions: ClaudeUsageRecord[], requestId?: string) {
      const event = makeEvent(versions, session);
      if (session.startsWith('file:')) {
        // Legacy logs lacking any session identity: cross-file dedup needs exact
        // evidence, not just message.id or requestId. Keep model/provider intact.
        add(legacy, replicaKey(event.record), { event, requestId });
      } else {
        events.push(event);
      }
    }
  }

  for (const copies of legacy.values()) {
    const requests = new Map<string, UsageEvent[]>();
    const anonymous: UsageEvent[] = [];
    for (const { event, requestId } of copies) {
      if (requestId) add(requests, requestId, event);
      else anonymous.push(event);
    }
    if (requests.size === 1) [...requests.values()][0].push(...anonymous);
    else if (anonymous.length) events.push(mergeEvents(anonymous));
    for (const versions of requests.values()) events.push(mergeEvents(versions));
  }
  return events;
}

export function sessionKey(record: ClaudeUsageRecord): string {
  return record.sessionId ? `session:${record.sessionId}` : `file:${record.fileOwner}`;
}

function sameSidechainEvent(row: ClaudeUsageRecord, parent: ClaudeUsageRecord): boolean {
  if (row.requestId && parent.requestId) return row.requestId === parent.requestId;
  return (!!row.uuid && row.uuid === parent.uuid)
    || (row.time === parent.time && usageKey(row.snapshot) === usageKey(parent.snapshot));
}

function matchRequest(row: ClaudeUsageRecord, requests: Array<[string, ClaudeUsageRecord[]]>): string | undefined {
  const key = usageKey(row.snapshot);
  for (const same of [
    (candidate: ClaudeUsageRecord) => !!row.uuid && row.uuid === candidate.uuid,
    (candidate: ClaudeUsageRecord) => row.time === candidate.time && stableInputMatches(candidate.snapshot, row.snapshot),
    (candidate: ClaudeUsageRecord) => key === usageKey(candidate.snapshot),
  ]) {
    const matches = requests.filter(([, versions]) => versions.some(same));
    if (matches.length === 1) return matches[0][0];
    if (matches.length > 1) requests = matches;
  }
  // A streaming version can add output or fill missing counters. Require a
  // shared parent path and a unique, nonzero compatible input signature.
  const streams = requests.filter(([, versions]) => versions.some(({ fileOwner, snapshot }) =>
    fileOwner === row.fileOwner && stableInputMatches(snapshot, row.snapshot)
    && (snapshot.input > 0 && snapshot.input === row.snapshot.input
      || snapshot.cached > 0 && snapshot.cached === row.snapshot.cached
      || snapshot.cacheWrite > 0 && snapshot.cacheWrite === row.snapshot.cacheWrite),
  ));
  if (streams.length === 1) return streams[0][0];
}

function stableInputMatches(a: ClaudeUsageSnapshot, b: ClaudeUsageSnapshot): boolean {
  const compatible = (x: number, y: number) => x === y || !x || !y;
  return compatible(a.input, b.input) && compatible(a.cached, b.cached) && compatible(a.cacheWrite, b.cacheWrite);
}

function replicaKey(row: ClaudeUsageRecord): string {
  return JSON.stringify([row.provider, row.uuid || row.time, usageKey(row.snapshot)]);
}

function usageKey(s: ClaudeUsageSnapshot): string {
  return JSON.stringify([s.input, s.cached, s.cacheWrite, s.output]);
}

function add<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
}

function makeEvent(versions: ClaudeUsageRecord[], sessionKey: string): UsageEvent {
  return mergeEvents(versions.map(record => ({ record, snapshot: record.snapshot, sessionKey })));
}

function mergeEvents(versions: UsageEvent[]): UsageEvent {
  let canonical = versions[0];
  let cache = canonical;
  const snapshot = { ...canonical.snapshot };
  for (const version of versions) {
    const { record, snapshot: s } = version;
    if (compareRecords(record, canonical.record) < 0) canonical = version;
    const cachePreference = s.cacheWrite - cache.snapshot.cacheWrite
      || Number(s.cacheSplit) - Number(cache.snapshot.cacheSplit)
      || record.time - cache.record.time
      || compareRecords(cache.record, record);
    if (cachePreference > 0) cache = version;
    snapshot.input = Math.max(snapshot.input, s.input);
    snapshot.cached = Math.max(snapshot.cached, s.cached);
    snapshot.output = Math.max(snapshot.output, s.output);
    snapshot.costUSD = Math.max(snapshot.costUSD, s.costUSD);
  }
  snapshot.cacheWrite = cache.snapshot.cacheWrite;
  snapshot.cache5m = cache.snapshot.cache5m;
  snapshot.cache1h = cache.snapshot.cache1h;
  snapshot.cacheSplit = cache.snapshot.cacheSplit;
  return { ...canonical, snapshot };
}

function compareRecords(a: ClaudeUsageRecord, b: ClaudeUsageRecord): number {
  return a.rank - b.rank || a.sourceOrder - b.sourceOrder || a.time - b.time || a.filePath.localeCompare(b.filePath);
}

import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { allBytes, decodeProtoMessage, firstBytes as bytes, readText, safeVarint, type ProtoMessage as Fields } from './protobuf.js';
import { readConversationRows } from './sqlite.js';
import { ANTIGRAVITY_MODEL_IDS } from './antigravity-model-ids.js';
export { ANTIGRAVITY_MODEL_IDS } from './antigravity-model-ids.js';
import { parseTs } from './utils.js';

// Wire fields and deduplication behavior adapted from VibeCafé/vibe-usage,
// src/parsers/antigravity-db.js and antigravity.js, MIT (2026 VibeCafé).
// Only usage, model, timestamp and workspace metadata are selected.
export interface AntigravityUsage {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  model: string;
  modelId?: number;
  /** 2 = authoritative model on this record; 1 = same-index step fallback on gen_metadata. */
  modelPriority?: 1 | 2;
  timestamp: Date | null;
  /** 2 = authoritative per-call clock (step or gen chat.9.4); 1 = same-index step fallback on gen_metadata. */
  timestampPriority?: 0 | 1 | 2;
  responseId: string;
  providerMessageId: string;
  messageId: string;
  fallbackId: string;
  /** Local provenance for mirrors without request IDs. */
  sourceId?: string;
  sourceIds?: string[];
}

export interface AntigravityConversation {
  sessionId: string;
  project: string;
  records: AntigravityUsage[];
  learnedModels?: Map<number, string | null>;
}

/**
 * Offline fallback for Antigravity numeric model IDs when records omit string model names.
 * Cross-checked against T3 Code's antigravityUsageReader.ts.
 */
export function isConcreteAntigravityModel(model: string): boolean {
  return /^(?:gemini-\d|claude-(?:sonnet|opus|haiku|fable|mythos)-\d|gpt-)/.test(model)
    && !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model);
}

export function rememberAntigravityModel(
  models: Map<number, string | null>,
  id: number | undefined,
  model: string | null,
): void {
  if (!id || id <= 0) return;
  const previous = models.get(id);
  models.set(id, previous === undefined || previous === model ? model : null);
}


function decodeAntigravityMessage(buffer: Buffer): Fields {
  const fields = decodeProtoMessage(buffer);
  if (!fields) throw new Error('Invalid Antigravity protobuf');
  return fields;
}
function number(fields: Fields, field: number): number | undefined {
  if (fields.get(field)?.some(v => v.varint !== undefined && v.varint > BigInt(Number.MAX_SAFE_INTEGER) && v.varint !== 0xffff_ffff_ffff_ffffn)) throw new Error('Unsafe protobuf usage integer');
  return safeVarint(fields, field);
}
function text(fields: Fields, field: number): string { return readText(fields, field) ?? ''; }
function message(fields: Fields, field: number): Fields {
  const buffer = bytes(fields, field);
  return buffer ? decodeAntigravityMessage(buffer) : new Map();
}
function clock(fields: Fields): Date | null {
  const seconds = number(fields, 1);
  if (!seconds) return null;
  const base = parseTs(seconds);
  if (!base) return null;
  const nanos = number(fields, 2);
  if (nanos !== undefined && nanos >= 1_000_000_000) return null;
  if (nanos && nanos > 0 && nanos < 1_000_000_000) {
    return new Date(base.getTime() + Math.floor(nanos / 1_000_000));
  }
  return base;
}

export function normalizeAntigravityModel(raw: string): string {
  const value = raw.trim();
  if (!value) return 'unknown';
  const display = /^(Gemini|Claude|GPT[- ]OSS)\s+(.+?)(?:\s+\((Low|Medium|High|XHigh|Max)\))?$/i.exec(value);
  if (!display) return value;
  const family = display[1].toLowerCase().replace(/\s+/g, '-');
  let model = display[2].toLowerCase().replace(/\s+/g, '-');
  if (family === 'claude') model = model.replace(/(\d)\.(\d)/g, '$1-$2');
  return [family, model, display[3]?.toLowerCase()].filter(Boolean).join('-');
}

function unresolvedModel(model: string): boolean {
  return model === 'unknown' || /^antigravity-model-\d+$/.test(model)
    || /orchestrator|^(?:gemini[-_ ])?(?:default|auto)$/i.test(model);
}

function callModel(display: string, response: string, stepModel: string): string {
  const candidates = [display, response, stepModel].filter(value => value && value !== 'unknown');
  // These labels select a workflow/router rather than the billed executor.
  const concrete = candidates.find(value => !unresolvedModel(value));
  return normalizeAntigravityModel(concrete ?? candidates[0] ?? '');
}

function modelLabel(chat: Fields): string {
  for (const value of allBytes(chat, 20)) {
    const label = decodeAntigravityMessage(value);
    if (text(label, 1) === 'model_enum') return text(label, 2);
  }
  return '';
}

function usage(
  fields: Fields,
  model: string,
  timestamp: Date | null,
  fallbackId: string,
  options: { modelPriority?: 1 | 2; timestampPriority?: 0 | 1 | 2; fallbackModel?: string; fallbackModelId?: number } = {},
): AntigravityUsage | null {
  const input = number(fields, 2) ?? 0;
  const cached = number(fields, 5) ?? 0;
  const cacheWrite = number(fields, 4) ?? 0;
  const reportedReasoning = number(fields, 9) ?? 0;
  const visible = number(fields, 10);
  const totalOutput = number(fields, 3) ?? ((visible ?? 0) + reportedReasoning);
  const output = visible === undefined ? Math.max(0, totalOutput - reportedReasoning) : Math.min(visible, totalOutput);
  const reasoning = totalOutput - output;
  if (input + cached + cacheWrite + totalOutput === 0) return null;
  const ownModelId = number(fields, 1);
  let resolvedModel = model;
  let resolvedModelId = ownModelId;
  let modelPriority: 1 | 2 | undefined = options.modelPriority;
  if (unresolvedModel(resolvedModel) && resolvedModelId) {
    resolvedModel = ANTIGRAVITY_MODEL_IDS[resolvedModelId] ?? `antigravity-model-${resolvedModelId}`;
    modelPriority = 2;
  } else if (unresolvedModel(resolvedModel) && options.fallbackModel && !unresolvedModel(options.fallbackModel)) {
    resolvedModel = options.fallbackModel;
    resolvedModelId = resolvedModelId ?? options.fallbackModelId;
    modelPriority = 1;
  } else if (resolvedModel === 'unknown' && options.fallbackModelId) {
    resolvedModelId = options.fallbackModelId;
    resolvedModel = ANTIGRAVITY_MODEL_IDS[resolvedModelId] ?? `antigravity-model-${resolvedModelId}`;
    modelPriority = 1;
  }
  const timestampPriority = timestamp ? (options.timestampPriority ?? 2) : undefined;
  return {
    input, cached, cacheWrite, output, reasoning, model: resolvedModel,
    ...(resolvedModelId ? { modelId: resolvedModelId } : {}),
    ...(modelPriority ? { modelPriority } : {}),
    timestamp,
    ...(timestampPriority ? { timestampPriority } : {}),
    fallbackId,
    responseId: text(fields, 11), providerMessageId: text(fields, 12), messageId: text(fields, 7),
  };
}

function retries(
  fields: Fields,
  field: number,
  model: string,
  timestamp: Date | null,
  fallbackId: string,
  options: { modelPriority?: 1 | 2; timestampPriority?: 0 | 1 | 2; fallbackModel?: string; fallbackModelId?: number } = {},
): AntigravityUsage[] {
  const out: AntigravityUsage[] = [];
  for (const [index, buffer] of allBytes(fields, field).entries()) {
    const attempt = usage(message(decodeAntigravityMessage(buffer), 2), model, timestamp, `${fallbackId}:retry:${index}`, options);
    if (attempt) out.push(attempt);
  }
  return out;
}

function strongKeys(record: AntigravityUsage): string[] {
  return [record.responseId && `response:${record.responseId}`, record.providerMessageId && `provider:${record.providerMessageId}`].filter(Boolean);
}
// messageId names a conversation message, not a billable attempt. Never use it
// as a join key. Within a session a gen/step index + retry ordinal can match
// missing-ID copies; conflicting concrete responses always remain separate.
function keys(record: AntigravityUsage): string[] {
  return [...strongKeys(record), ...(record.sourceIds ?? []), ...(record.sourceId ? [record.sourceId] : [])];
}
function score(record: AntigravityUsage): number {
  return record.input + record.cached + record.cacheWrite + record.output + record.reasoning;
}
function richer(left: AntigravityUsage, right: AntigravityUsage): AntigravityUsage {
  const [rich, other] = score(right) > score(left) ? [right, left] : [left, right];
  const richTsPrio = rich.timestamp ? (rich.timestampPriority ?? 2) : 0;
  const otherTsPrio = other.timestamp ? (other.timestampPriority ?? 2) : 0;
  const tsSource = otherTsPrio > richTsPrio ? other : rich;

  const richModelConcrete = !unresolvedModel(rich.model);
  const otherModelConcrete = !unresolvedModel(other.model);
  const richModelPrio = richModelConcrete ? (rich.modelPriority ?? 2) : 0;
  const otherModelPrio = otherModelConcrete ? (other.modelPriority ?? 2) : 0;
  const modelSource = otherModelPrio > richModelPrio ? other : rich;

  return {
    ...rich,
    timestamp: tsSource.timestamp ?? other.timestamp,
    ...(tsSource.timestampPriority !== undefined ? { timestampPriority: tsSource.timestampPriority } : {}),
    model: modelSource.model,
    ...(modelSource.modelId !== undefined
      ? { modelId: modelSource.modelId }
      : (other.modelId !== undefined ? { modelId: other.modelId } : {})),
    ...(modelSource.modelPriority ? { modelPriority: modelSource.modelPriority } : {}),
    responseId: rich.responseId || other.responseId,
    providerMessageId: rich.providerMessageId || other.providerMessageId,
    messageId: rich.messageId || other.messageId,
    sourceIds: [...new Set([
      ...(left.sourceIds ?? []), ...(right.sourceIds ?? []),
      ...(left.sourceId ? [left.sourceId] : []), ...(right.sourceId ? [right.sourceId] : []),
    ])],
  };
}

export function deduplicateAntigravityUsage(records: AntigravityUsage[]): AntigravityUsage[] {
  interface Group { record: AntigravityUsage; keys: Set<string>; responseIds: Set<string> }
  const groups = new Set<Group>();
  const byKey = new Map<string, Set<Group>>();
  for (const record of records) {
    const identity = keys(record);
    if (!identity.length) identity.push(`fallback:${record.fallbackId}`);
    const hits = new Set<Group>();
    for (const key of identity) {
      for (const group of byKey.get(key) ?? []) {
        if (record.responseId && group.responseIds.size && !group.responseIds.has(record.responseId)) continue;
        if (record.providerMessageId && group.record.providerMessageId && record.providerMessageId !== group.record.providerMessageId
            && !(record.responseId && group.responseIds.has(record.responseId))) continue;
        if (record.messageId && group.record.messageId && record.messageId !== group.record.messageId && key.startsWith('slot:')) continue;
        hits.add(group);
      }
    }
    if (new Set([...hits].flatMap(group => [...group.responseIds])).size > 1 ||
        (!record.providerMessageId && !record.responseId && hits.size > 1)) {
      throw new Error('Ambiguous Antigravity retry identity');
    }
    let target = hits.values().next().value as Group | undefined;
    if (!target) {
      target = { record, keys: new Set(), responseIds: new Set() };
      groups.add(target);
    }
    for (const group of hits) {
      if (group === target) continue;
      target.record = richer(target.record, group.record);
      for (const key of group.keys) {
        const owners = byKey.get(key)!;
        owners.delete(group);
        owners.add(target);
        target.keys.add(key);
      }
      for (const responseId of group.responseIds) target.responseIds.add(responseId);
      groups.delete(group);
    }
    target.record = richer(target.record, record);
    if (record.responseId) target.responseIds.add(record.responseId);
    for (const key of identity) {
      const owners = byKey.get(key) ?? new Set();
      owners.add(target);
      byKey.set(key, owners);
      target.keys.add(key);
    }
  }
  return [...groups].map(group => group.record);
}

export async function readAntigravityConversation(path: string): Promise<AntigravityConversation> {
  const rows = await readConversationRows(path);
  let fallbackTime = parseTs((await stat(path)).mtimeMs);
  const sessionId = basename(path, '.db');
  // A physical row/attempt in the same session stays identifiable across mirror
  // updates. Do not infer equality across unrelated ID-less sessions from token counts.
  const fingerprints = new WeakMap<Buffer, string>();
  const withSource = (record: AntigravityUsage, carrier: Buffer): AntigravityUsage => {
    const sourceId = `slot:${record.fallbackId}`;
    if (record.timestampPriority !== 2 || strongKeys(record).length) return { ...record, sourceId };
    // Match renamed copies only with the same raw carrier, position (including
    // retry ordinal) and own call clock. Never fingerprint counts/messageId alone.
    const position = record.fallbackId.slice(sessionId.length + 1);
    const hash = fingerprints.get(carrier) ?? createHash('sha256').update(carrier).digest('hex');
    fingerprints.set(carrier, hash);
    return { ...record, sourceId, sourceIds: [`copy:${position}:${hash}`] };
  };
  const steps = new Map<number, { timestamp: Date | null; model: string; modelId?: number; fields: Fields; buffer: Buffer }>();
  const genRows: Array<{ idx: number; buffer: Buffer }> = [];
  const learnedModels = new Map<number, string | null>();
  let project = 'unknown';
  for (const row of rows) {
    const buf = row.value;
    if (row.kind === 'gen') {
      genRows.push({ idx: row.idx, buffer: buf });
      continue;
    }
    const fields = decodeAntigravityMessage(buf);
    if (row.kind === 'step') {
      const modelInfo = message(fields, 24);
      const modelId = number(modelInfo, 1);
      const rawModel = text(modelInfo, 12) || text(modelInfo, 8);
      const normalized = rawModel ? normalizeAntigravityModel(rawModel) : '';
      if (modelId && isConcreteAntigravityModel(normalized)) {
        rememberAntigravityModel(learnedModels, modelId, normalized);
      }
      steps.set(row.idx, { fields, buffer: buf, timestamp: clock(message(fields, 8)) ?? clock(message(fields, 1)),
        modelId,
        model: normalized || (modelId ? (ANTIGRAVITY_MODEL_IDS[modelId] ?? `antigravity-model-${modelId}`) : 'unknown') });
    } else if (row.kind === 'workspace') {
      fallbackTime = clock(message(fields, 2)) ?? fallbackTime;
      const uri = text(message(fields, 1), 1) || text(message(fields, 1), 2) || text(fields, 7);
      if (uri.startsWith('file://')) {
        try { project = decodeURIComponent(uri.slice(7)).replace(/^\/([a-z]:\/)/i, '$1'); } catch { /* Invalid workspace URI stays unknown. */ }
      }
    }
  }
  const records: AntigravityUsage[] = [];
  const generatorSlots = new Map<string, number>();
  for (const row of genRows) {
    const outer = decodeAntigravityMessage(row.buffer);
    const carrier = bytes(outer, 1);
    if (!carrier) continue;
    // Large carriers can contain BOTH context and billed calls. The wire reader
    // skips length-delimited payloads by offset; don't decode their text or skip usage by size.
    const chat = decodeAntigravityMessage(carrier);
    const step = steps.get(row.idx);
    const ownGenModelId = number(chat, 3);
    const ownModel = callModel(text(chat, 21), text(chat, 19), modelLabel(chat));
    if (ownGenModelId && isConcreteAntigravityModel(ownModel)) {
      rememberAntigravityModel(learnedModels, ownGenModelId, ownModel);
    }
    const ownTimestamp = clock(message(message(chat, 9), 4));
    const timestamp = ownTimestamp ?? step?.timestamp ?? null;
    const timestampPriority: 1 | 2 | undefined = ownTimestamp ? 2 : (step?.timestamp ? 1 : undefined);
    const usageOpts = {
      modelPriority: (ownModel !== 'unknown' && !unresolvedModel(ownModel) ? 2 : undefined) as 1 | 2 | undefined,
      timestampPriority,
      fallbackModel: step?.model,
      fallbackModelId: ownGenModelId ?? step?.modelId,
    };
    const fallback = `${sessionId}:gen:${row.idx}`;
    const record = usage(message(chat, 4), ownModel, timestamp, fallback, usageOpts);
    const attempts = [...(record ? [record] : []), ...retries(chat, 17, ownModel, timestamp, fallback, usageOpts)];
    for (const attempt of attempts) {
      const enriched = !attempt.modelId && ownGenModelId ? { ...attempt, modelId: ownGenModelId } : attempt;
      generatorSlots.set(enriched.fallbackId, records.length);
      records.push(withSource(enriched, row.buffer));
    }
  }
  for (const [idx, { fields, buffer, model, modelId, timestamp }] of steps) {
    const fallback = `${sessionId}:step:${idx}`;
    const stepOpts = {
      modelPriority: (model !== 'unknown' && !unresolvedModel(model) ? 2 : undefined) as 1 | 2 | undefined,
      timestampPriority: (timestamp ? 2 : undefined) as 1 | 2 | undefined,
    };
    const current = usage(message(fields, 9), model, timestamp, fallback, stepOpts);
    for (const rawRecord of [...(current ? [current] : []), ...retries(fields, 28, model, timestamp, fallback, stepOpts)]) {
      const record = !rawRecord.modelId && modelId ? { ...rawRecord, modelId } : rawRecord;
      const generatorIndex = generatorSlots.get(record.fallbackId.replace(`${sessionId}:step:`, `${sessionId}:gen:`));
      const generator = generatorIndex === undefined ? undefined : records[generatorIndex];
      // Same-index carriers/attempt slots supply a fallback identity when
      // either snapshot omits request IDs. Keep the more complete snapshot.
      if (generator && !(generator.messageId && record.messageId && generator.messageId !== record.messageId)
          && (!strongKeys(record).length || !strongKeys(generator).length)) {
        records[generatorIndex!] = richer(generator, withSource(record, buffer));
      } else records.push(withSource(record, buffer));
    }
  }
  const unique = deduplicateAntigravityUsage(records);
  for (const record of unique) {
    if (!record.timestamp) { record.timestamp = fallbackTime; record.timestampPriority = 0; }
    if (!record.timestamp) throw new Error('Antigravity usage has no reliable date');
  }
  return { sessionId, project, records: unique, learnedModels };
}

/** Non-throwing inspection helper. The database scan uses the strict decoder. */
export function parseGeneration(blob: Buffer) {
  try {
    const carrier = bytes(decodeAntigravityMessage(blob), 1);
    if (!carrier) return null;
    const chat = decodeAntigravityMessage(carrier);
    const r = usage(message(chat, 4), callModel(text(chat, 21), text(chat, 19), modelLabel(chat)), null, '');
    if (!r) return null;
    const { input, cached, cacheWrite, output, reasoning } = r;
    return { model: r.model, responseId: r.responseId || undefined, tokens: { input, cached, cacheWrite, output, reasoning } };
  } catch { return null; }
}

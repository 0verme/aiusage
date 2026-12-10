import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import * as zlib from 'node:zlib';
import { calculateCost, getPricingModelKey, hasOpenAIFastMultiplier, type CostEvidence, type IngestBreakdown, type PricingCatalog } from '@aiusage/shared';
import { fileModifiedTs, normalizeModelName, runWithConcurrency, resolveProjectFields, type ProjectFields } from './utils.js';

const FILE_CONCURRENCY = 16;
const MAX_LINE_BYTES = 64 * 1024 * 1024; // 64 MB
const PROJECT_PREFIX_BYTES = 1024 * 1024;
type CodexServiceTier = 'fast' | 'priority' | 'ultrafast' | 'unpriced' | 'standard';

interface CodexRecord {
  type?: string;
  timestamp?: string;
  payload?: CodexPayload;
}

interface CodexPayload {
  type?: string;
  model?: string;
  model_name?: string;
  model_info?: { slug?: string };
  cwd?: string;
  id?: string;
  forked_from_id?: string;
  source?: unknown;
  thread_source?: string;
  service_tier?: string | null;
  serviceTier?: string | null;
  thread_id?: string;
  thread_settings?: { service_tier?: string | null; model?: string };
  response_id?: string;
  usage?: TokenUsage;
  turn_id?: string;
  started_at?: number;
  info?: {
    model?: string;
    model_name?: string;
    last_token_usage?: TokenUsage;
    total_token_usage?: TokenUsage;
    service_tier?: string;
    serviceTier?: string;
  };
}

interface TokenUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_write_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
  service_tier?: string;
  serviceTier?: string;
}

interface CodexTotals {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
}

interface CodexFileState {
  currentRawModel: string;
  threadServiceTier?: CodexServiceTier;
  turnServiceTier?: CodexServiceTier;
  ledgerSignatures: Set<string>;
  pendingLedger: Map<string, CodexTotals>;
  projectFields: ProjectFields;
  hasSessionWorkspace: boolean;
  previousTotals?: CodexTotals;
  sessionIdFromMeta?: string;
  sessionForkedFromId?: string;
  forkedChildSessionId?: string;
  forkedChildReplaySessionId?: string;
  waitingForChildTurn: boolean;
  inheritedBaseline?: CodexTotals;
  inheritedReportedTotal?: number;
  taskStartedTurnIds: Set<string>;
  childIsUserFork: boolean;
}

interface CodexUsageEvent {
  usageDate: string;
  signature: string;
  model: string;
  rawModel: string;
  projectFields: ProjectFields;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  sourceOutputTokens: number;
  reasoningOutputTokens: number;
  costEvidence: CostEvidence;
  costUSD?: number;
  pricingVersion?: string;
}

export function getCodexBaseDir(codexDir?: string): string {
  if (codexDir) return codexDir;
  const envDir = process.env.CODEX_HOME?.trim() || process.env.CODEX_CONFIG_DIR?.trim();
  return envDir || join(homedir(), '.codex');
}

export async function scanCodex(
  targetDate: string,
  codexDir?: string,
  projectAliases?: Record<string, string>,
): Promise<IngestBreakdown[]> {
  const groupedByDate = await scanCodexDates([targetDate], codexDir, projectAliases);
  return groupedByDate.get(targetDate) ?? [];
}

export async function scanCodexDates(
  targetDates: string[],
  codexDir?: string,
  projectAliases?: Record<string, string>,
  pricingCatalog?: PricingCatalog,
): Promise<Map<string, IngestBreakdown[]>> {
  const targetDateSet = new Set(targetDates);
  const groupedByDate = new Map<string, Map<string, IngestBreakdown>>();
  for (const targetDate of targetDateSet) groupedByDate.set(targetDate, new Map());

  const baseDir = getCodexBaseDir(codexDir);
  const sessionFiles = await collectCodexSessionFiles(baseDir);
  if (sessionFiles.length === 0) {
    return new Map([...targetDateSet].map((targetDate) => [targetDate, []]));
  }

  // 文件并发解析、按稳定路径顺序合并：既保留扫描速度，也让 fork 重放的
  // first-wins 归属不受异步完成顺序影响。
  const eventsByFile: CodexUsageEvent[][] = Array.from({ length: sessionFiles.length }, () => []);
  await runWithConcurrency(sessionFiles, FILE_CONCURRENCY, async (filePath, index) => {
    eventsByFile[index] = await processCodexFile(filePath, projectAliases, pricingCatalog);
  });

  // 跨文件去重，但 key 必须带 session/fork scope；纯 token 数值全局去重会误杀独立会话。
  const globalSeenSigs = new Set<string>();
  for (const events of eventsByFile) {
    for (const event of events) {
      if (globalSeenSigs.has(event.signature)) continue;
      globalSeenSigs.add(event.signature);
      if (!targetDateSet.has(event.usageDate)) continue;
      mergeCodexEvent(groupedByDate, event);
    }
  }

  return new Map(
    [...groupedByDate.entries()].map(([usageDate, grouped]) => [usageDate, [...grouped.values()]]),
  );
}

/** Stream plain/zstd rollouts. Discovery can stop at a decompressed prefix, even without a newline. */
export async function* readCodexSessionLines(filePath: string, maxBytes = Infinity): AsyncGenerator<string> {
  let decompressor: ReturnType<typeof zlib.createZstdDecompress> | undefined;
  if (filePath.toLowerCase().endsWith('.jsonl.zst')) {
    if (typeof zlib.createZstdDecompress !== 'function') {
      throw new Error(
        'Codex .jsonl.zst archives require Node.js zstd support (Node 22.15+ or 23.8+); refusing to omit compressed sessions.',
      );
    }
    decompressor = zlib.createZstdDecompress();
  }
  const input = createReadStream(filePath);
  if (decompressor) input.on('error', (error) => decompressor.destroy(error));
  const decoder = new StringDecoder('utf8');
  let remaining = maxBytes;
  let partial = '';
  let overflow = false;
  try {
    for await (const chunk of (decompressor ? input.pipe(decompressor) : input) as AsyncIterable<Buffer>) {
      const prefix = chunk.subarray(0, remaining);
      remaining -= prefix.length;
      const lines = decoder.write(prefix).split('\n');
      const tail = lines.pop()!;
      if (lines.length) {
        if (!overflow) yield partial + lines[0];
        for (let i = 1; i < lines.length; i++) yield lines[i];
        partial = '';
        overflow = false;
      }
      if (!overflow) {
        partial += tail;
        if (partial.length > MAX_LINE_BYTES) {
          partial = '';
          overflow = true;
        }
      }
      if (remaining === 0) return; // Never parse a potentially truncated last record.
    }
    if (!overflow && partial) yield partial + decoder.end();
  } finally {
    input.destroy();
    decompressor?.destroy();
  }
}

export async function discoverCodexProjects(baseDir = getCodexBaseDir()): Promise<string[]> {
  const projects = new Set<string>();
  const sessions = new Set<string>();
  for (const file of await collectCodexSessionFiles(baseDir)) {
    let sessionId = codexFileSessionId(file);
    let cwd: string | undefined;
    try {
      for await (const line of readCodexSessionLines(file, PROJECT_PREFIX_BYTES)) {
        const record = parseRecord(line);
        const payload = record?.payload;
        if (!payload) continue;
        const path = nonEmptyString(payload.cwd);
        if (record.type === 'session_meta') {
          sessionId = nonEmptyString(payload.id) ?? sessionId;
          if (path) {
            cwd = path;
            break;
          }
        }
        cwd ??= path;
      }
    } catch {
      // Discovery is best effort; usage scans still fail closed on unreadable compressed files.
      continue;
    }
    if (!cwd || sessions.has(sessionId)) continue;
    const { projectDisplay } = resolveProjectFields(cwd);
    if (projectDisplay === 'unknown') continue;
    sessions.add(sessionId);
    projects.add(projectDisplay);
  }
  return [...projects];
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function parseRecord(line: string): CodexRecord | undefined {
  if (!line || Buffer.byteLength(line) > MAX_LINE_BYTES) return undefined;
  try {
    const record = JSON.parse(line);
    return record && typeof record === 'object' ? record : undefined;
  } catch {
    return undefined;
  }
}

function codexFileSessionId(path: string): string {
  return basename(path).replace(/\.jsonl(?:\.zst)?$/i, '');
}

export async function collectCodexSessionFiles(baseDir: string): Promise<string[]> {
  // 与 Codex 本身的生命周期一致：活动会话优先，归档副本随后；各目录
  // 内按路径排序，确保 fork 重放的 first-wins 归属稳定。
  const activePaths: string[] = [];
  await walkDir(join(baseDir, 'sessions'), activePaths);
  activePaths.sort();

  const archivedPaths: string[] = [];
  await walkDir(join(baseDir, 'archived_sessions'), archivedPaths);
  archivedPaths.sort();

  return [...activePaths, ...archivedPaths];
}

/** 流式逐行读取单个 Codex JSONL 文件 */
async function processCodexFile(
  filePath: string,
  projectAliases: Record<string, string> | undefined,
  pricingCatalog?: PricingCatalog,
): Promise<CodexUsageEvent[]> {
  const events: CodexUsageEvent[] = [];
  try {
    const fileSessionId = codexFileSessionId(filePath);
    const fallbackTs = await fileModifiedTs(filePath);
    const state: CodexFileState = {
      currentRawModel: 'unknown',
      ledgerSignatures: new Set(),
      pendingLedger: new Map(),
      projectFields: { project: 'unknown', projectDisplay: 'unknown' },
      hasSessionWorkspace: false,
      waitingForChildTurn: false,
      taskStartedTurnIds: new Set(),
      childIsUserFork: false,
    };

    for await (const line of readCodexSessionLines(filePath)) {
      const record = parseRecord(line);
      const payload = record?.payload;
      if (!payload) continue;
      const payloadModel = extractCodexModel(payload);
      const isTokenCount = record.type === 'event_msg' && payload.type === 'token_count';
      const owner = nonEmptyString(payload.thread_id);
      if (record.type === 'event_msg' && payload.type === 'thread_settings_applied') {
        const threadId = state.forkedChildSessionId ?? state.sessionIdFromMeta;
        if (owner && threadId && owner !== threadId) continue;
        if (state.waitingForChildTurn && owner !== state.forkedChildSessionId) continue;
        if (payload.thread_settings) {
          // This is a snapshot, not a patch. Omitted/null clears the thread setting.
          state.threadServiceTier = parseServiceTier(payload.thread_settings.service_tier);
          state.turnServiceTier = undefined;
          const model = nonEmptyString(payload.thread_settings.model);
          if (model && model !== '<synthetic>') state.currentRawModel = model;
        }
        continue;
      }

      // 子会话文件会先复制父会话历史。保持 child 的 workspace/session 状态，
      // 直到能确定自己的 turn_context，再开始计数。
      if (state.waitingForChildTurn) {
        if (record.type === 'turn_context' && childTurnStartsOwnSession(state, payload.turn_id)) {
          state.waitingForChildTurn = false;
          state.forkedChildReplaySessionId = undefined;
          state.taskStartedTurnIds.clear();
          state.childIsUserFork = false;
          state.sessionIdFromMeta = state.forkedChildSessionId ?? state.sessionIdFromMeta;
        } else {
          if (record.type === 'event_msg' && payload.type === 'task_started'
            && childTaskStartsOwnSession(state, payload.turn_id, payload.started_at)) {
            if (payload.turn_id) state.taskStartedTurnIds.add(payload.turn_id);
          }
          if (record.type === 'session_meta' && payload.id
            && payload.id !== state.forkedChildSessionId) {
            state.forkedChildReplaySessionId = payload.id;
          }
          if (isTokenCount) rememberInheritedBaseline(state, payload.info);
          continue;
        }
      }

      if (record.type === 'session_meta') {
        const sessionId = nonEmptyString(payload.id);
        if (sessionId) state.sessionIdFromMeta = sessionId;
        const forkParent = nonEmptyString(payload.forked_from_id) ?? forkParentFromSource(payload.source);
        if (forkParent) {
          const repeatedActiveChild = !state.waitingForChildTurn
            && Boolean(sessionId)
            && state.forkedChildSessionId === sessionId;
          state.sessionForkedFromId = forkParent;
          state.forkedChildSessionId = sessionId;
          if (!repeatedActiveChild) {
            state.waitingForChildTurn = true;
            state.forkedChildReplaySessionId = undefined;
            state.inheritedBaseline = undefined;
            state.inheritedReportedTotal = undefined;
            state.taskStartedTurnIds.clear();
            state.childIsUserFork = payload.thread_source === 'user';
          }
        }
        const cwd = nonEmptyString(payload.cwd);
        if (cwd) {
          state.projectFields = resolveProjectFields(cwd, projectAliases);
          state.hasSessionWorkspace = true;
        }
        continue;
      }

      if (record.type === 'turn_context') {
        state.turnServiceTier = readServiceTier(payload);
        if (payloadModel && payloadModel !== '<synthetic>') state.currentRawModel = payloadModel;
        const cwd = nonEmptyString(payload.cwd);
        if (cwd && !state.hasSessionWorkspace) {
          state.projectFields = resolveProjectFields(cwd, projectAliases);
        }
        continue;
      }

      const ledger = record.type === 'token_usage_record';
      if (!ledger && !isTokenCount) continue;
      if (ledger && owner && state.sessionIdFromMeta && owner !== state.sessionIdFromMeta) continue;
      const parsedTs = parseTimestamp(record.timestamp);
      const recordedTs = /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(record.timestamp ?? '') ? parsedTs : null;
      const ts = parsedTs ?? fallbackTs;
      if (!ts) continue;
      const rawModel = payloadModel && payloadModel !== '<synthetic>' ? payloadModel : state.currentRawModel;
      const tier = readServiceTier(payload) ?? parseServiceTier(payloadModel?.match(TIER_SUFFIX)?.[0].slice(1))
        ?? state.turnServiceTier ?? state.threadServiceTier;
      if (ledger) {
        if (!payload.usage) continue;
        // The producer writes one request delta in `usage`. Its turn/thread rollups
        // are independent counters, not a baseline for legacy token_count.
        const tokens = totalsFromUsage(payload.usage);
        if (!totalsSum(tokens)) continue;
        const scope = owner ?? state.sessionIdFromMeta ?? fileSessionId;
        const responseId = nonEmptyString(payload.response_id);
        const signature = responseId
          ? `codex|${scope}|response|${responseId}`
          : `codex|${scope}|anonymous|${payload.turn_id ?? ''}|${ts.getTime()}|${tokenKey(tokens)}`;
        // A retried/replayed response can have a repeated token_count too; use
        // it as mirror evidence again, but do not emit a second charge.
        state.pendingLedger.set(signature, tokens);
        if (state.ledgerSignatures.has(signature)) continue;
        state.ledgerSignatures.add(signature);
        const event = buildCodexEvent(tokens, rawModel, tier, signature, ts, recordedTs, state.projectFields, pricingCatalog);
        if (event) events.push(event);
        continue;
      }

      const info = payload.info;
      if (!info?.total_token_usage && !info?.last_token_usage) continue;
      if (payloadModel && payloadModel !== '<synthetic>') state.currentRawModel = payloadModel;
      const total = info.total_token_usage ? totalsFromUsage(info.total_token_usage) : undefined;
      const last = info.last_token_usage ? totalsFromUsage(info.last_token_usage) : undefined;
      if (shouldSkipInheritedSnapshot(state, info.total_token_usage, total)) continue;
      state.inheritedBaseline = undefined;
      state.inheritedReportedTotal = undefined;

      const previous = state.previousTotals;
      const parsed = resolveCodexIncrement(total, last, previous);
      // Repeated/stale snapshots do not consume ledger evidence for the next real snapshot.
      if (!parsed) continue;
      state.previousTotals = parsed.nextTotals;
      const cumulativeDelta = total && (previous ? totalsDelta(total, previous) : total);
      const tokens = subtractLedgerOverlap(parsed.tokens, last, cumulativeDelta, [...state.pendingLedger.values()]);
      state.pendingLedger.clear();
      if (!tokens) continue;
      const scope = state.sessionForkedFromId ?? state.sessionIdFromMeta ?? fileSessionId;
      const model = applyCodexServiceTier(normalizeModelName(rawModel), tier);
      const signature = `codex|${scope}|${model}|${total ? tokenKey(total) : `${ts.getTime()}|${tokenKey(tokens)}`}`;
      const event = buildCodexEvent(tokens, rawModel, tier, signature, ts, recordedTs, state.projectFields, pricingCatalog);
      if (event) events.push(event);
    }
  } catch (error) {
    if (filePath.toLowerCase().endsWith('.jsonl.zst')) {
      throw new Error(
        'Failed to read a Codex .jsonl.zst archive; aborting the scan to avoid uploading an incomplete snapshot.',
        { cause: error },
      );
    }
    // 文件在扫描期间被移动、归档或损坏时跳过该文件。
  }
  return events;
}

function tokenKey(tokens: CodexTotals): string {
  return `${tokens.input}|${tokens.cached}|${tokens.cacheWrite}|${tokens.output}|${tokens.reasoning}`;
}

function subtractLedgerOverlap(
  increment: CodexTotals | undefined,
  last: CodexTotals | undefined,
  cumulativeDelta: CodexTotals | undefined,
  pending: CodexTotals[],
): CodexTotals | undefined {
  if (!increment || !pending.length) return increment;
  // The persistence order is response record -> legacy snapshot. For last
  // usage, require equal buckets, not just an equal total_tokens. Spending-only
  // requests can advance the cumulative total but leave last usage unchanged.
  if (last && pending.some(request => totalsEqual(request, last))) return undefined;
  if (last && !cumulativeDelta) return increment;
  // Walk the newest observations first. Some earlier spending-only requests
  // may not be reflected in this snapshot at all.
  let remainder = cumulativeDelta ?? increment;
  for (let i = pending.length - 1; i >= 0; i--) {
    const difference = totalsDelta(remainder, pending[i]);
    if (!difference) break;
    remainder = difference;
  }
  // For legacy last-usage records, only override a mismatch when all of the
  // cumulative increase is explained; otherwise preserve the original last.
  return last && totalsSum(remainder) > 0 ? increment : remainder;
}

function buildCodexEvent(
  tokens: CodexTotals,
  rawModel: string,
  tier: CodexServiceTier | undefined,
  signature: string,
  ts: Date,
  recordedTs: Date | null,
  projectFields: ProjectFields,
  catalog?: PricingCatalog,
): CodexUsageEvent | undefined {
  const cachedInput = Math.min(tokens.cached, tokens.input);
  const cacheWriteInput = Math.min(tokens.cacheWrite, tokens.input - cachedInput);
  const inputTokens = tokens.input - cachedInput - cacheWriteInput;
  // The Responses API includes reasoning in output. Store the two buckets disjointly.
  const reasoning = Math.min(tokens.reasoning, tokens.output);
  const outputTokens = tokens.output - reasoning;
  if (!tokens.input && !tokens.output) return undefined;
  const model = applyCodexServiceTier(normalizeModelName(rawModel), tier);
  const lacksPriceEvidence = (!recordedTs && /-ultrafast$/i.test(model))
    || (/-(?:fast|priority)$/i.test(model) && !hasOpenAIFastMultiplier(getPricingModelKey(model, catalog)));
  const pricingModel = lacksPriceEvidence ? applyCodexServiceTier(model, 'unpriced') : model;
  const costEvidence: CostEvidence = pricingModel.endsWith('-codex-unpriced-tier') ? 'unknown'
    : tier !== undefined || modelNameHasServiceTier(rawModel) ? 'per_request' : 'assumed_standard';
  const usageDate = toDateKey(ts);
  const cost = calculateCost('openai', 'codex', pricingModel, {
    inputTokens,
    cachedInputTokens: cachedInput,
    cacheWriteTokens: cacheWriteInput,
    outputTokens,
    reasoningOutputTokens: reasoning,
  }, { catalog, costEvidence, rawModel, usageDate, usageTime: recordedTs?.getTime() });
  const costUSD = cost.costStatus !== 'unavailable' ? cost.estimatedCostUsd : undefined;
  return {
    usageDate, signature, model: pricingModel, rawModel, projectFields: { ...projectFields },
    inputTokens, cachedInputTokens: cachedInput, cacheWriteTokens: cacheWriteInput,
    outputTokens, sourceOutputTokens: tokens.output, reasoningOutputTokens: reasoning,
    costEvidence, costUSD, pricingVersion: costUSD !== undefined ? cost.pricingVersion : undefined,
  };
}

function mergeCodexEvent(
  groupedByDate: Map<string, Map<string, IngestBreakdown>>,
  event: CodexUsageEvent,
): void {
  const grouped = groupedByDate.get(event.usageDate);
  if (!grouped) return;
  const key = `${event.rawModel}|${event.model}|${event.projectFields.project}`;
  const existing = grouped.get(key);
  if (existing) {
    existing.eventCount += 1;
    existing.inputTokens += event.inputTokens;
    existing.cachedInputTokens += event.cachedInputTokens;
    existing.cacheWriteTokens += event.cacheWriteTokens;
    existing.outputTokens += event.outputTokens;
    existing.sourceOutputTokens = (existing.sourceOutputTokens ?? 0) + event.sourceOutputTokens;
    existing.reasoningOutputTokens += event.reasoningOutputTokens;
    if (existing.costEvidence !== event.costEvidence) existing.costEvidence = 'unknown';
    if (existing.costUSD !== undefined && event.costUSD !== undefined) {
      existing.costUSD += event.costUSD;
    } else {
      // A partial sum must never look like the price of the full breakdown.
      delete existing.costUSD;
      delete existing.pricingVersion;
    }
    return;
  }

  const breakdown: IngestBreakdown = {
    provider: 'openai',
    product: 'codex',
    channel: 'cli',
    model: event.model,
    ...(event.rawModel !== event.model ? { rawModel: event.rawModel, pricingModelKey: event.model } : {}),
    project: event.projectFields.project,
    projectDisplay: event.projectFields.projectDisplay,
    projectAlias: event.projectFields.projectAlias,
    eventCount: 1,
    inputTokens: event.inputTokens,
    cachedInputTokens: event.cachedInputTokens,
    cacheWriteTokens: event.cacheWriteTokens,
    outputTokens: event.outputTokens,
    reasoningOutputTokens: event.reasoningOutputTokens,
    outputTokensIncludesReasoning: false,
    sourceOutputTokens: event.sourceOutputTokens,
    costEvidence: event.costEvidence,
    costGranularity: 'per_request',
    costSource: 'catalog_estimate',
  };
  if (event.costUSD !== undefined) {
    breakdown.costUSD = event.costUSD;
    breakdown.pricingVersion = event.pricingVersion;
  }
  grouped.set(key, breakdown);
}

function forkParentFromSource(source: unknown): string | undefined {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined;
  const subagent = (source as Record<string, unknown>).subagent;
  if (!subagent || typeof subagent !== 'object' || Array.isArray(subagent)) return undefined;
  const spawn = (subagent as Record<string, unknown>).thread_spawn;
  if (!spawn || typeof spawn !== 'object' || Array.isArray(spawn)) return undefined;
  const parent = (spawn as Record<string, unknown>).parent_thread_id;
  return typeof parent === 'string' && parent.trim() ? parent.trim() : undefined;
}

function clampToken(value: number | undefined): number {
  return Math.max(Number.isFinite(value) ? value! : 0, 0);
}

function extractCodexModel(payload: CodexPayload): string | undefined {
  return nonEmptyString(payload.model)
    ?? nonEmptyString(payload.model_name)
    ?? nonEmptyString(payload.model_info?.slug)
    ?? nonEmptyString(payload.info?.model)
    ?? nonEmptyString(payload.info?.model_name);
}

function totalsFromUsage(usage: TokenUsage): CodexTotals {
  return {
    input: clampToken(usage.input_tokens),
    cached: Math.max(
      clampToken(usage.cached_input_tokens),
      clampToken(usage.cache_read_input_tokens),
    ),
    cacheWrite: clampToken(usage.cache_write_input_tokens),
    output: clampToken(usage.output_tokens),
    reasoning: clampToken(usage.reasoning_output_tokens),
  };
}

function totalsEqual(a: CodexTotals, b: CodexTotals): boolean {
  return a.input === b.input
    && a.cached === b.cached
    && a.cacheWrite === b.cacheWrite
    && a.output === b.output
    && a.reasoning === b.reasoning;
}

function totalsDelta(current: CodexTotals, previous: CodexTotals): CodexTotals | undefined {
  if (current.input < previous.input || current.cached < previous.cached || current.cacheWrite < previous.cacheWrite
    || current.output < previous.output || current.reasoning < previous.reasoning) return undefined;
  return {
    input: current.input - previous.input,
    cached: current.cached - previous.cached,
    cacheWrite: current.cacheWrite - previous.cacheWrite,
    output: current.output - previous.output,
    reasoning: current.reasoning - previous.reasoning,
  };
}

function totalsAdd(a: CodexTotals, b: CodexTotals): CodexTotals {
  return {
    input: a.input + b.input,
    cached: a.cached + b.cached,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
  };
}

function totalsSum(value: CodexTotals): number {
  return value.input + value.cached + value.cacheWrite + value.output + value.reasoning;
}

function looksLikeStaleRegression(current: CodexTotals, previous: CodexTotals, last: CodexTotals): boolean {
  const previousSum = totalsSum(previous);
  const currentSum = totalsSum(current);
  const lastSum = totalsSum(last);
  if (previousSum <= 0 || currentSum <= 0 || lastSum <= 0) return false;
  return currentSum * 100 >= previousSum * 98 || currentSum + lastSum * 2 >= previousSum;
}

function resolveCodexIncrement(
  total: CodexTotals | undefined,
  last: CodexTotals | undefined,
  previous: CodexTotals | undefined,
): { tokens?: CodexTotals; nextTotals?: CodexTotals } | undefined {
  if (total && last && previous) {
    if (totalsEqual(total, previous)) return undefined;
    if (!totalsDelta(total, previous) && looksLikeStaleRegression(total, previous, last)) return undefined;
    return { tokens: last, nextTotals: total };
  }
  if (total && last) return { tokens: last, nextTotals: total };
  if (total && previous) {
    if (totalsEqual(total, previous)) return undefined;
    const delta = totalsDelta(total, previous);
    return delta ? { tokens: delta, nextTotals: total } : { nextTotals: total };
  }
  if (total) return { tokens: total, nextTotals: total };
  if (last && previous) return { tokens: last, nextTotals: totalsAdd(previous, last) };
  if (last) return { tokens: last };
  return undefined;
}

function rememberInheritedBaseline(
  state: CodexFileState,
  info: CodexPayload['info'],
): void {
  const usage = info?.total_token_usage;
  if (!usage) return;
  const totals = totalsFromUsage(usage);
  state.previousTotals = totals;
  state.inheritedBaseline = totals;
  state.inheritedReportedTotal = reportedTotalTokens(usage);
}

function shouldSkipInheritedSnapshot(
  state: CodexFileState,
  usage: TokenUsage | undefined,
  totals: CodexTotals | undefined,
): boolean {
  const reported = usage ? reportedTotalTokens(usage) : undefined;
  if (reported != null && state.inheritedReportedTotal != null
    && reported <= state.inheritedReportedTotal) return true;
  const baseline = state.inheritedBaseline;
  return Boolean(totals && baseline
    && totals.input <= baseline.input
    && totals.cached <= baseline.cached
    && totals.cacheWrite <= baseline.cacheWrite
    && totals.output <= baseline.output
    && totals.reasoning <= baseline.reasoning);
}

function reportedTotalTokens(usage: TokenUsage): number | undefined {
  return typeof usage.total_tokens === 'number' && usage.total_tokens >= 0
    ? usage.total_tokens
    : undefined;
}

function childTurnStartsOwnSession(state: CodexFileState, turnId: string | undefined): boolean {
  if (!state.forkedChildReplaySessionId) return true;
  const childId = state.forkedChildSessionId;
  if (!childId) return true;
  const childKey = uuidV7OrderKey(childId);
  if (!turnId || !childKey) return true;
  const turnKey = uuidV7OrderKey(turnId);
  if (!turnKey) return state.childIsUserFork || state.taskStartedTurnIds.has(turnId);
  const turnMs = turnKey.slice(0, 12);
  const childMs = childKey.slice(0, 12);
  if (turnMs > childMs) return true;
  if (turnMs < childMs) return false;
  return state.childIsUserFork || state.taskStartedTurnIds.has(turnId);
}

function childTaskStartsOwnSession(
  state: CodexFileState,
  turnId: string | undefined,
  startedAt: number | undefined,
): boolean {
  const childId = state.forkedChildSessionId;
  if (!turnId || !childId) return false;
  const childKey = uuidV7OrderKey(childId);
  if (!childKey) return true;
  const turnKey = uuidV7OrderKey(turnId);
  if (turnKey) return turnKey.slice(0, 12) >= childKey.slice(0, 12);
  const childStartedMs = Number.parseInt(childKey.slice(0, 12), 16);
  return Number.isFinite(startedAt) && startedAt! >= Math.floor(childStartedMs / 1_000);
}

function uuidV7OrderKey(id: string): string | undefined {
  const parts = id.split('-');
  if (parts.length !== 5 || parts[0]?.length !== 8 || parts[1]?.length !== 4
    || parts[2]?.length !== 4 || parts[3]?.length !== 4 || parts[4]?.length !== 12
    || !parts[2]?.startsWith('7') || !parts.every(part => /^[0-9a-f]+$/i.test(part))) return undefined;
  return parts.join('').toLowerCase();
}

function readServiceTier(payload: CodexPayload): CodexServiceTier | undefined {
  return parseServiceTier(payload.service_tier ?? payload.serviceTier
    ?? payload.usage?.service_tier ?? payload.usage?.serviceTier
    ?? payload.info?.service_tier ?? payload.info?.serviceTier
    ?? payload.info?.last_token_usage?.service_tier ?? payload.info?.last_token_usage?.serviceTier);
}

function parseServiceTier(value: unknown): CodexServiceTier | undefined {
  if (value == null) return undefined;
  const tier = typeof value === 'string' ? value.trim().toLowerCase() : undefined;
  if (tier === 'fast' || tier === 'priority' || tier === 'ultrafast') return tier;
  if (tier === 'standard' || tier === 'default') return 'standard';
  if (tier === '') return undefined;
  return 'unpriced';
}

const TIER_SUFFIX = /-(?:fast|priority|ultrafast)$/i;

function applyCodexServiceTier(model: string, tier: CodexServiceTier | undefined): string {
  if (!tier) return model;
  const base = model.replace(TIER_SUFFIX, '');
  if (tier === 'standard') return base;
  if (tier === 'unpriced') return `${base}-codex-unpriced-tier`;
  return `${base}-${tier}`;
}

function modelNameHasServiceTier(model: string): boolean {
  return TIER_SUFFIX.test(model.trim());
}

async function walkDir(dir: string, result: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkDir(fullPath, result);
    } else if (/\.jsonl(?:\.zst)?$/i.test(entry.name)) {
      result.push(fullPath);
    }
  }
}

function parseTimestamp(value?: string): Date | null {
  if (!value) return null;
  try {
    const d = new Date(value);
    return isNaN(d.getTime()) ? null : d;
  } catch {
    return null;
  }
}

function toDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

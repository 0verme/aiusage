import { readdir, readFile, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import type { IngestBreakdown } from '@aiusage/shared';
import {
  parseTs,
  dateKey,
  fileModifiedTs,
  initDateMap,
  accumulate,
  finalize,
  inferProviderFromModel,
  resolveProjectFields,
  scannerModelFields,
} from './utils.js';
import { runSqliteQuery, sqliteBlob, sqliteHasTable, type SqliteRow } from './sqlite.js';
import {
  allBytes,
  decodeProtoMessage,
  firstBytes,
  readText,
  safeVarint,
  type ProtoMessage,
} from './protobuf.js';

/**
 * Antigravity scanner。
 *
 * 真实 usage 存在于 SQLite conversation DB（覆盖标准目录及 T3 Code 托管目录）：
 *
 *   ~/.gemini/antigravity/conversations/<session-uuid>.db → gen_metadata.data
 *   ~/.t3/userdata/providers/antigravity/<hash>/antigravity-acp/conversations/<session-uuid>.db
 *
 * 每一行 `data` 是一条 generation 级 protobuf，包含原始 model id、数字 model enum、
 * input / cache-write / cache-read / output / thinking token，以及跨 DB 稳定的 responseId。
 *
 * `brain/**` 下的 transcript 只有 created_at / step_index 与文本内容，没有任何
 * token / usage / model 字段，因此这里不做任何基于文本长度的估算：拿不到真实
 * token 的 session 只会退回旧的 session/activity 计数（token 保持 0），不会伪造用量。
 *
 * 数据库全程以只读方式打开。
 */

const CONVERSATIONS_DIR = 'conversations';
const GEN_TABLE = 'gen_metadata';
const TRAJECTORY_BLOB_TABLE = 'trajectory_metadata_blob';

/**
 * 实测 chatModel 消息只有约 600 字节；个别记录的 field 1 是 200KB+ 的上下文快照
 * （prompt 正文），不是 chatModel。用尺寸上限把这类记录挡在解码之外。
 */
const MAX_CHAT_MODEL_BYTES = 64 * 1024;

/**
 * `parseTs` 会把小于 1e12 的数值当成秒级时间戳。这里自己算出的毫秒值若小于该阈值
 * 就会在 parseTs 内被二次乘 1000，因此先自行设下界（2001-09-09）。
 */
const MIN_EPOCH_MS = 1e12;

// ── protobuf 字段号（Antigravity / T3 Code antigravity-acp 实测对齐）──

/** GeneratorMetadata.chatModel */
const GEN_CHAT_MODEL = 1;

/** ChatModel.usage */
const CHAT_USAGE = 4;
/** ChatModel.model（原始 model id 字符串） */
const CHAT_MODEL_ID = 19;
/** ChatModel.labels（map<string,string>） */
const CHAT_LABELS = 20;

/**
 * Usage 数值字段（与 T3 Code antigravityUsageReader.ts 及实机 DB 核对）：
 * - field 1: 数字 modelId（不是 token 数，缺字符串 model 名时查 ANTIGRAVITY_MODEL_IDS）
 * - field 2: input tokens（fresh input）
 * - field 3: total output tokens（visible output + reasoning）
 * - field 4: cache write tokens
 * - field 5: cache read tokens
 * - field 9: reasoning / thinking output tokens
 * - field 10: visible output tokens
 * - field 11: responseId
 */
const USAGE_MODEL_ID = 1;
const USAGE_FRESH_INPUT = 2;
const USAGE_TOTAL_OUTPUT = 3;
const USAGE_CACHE_WRITE_INPUT = 4;
const USAGE_CACHE_READ_INPUT = 5;
const USAGE_THINKING_OUTPUT = 9;
const USAGE_VISIBLE_OUTPUT = 10;
const USAGE_RESPONSE_ID = 11;

/**
 * 当记录省略字符串 model 名时，用于将 Usage.field 1 的数字模型 ID 映射回标准模型名。
 * 参考上游 imetn/aiusage 与 T3 Code antigravityUsageReader.ts，并补充实机观测 ID。
 */
export const ANTIGRAVITY_MODEL_IDS: Readonly<Record<number, string>> = {
  246: 'gemini-2.5-pro',
  312: 'gemini-2.5-flash',
  313: 'gemini-2.5-flash-thinking',
  329: 'gemini-2.5-flash-thinking',
  330: 'gemini-2.5-flash-lite',
  281: 'claude-sonnet-4',
  282: 'claude-sonnet-4',
  290: 'claude-opus-4',
  291: 'claude-opus-4',
  333: 'claude-sonnet-4-5',
  334: 'claude-sonnet-4-5',
  340: 'claude-haiku-4-5',
  341: 'claude-haiku-4-5',
  342: 'gpt-oss-120b-medium',
  1016: 'gemini-3.1-pro',
  1018: 'gemini-3-flash-preview',
  1020: 'gemini-3.5-flash-medium',
  1021: 'gemini-3.1-flash-image',
  1026: 'claude-opus-4-6',
  1035: 'claude-sonnet-4-6',
  1036: 'gemini-3.1-pro',
  1037: 'gemini-3.1-pro',
  1047: 'gemini-3-flash-preview',
  1050: 'gemini-3.1-flash-lite',
  1071: 'gemini-3.6-flash-high',
  1072: 'gemini-3.6-flash-medium',
  1073: 'gemini-3.6-flash-low',
  1084: 'gemini-3-flash-preview',
  1132: 'gemini-3.5-flash-high',
  1133: 'gemini-3.5-flash-high',
  1187: 'gemini-3.5-flash-extra-low',
  1196: 'gemini-3.6-flash',
  1266: 'gemini-3.6-flash',
  1298: 'gemini-3.7-flash-high',
  1299: 'gemini-3.7-flash-medium',
  1300: 'gemini-3.7-flash-low',
  1301: 'gemini-3.7-flash-tiered',
  1318: 'gemini-3.8-flash-high',
  1319: 'gemini-3.8-flash-medium',
  1320: 'gemini-3.8-flash-low',
  1322: 'gemini-3.8-flash-tiered',
  1401: 'claude-opus-5-5-medium',
  1402: 'claude-opus-5-5',
  1403: 'claude-sonnet-5-5-low',
  1404: 'claude-sonnet-5-5-medium',
  1417: 'gemini-4-argon',
  1418: 'gemini-4-argon',
  1419: 'gemini-4-argon',
  1532: 'gemini-4-neon-high',
  1533: 'gemini-4-neon',
  1534: 'gemini-4-neon-low',
  1535: 'gemini-4-neon-xhigh',
  1537: 'gemini-pro-orchestrator-neon',
};

/** ChatModel.labels 中记录面列名的键。 */
const LABEL_MODEL_ENUM = 'model_enum';
const LABEL_KEY = 1;
const LABEL_VALUE = 2;

/** TrajectoryMetadata。 */
const TRAJ_WORKSPACE = 1;
const TRAJ_CREATED_AT = 2;
const TRAJ_WORKSPACE_URI = 7;
/** workspace 消息里的 workspace URI（第 1、2 项通常相同）。 */
const WORKSPACE_PATH = 1;
const WORKSPACE_REMOTE = 2;

interface AntigravityTokens {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
}

interface ParsedGeneration {
  /** protobuf 中稳定且跨 DB 唯一的 responseId，用于去重；缺失时退回 session + 行号。 */
  responseId?: string;
  model: string;
  tokens: AntigravityTokens;
}

interface RowGeneration extends ParsedGeneration {
  /** `gen_metadata.idx`，仅用于 responseId 缺失时的兜底去重身份。 */
  rowIndex: string;
}

interface AntigravitySessionInfo {
  /**
   * session 创建时间。当前版本 protobuf 里没有 generation 级 wall-clock 时间戳，
   * 因此整个 session 的 generation 都按 session 创建时间归属 usage date。
   */
  createdAt: Date | null;
  workspace: string;
}

interface AntigravityBrowserMetadata {
  highlights?: Array<{
    start_time?: string;
    end_time?: string;
  }>;
}

interface AntigravityArtifactMetadata {
  updatedAt?: string;
}

/**
 * 发现本地所有 Antigravity 数据根目录：
 * - 显式传入 `baseDir` 时仅扫描该目录
 * - 否则读取 `ANTIGRAVITY_DATA_DIR`（逗号分隔）或默认目录（`~/.gemini/antigravity*`、`~/.config/antigravity`）
 * - 同时自动发现 T3 Code 托管的 Antigravity 目录：`~/.t3/userdata/providers/antigravity/<hash>/antigravity-acp`
 */
export async function discoverAntigravityRoots(
  baseDir?: string,
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  if (baseDir) return [baseDir];

  const configured = env.ANTIGRAVITY_DATA_DIR
    ?.split(',')
    .map(v => v.trim())
    .filter(Boolean) ?? [];

  const candidates = configured.length > 0
    ? [...configured]
    : [
        ...['antigravity', 'antigravity-cli', 'antigravity-ide', 'antigravity-backup']
          .map(name => join(homeDir, '.gemini', name)),
        join(homeDir, '.config', 'antigravity'),
      ];

  const t3ProvidersDir = join(homeDir, '.t3', 'userdata', 'providers', 'antigravity');
  try {
    const providerEntries = (await readdir(t3ProvidersDir, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of providerEntries) {
      candidates.push(join(t3ProvidersDir, entry.name, 'antigravity-acp'));
    }
  } catch {
    // 未安装 T3 Code 或无 Antigravity provider 目录时跳过。
  }

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const candidate of candidates) {
    let canonical = candidate;
    try {
      canonical = await realpath(candidate);
    } catch {
      // 不存在的目录稍后会被静默跳过，这里按原路径去重。
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    unique.push(candidate);
  }
  return unique;
}

function resolveChannel(root: string): 'cli' | 'ide' {
  const normalized = root.replace(/[\\/]+$/, '');
  return normalized.endsWith('antigravity-cli') || normalized.endsWith('antigravity-acp')
    ? 'cli'
    : 'ide';
}

export async function scanAntigravityDates(
  targetDates: string[],
  baseDir?: string,
  projectAliases?: Record<string, string>,
): Promise<Map<string, IngestBreakdown[]>> {
  const dates = new Set(targetDates);
  const grouped = initDateMap(dates);
  if (dates.size === 0) return finalize(grouped);

  const roots = await discoverAntigravityRoots(baseDir);
  const sessionsByBreakdown = new Map<string, Set<string>>();
  /** 已经处理过的 generation 身份，避免同一 responseId 被多个 DB 重复统计。 */
  const seenIdentities = new Set<string>();
  /** 已经产出真实 usage 的 session，不再计入旧 activity 计数。 */
  const sessionsWithUsage = new Set<string>();

  for (const dir of roots) {
    const channel = resolveChannel(dir);

    for (const dbPath of await listConversationDatabases(join(dir, CONVERSATIONS_DIR))) {
      const sessionId = basename(dbPath, '.db');
      const generations = await readGenerations(dbPath);
      if (generations.length === 0) continue;

      // DB 里已经有真实 usage：这个 session 不再走旧 activity 路径，避免同一个 session
      // 同时被算成 generation 和 activity。
      sessionsWithUsage.add(sessionId);

      const session = await readSessionInfo(dbPath);
      const timestamp = session.createdAt ?? await fileModifiedTs(dbPath);
      if (!timestamp) continue;

      const usageDate = dateKey(timestamp);
      const dayMap = grouped.get(usageDate);
      if (!dayMap) continue;

      const projectFields = session.workspace === 'unknown'
        ? { project: 'unknown', projectDisplay: 'unknown', projectAlias: undefined }
        : resolveProjectFields(session.workspace, projectAliases);

      for (const generation of generations) {
        const identity = generation.responseId
          ? `response:${generation.responseId}`
          : `row:${sessionId}#${generation.rowIndex}`;
        if (seenIdentities.has(identity)) continue;
        seenIdentities.add(identity);

        const modelFields = scannerModelFields(generation.model);
        const provider = inferProviderFromModel(modelFields.model, 'google');
        const breakdownKey = `${provider}|${channel}|${modelFields.model}|${projectFields.project}`;

        accumulate(
          dayMap,
          breakdownKey,
          {
            provider,
            product: 'antigravity',
            channel,
            ...modelFields,
            project: projectFields.project,
            projectDisplay: projectFields.projectDisplay,
            projectAlias: projectFields.projectAlias,
            inputTokens: 0,
            cachedInputTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
          },
          generation.tokens,
        );

        addSession(sessionsByBreakdown, usageDate, breakdownKey, sessionId);
      }
    }
  }

  for (const dir of roots) {
    await collectLegacyActivity(dir, resolveChannel(dir), grouped, sessionsByBreakdown, sessionsWithUsage);
  }
  applySessionCounts(grouped, sessionsByBreakdown);

  return finalize(grouped);
}

/**
 * 日期发现：遍历所有 Antigravity 根目录的 conversations/*.db，读取每个 session 的创建日期。
 * antigravity 的 usage 归属 session createdAt，brain/browser 的 JSON 布局
 * 随 Antigravity 版本变化，不能作为唯一日期来源。
 */
export async function discoverAntigravityDbDates(baseDir?: string): Promise<Set<string>> {
  const roots = await discoverAntigravityRoots(baseDir);
  const dates = new Set<string>();

  for (const dir of roots) {
    for (const dbPath of await listConversationDatabases(join(dir, CONVERSATIONS_DIR))) {
      const session = await readSessionInfo(dbPath);
      const timestamp = session.createdAt ?? await fileModifiedTs(dbPath);
      if (timestamp) dates.add(dateKey(timestamp));
    }
  }

  return dates;
}

async function listConversationDatabases(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  return entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.db'))
    .map(entry => join(dir, entry.name))
    .sort();
}

async function readGenerations(dbPath: string): Promise<RowGeneration[]> {
  // 没有 gen_metadata 表的 DB 不是 Antigravity conversation DB。
  if (!await sqliteHasTable(dbPath, GEN_TABLE)) return [];

  let rows: SqliteRow[];
  try {
    rows = await runSqliteQuery(dbPath, `SELECT idx, data FROM ${GEN_TABLE} ORDER BY idx`);
  } catch {
    // 单个 DB 损坏时跳过，其他 DB 继续扫描。
    return [];
  }

  const generations: RowGeneration[] = [];
  rows.forEach((row, index) => {
    const blob = sqliteBlob(row.data);
    if (!blob) return;
    // 单条 generation 解码失败只跳过这一条。
    const parsed = parseGeneration(blob);
    if (!parsed) return;
    generations.push({ ...parsed, rowIndex: String(row.idx ?? index) });
  });
  return generations;
}

/**
 * 从一条 `GeneratorMetadata` 中取 model 与 token。
 * 拿不到可信 token 时返回 `null`（跳过），绝不给出估算值。
 */
export function parseGeneration(blob: Buffer): ParsedGeneration | null {
  const outer = decodeProtoMessage(blob);
  if (!outer) return null;

  const chatBytes = firstBytes(outer, GEN_CHAT_MODEL);
  if (!chatBytes || chatBytes.length === 0 || chatBytes.length > MAX_CHAT_MODEL_BYTES) return null;

  const chat = decodeProtoMessage(chatBytes);
  if (!chat) return null;

  const usageBytes = firstBytes(chat, CHAT_USAGE);
  if (!usageBytes) return null;
  const usage = decodeProtoMessage(usageBytes);
  if (!usage) return null;

  const modelId = safeVarint(usage, USAGE_MODEL_ID);
  const freshInput = safeVarint(usage, USAGE_FRESH_INPUT) ?? 0;
  const cacheWrite = safeVarint(usage, USAGE_CACHE_WRITE_INPUT) ?? 0;
  const cacheRead = safeVarint(usage, USAGE_CACHE_READ_INPUT) ?? 0;
  const reportedReasoning = safeVarint(usage, USAGE_THINKING_OUTPUT) ?? 0;
  const visibleOutput = safeVarint(usage, USAGE_VISIBLE_OUTPUT);
  const totalOutput = safeVarint(usage, USAGE_TOTAL_OUTPUT) ?? ((visibleOutput ?? 0) + reportedReasoning);
  const output = visibleOutput === undefined
    ? Math.max(0, totalOutput - reportedReasoning)
    : Math.min(visibleOutput, totalOutput);
  const reasoning = Math.max(0, totalOutput - output);

  // 没有任何真实 token 信号的记录是空 generation 存根（常只含 modelId），跳过。
  if (freshInput + cacheWrite + cacheRead + totalOutput === 0) return null;

  return {
    responseId: readText(usage, USAGE_RESPONSE_ID),
    model: parseModel(chat, modelId),
    tokens: {
      input: freshInput,
      cached: cacheRead,
      cacheWrite,
      output,
      reasoning,
    },
  };
}

function parseModel(chat: ProtoMessage, usageModelId?: number): string {
  const direct = readText(chat, CHAT_MODEL_ID);
  if (direct) return direct;

  // 少数记录只在 labels 里留下匿名占位符（如 MODEL_PLACEHOLDER_M318）。保留原始值，
  // 不做 alias 猜测：模型规范化与定价统一交给 shared/pricing。
  for (const label of allBytes(chat, CHAT_LABELS)) {
    const entry = decodeProtoMessage(label);
    if (!entry) continue;
    if (readText(entry, LABEL_KEY) !== LABEL_MODEL_ENUM) continue;
    const value = readText(entry, LABEL_VALUE);
    if (value) return value;
  }

  if (usageModelId && usageModelId > 0) {
    return ANTIGRAVITY_MODEL_IDS[usageModelId] ?? `antigravity-model-${usageModelId}`;
  }

  return 'unknown';
}

async function readSessionInfo(dbPath: string): Promise<AntigravitySessionInfo> {
  const fallback: AntigravitySessionInfo = { createdAt: null, workspace: 'unknown' };

  let rows: SqliteRow[];
  try {
    rows = await runSqliteQuery(dbPath, `SELECT data FROM ${TRAJECTORY_BLOB_TABLE} LIMIT 1`);
  } catch {
    return fallback;
  }
  if (rows.length === 0) return fallback;

  const blob = sqliteBlob(rows[0].data);
  if (!blob) return fallback;

  const message = decodeProtoMessage(blob);
  if (!message) return fallback;

  return {
    createdAt: parseProtoTimestamp(firstBytes(message, TRAJ_CREATED_AT)),
    workspace: parseWorkspace(message) ?? 'unknown',
  };
}

/** `{1: seconds, 2: nanos}` → Date（UTC）。 */
function parseProtoTimestamp(bytes?: Buffer): Date | null {
  if (!bytes) return null;

  const message = decodeProtoMessage(bytes);
  if (!message) return null;

  const seconds = safeVarint(message, 1);
  const nanos = safeVarint(message, 2) ?? 0;
  if (seconds === undefined || nanos > 999_999_999) return null;

  const ms = seconds * 1000 + Math.floor(nanos / 1e6);
  if (!Number.isFinite(ms) || ms < MIN_EPOCH_MS) return null;

  return parseTs(ms);
}

function parseWorkspace(message: ProtoMessage): string | undefined {
  const nested = firstBytes(message, TRAJ_WORKSPACE);
  if (nested) {
    const workspace = decodeProtoMessage(nested);
    if (workspace) {
      const uri = readText(workspace, WORKSPACE_PATH) ?? readText(workspace, WORKSPACE_REMOTE);
      const decoded = decodeFileUri(uri);
      if (decoded) return decoded;
    }
  }

  return decodeFileUri(readText(message, TRAJ_WORKSPACE_URI));
}

function decodeFileUri(raw?: string): string | undefined {
  if (!raw) return undefined;
  const stripped = raw.replace(/^file:\/\//, '');
  if (!stripped) return undefined;

  let decoded: string;
  try {
    decoded = decodeURIComponent(stripped);
  } catch {
    decoded = stripped;
  }

  // `file:///C:/work` 的盘符路径本身不包含前导斜杠；POSIX 路径的前导斜杠是路径的一部分。
  return /^\/[A-Za-z]:/.test(decoded) ? decoded.slice(1) : decoded;
}

/**
 * 旧 activity 兜底：`brain/<session>` 与 `browser_recordings/<session>` 的 metadata
 * 只提供 session 级信息，没有 token 字段。仅对“没有解析出任何真实 generation”的
 * session 生效，因此同一个 session 不会被重复计算 event。
 */
async function collectLegacyActivity(
  dir: string,
  channel: 'cli' | 'ide',
  grouped: ReturnType<typeof initDateMap>,
  sessionsByBreakdown: Map<string, Set<string>>,
  sessionsWithUsage: Set<string>,
): Promise<void> {
  const sessionDates = new Map<string, Date>();
  await collectBrainSessionDates(join(dir, 'brain'), sessionDates);
  await collectBrowserSessionDates(join(dir, 'browser_recordings'), sessionDates);

  const modelFields = scannerModelFields(undefined);

  for (const [sessionId, timestamp] of sessionDates) {
    if (sessionsWithUsage.has(sessionId)) continue;

    const usageDate = dateKey(timestamp);
    const dayMap = grouped.get(usageDate);
    if (!dayMap) continue;

    const breakdownKey = `google|${channel}|${modelFields.model}|unknown`;
    accumulate(
      dayMap,
      breakdownKey,
      {
        provider: 'google',
        product: 'antigravity',
        channel,
        ...modelFields,
        project: 'unknown',
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
      },
      { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0 },
    );

    addSession(sessionsByBreakdown, usageDate, breakdownKey, sessionId);
  }
}

async function collectBrainSessionDates(dir: string, sessionDates: Map<string, Date>): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const taskMetadata = await readJson<AntigravityArtifactMetadata>(join(dir, entry.name, 'task.md.metadata.json'));
    const timestamp = parseTs(taskMetadata?.updatedAt);
    if (!timestamp) continue;

    upsertSessionDate(sessionDates, entry.name, timestamp);
  }
}

async function collectBrowserSessionDates(dir: string, sessionDates: Map<string, Date>): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const metadata = await readJson<AntigravityBrowserMetadata>(join(dir, entry.name, 'metadata.json'));
    const timestamp = parseTs(metadata?.highlights?.[0]?.start_time ?? metadata?.highlights?.[0]?.end_time);
    if (!timestamp) continue;

    upsertSessionDate(sessionDates, entry.name, timestamp);
  }
}

function addSession(
  sessionsByBreakdown: Map<string, Set<string>>,
  usageDate: string,
  breakdownKey: string,
  sessionId: string,
): void {
  const key = `${usageDate}\0${breakdownKey}`;
  const sessions = sessionsByBreakdown.get(key) ?? new Set<string>();
  sessions.add(sessionId);
  sessionsByBreakdown.set(key, sessions);
}

function applySessionCounts(
  grouped: ReturnType<typeof initDateMap>,
  sessionsByBreakdown: Map<string, Set<string>>,
): void {
  for (const [key, sessions] of sessionsByBreakdown) {
    const separator = key.indexOf('\0');
    const breakdown = grouped.get(key.slice(0, separator))?.get(key.slice(separator + 1));
    if (breakdown) breakdown.sessionCount = sessions.size;
  }
}

async function readJson<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(filePath, 'utf-8')) as T;
  } catch {
    return null;
  }
}

function upsertSessionDate(sessionDates: Map<string, Date>, sessionId: string, timestamp: Date): void {
  const existing = sessionDates.get(sessionId);
  if (!existing || timestamp < existing) {
    sessionDates.set(sessionId, timestamp);
  }
}

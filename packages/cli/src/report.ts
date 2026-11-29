import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { calculateCost, canonicalizeModel, PRICING_VERSION, type IngestBreakdown, type PricingCatalog } from '@aiusage/shared';
import { scanDates } from './scan.js';
import { discoverAntigravityDbDates, discoverAntigravityRoots } from './scanners/antigravity.js';
import { parseTs, dateKey, fileModifiedTs } from './scanners/utils.js';
import { collectCodexSessionFiles, getCodexBaseDir, readCodexSessionLines } from './scanners/codex.js';
import { resolveKimiCodeHome } from './scanners/kimi.js';
import {
  resolveTokscaleTraeCacheDir,
  resolveTraeIntlCacheDir,
  resolveTraeNativeCacheDir,
} from './scanners/trae.js';
import { discoverOpenCodeUsageDates } from './scanners/opencode.js';
import { resolvePiSessionDirs } from './scanners/pi.js';
import { getClaudeProjectDirs } from './scanners/claude-paths.js';
import type { PricingInfo } from './pricing.js';

export type ReportRange = '7d' | '1m' | '3m' | '6m' | 'all' | 'today';

interface Totals {
  eventCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

interface DailySummary extends Totals {
  usageDate: string;
}

interface SourceSummary extends Totals {
  source: string;
}

interface ModelSummary extends Totals {
  source: string;
  model: string;
}

export interface LocalReport {
  range: ReportRange;
  rangeLabel: string;
  startDate?: string;
  endDate?: string;
  requestedDays: number;
  daysWithData: number;
  totals: Totals;
  daily: DailySummary[];
  bySource: SourceSummary[];
  byModel: ModelSummary[];
  pricing: PricingInfo;
  pricingWarnings: string[];
  tools?: string[];
}

interface BuildReportOptions {
  projectAliases?: Record<string, string>;
  opencodeDbPaths?: readonly string[];
  /** 直接传入日期列表时忽略 range 参数 */
  dates?: string[];
  tools?: readonly string[];
  pricingCatalog?: PricingCatalog;
  pricingInfo?: PricingInfo;
}

export async function buildLocalReport(
  range: ReportRange,
  options: BuildReportOptions = {},
): Promise<LocalReport> {
  const requestedDates = options.dates
    ? options.dates
    : range === 'all'
    ? await discoverAllDates(options.tools, options.opencodeDbPaths)
    : range === 'today'
    ? [toDateKey(getTodayLocalDate())]
    : buildPresetDates(range);

  const daily: DailySummary[] = [];
  const totals = createEmptyTotals();
  const bySource = new Map<string, Totals>();
  const byModel = new Map<string, Totals>();
  const pricingWarnings = new Set<string>(options.pricingInfo?.warnings ?? []);
  let daysWithData = 0;

  const results = await scanDates(requestedDates, {
    projectAliases: options.projectAliases,
    opencodeDbPaths: options.opencodeDbPaths,
    tools: options.tools,
    pricingCatalog: options.pricingCatalog,
  });

  for (const result of results) {
    const usageDate = result.usageDate;
    const dayTotals = withTotalTokens(result.totals);
    const hasData = result.breakdowns.length > 0 || dayTotals.eventCount > 0 || dayTotals.totalTokens > 0;

    if (hasData) {
      daysWithData += 1;

      for (const breakdown of result.breakdowns) {
        const breakdownTotals = toBreakdownTotals(breakdown, pricingWarnings, usageDate, options.pricingCatalog);
        dayTotals.estimatedCostUsd += breakdownTotals.estimatedCostUsd;
        mergeTotals(totals, breakdownTotals);
        mergeTotals(getOrCreate(bySource, `${breakdown.provider}/${breakdown.product}`), breakdownTotals);
        const canonicalModel = canonicalizeModel(breakdown.rawModel ?? breakdown.model);
        mergeTotals(
          getOrCreate(byModel, `${breakdown.provider}/${breakdown.product}|${canonicalModel}`),
          breakdownTotals,
        );
      }
    }

    if (range !== 'all' || hasData) {
      daily.push({ usageDate, ...dayTotals });
    }
  }

  const sortedDates = requestedDates.slice().sort();
  return {
    range,
    rangeLabel: getRangeLabel(range),
    startDate: sortedDates[0],
    endDate: sortedDates[sortedDates.length - 1],
    requestedDays: requestedDates.length,
    daysWithData,
    totals,
    daily,
    bySource: [...bySource.entries()]
      .map(([source, summary]) => ({ source, ...summary }))
      .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.totalTokens - a.totalTokens),
    byModel: [...byModel.entries()]
      .map(([key, summary]) => {
        const [source, model] = key.split('|');
        return { source, model, ...summary };
      })
      .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.totalTokens - a.totalTokens),
    pricing: options.pricingInfo ?? {
      source: 'bundled',
      version: options.pricingCatalog?.version ?? 'bundled',
    },
    pricingWarnings: [...pricingWarnings].sort(),
    ...(options.tools ? { tools: [...options.tools] } : {}),
  };
}

export function parseReportRange(value: string | boolean | undefined, today?: boolean): ReportRange {
  if (today) return 'today';
  if (value === undefined || value === true) return '7d';
  if (value === '7d' || value === '1m' || value === '3m' || value === '6m' || value === 'all' || value === 'today') return value;
  throw new Error('--range 仅支持 7d、1m、3m、6m、all、today');
}

function getRangeLabel(range: ReportRange): string {
  switch (range) {
    case '7d':
      return '最近 7 天';
    case '1m':
      return '最近 30 天';
    case '3m':
      return '最近 90 天';
    case '6m':
      return '最近 180 天';
    case 'all':
      return '全部历史';
    case 'today':
      return '今天';
  }
}

function buildPresetDates(range: Exclude<ReportRange, 'all' | 'today'>): string[] {
  const days = range === '7d' ? 7 : range === '1m' ? 30 : range === '3m' ? 90 : 180;
  const today = getTodayLocalDate();
  const result: string[] = [];

  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const day = new Date(today);
    day.setDate(today.getDate() - offset);
    result.push(toDateKey(day));
  }

  return result;
}

async function discoverAllDates(tools?: readonly string[], opencodeDbPaths?: readonly string[]): Promise<string[]> {
  const dates = new Set<string>();
  const home = homedir();
  const selected = tools ? new Set(tools) : null;
  const includes = (...products: string[]) => !selected || products.some(product => selected.has(product));
  const discoveries: Array<Promise<void>> = [];

  if (includes('claude-code')) discoveries.push(discoverClaudeDates(dates));
  if (includes('codex')) discoveries.push(discoverCodexDates(dates));
  if (includes('gemini-cli')) discoveries.push(discoverGeminiDates(dates));
  if (includes('copilot-vscode')) discoveries.push(discoverCopilotVscodeDates(dates));
  if (includes('antigravity')) discoveries.push(discoverAntigravityDates(dates));
  if (includes('copilot-cli')) {
    discoveries.push(discoverGenericJsonlDates(join(home, '.copilot', 'session-state'), dates));
    discoveries.push(discoverGenericJsonlDates(join(home, '.copilot', 'otel'), dates));
  }
  if (includes('qwen-code')) {
    discoveries.push(discoverGenericJsonlDates(join(home, '.qwen', 'tmp'), dates));
    discoveries.push(discoverGenericJsonlDates(join(home, '.qwen', 'projects'), dates));
  }
  if (includes('kimi-code')) {
    discoveries.push(discoverGenericJsonlDates(join(home, '.kimi', 'sessions'), dates));
    discoveries.push(discoverGenericJsonlDates(join(resolveKimiCodeHome(home), 'sessions'), dates));
  }
  if (includes('amp')) discoveries.push(discoverGenericJsonDates(join(home, '.local', 'share', 'amp', 'threads'), dates));
  if (includes('droid')) discoveries.push(discoverGenericJsonDates(join(home, '.factory', 'sessions'), dates));
  if (includes('opencode')) discoveries.push(discoverOpenCodeUsageDates({ dbPaths: opencodeDbPaths }).then(found => { found.forEach(date => dates.add(date)); }));
  if (includes('pi')) {
    for (const sessionDir of resolvePiSessionDirs()) {
      discoveries.push(discoverGenericJsonlDates(sessionDir, dates));
    }
  }
  if (includes('grok-build')) discoveries.push(discoverGenericJsonlDates(join(process.env.GROK_HOME?.trim() ?? join(home, '.grok'), 'sessions'), dates));
  if (includes('trae-cn', 'trae')) discoveries.push(discoverGenericJsonDates(resolveTraeNativeCacheDir(home), dates));
  if (includes('trae-intl', 'trae')) {
    discoveries.push(discoverGenericJsonDates(resolveTraeIntlCacheDir(home), dates));
    discoveries.push(discoverGenericJsonDates(resolveTokscaleTraeCacheDir(home), dates));
  }

  await Promise.all(discoveries);
  const explicitCopilotOtel = process.env.COPILOT_OTEL_FILE_EXPORTER_PATH?.trim();
  if (explicitCopilotOtel && includes('copilot-cli')) await discoverJsonlFileDates(explicitCopilotOtel, dates);
  return [...dates].sort();
}

/** 通用：递归扫描 .jsonl 文件，逐行提取 timestamp */
async function discoverGenericJsonlDates(baseDir: string, dates: Set<string>): Promise<void> {
  const files: string[] = [];
  await walkForFiles(baseDir, '.jsonl', files);
  for (const filePath of files) {
    const content = await safeReadUtf8(filePath);
    if (!content) continue;
    let foundDate = false;
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      let record: unknown;
      try { record = JSON.parse(line) as unknown; } catch { continue; }
      foundDate = collectRecordDates(record, dates) || foundDate;
    }
    if (!foundDate) await addFileModifiedDate(filePath, dates);
  }
}

async function discoverJsonlFileDates(filePath: string, dates: Set<string>): Promise<void> {
  const content = await safeReadUtf8(filePath);
  if (!content) return;
  let foundDate = false;
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      foundDate = collectRecordDates(JSON.parse(line) as unknown, dates) || foundDate;
    } catch { /* skip malformed rows */ }
  }
  if (!foundDate) await addFileModifiedDate(filePath, dates);
}

/** 通用：递归扫描 .json 文件，从顶层或 messages 提取 timestamp */
async function discoverGenericJsonDates(baseDir: string, dates: Set<string>): Promise<void> {
  const files: string[] = [];
  await walkForFiles(baseDir, '.json', files);
  for (const filePath of files) {
    const content = await safeReadUtf8(filePath);
    if (!content) continue;
    let data: unknown;
    try { data = JSON.parse(content) as unknown; } catch { continue; }
    if (Array.isArray(data) && data.length === 0) continue;
    const foundDate = Array.isArray(data)
      ? data.reduce((found, row) => collectRecordDates(row, dates) || found, false)
      : collectRecordDates(data, dates);
    if (!foundDate) await addFileModifiedDate(filePath, dates);
  }
}

function collectRecordDates(record: unknown, dates: Set<string>): boolean {
  if (!isRecord(record)) return false;
  let found = false;
  const time = asRecord(record.time);
  const data = asRecord(record.data);
  const set = asRecord(record.$set);
  const usageLedger = asRecord(record.usageLedger);
  const candidates = [
    record.timestamp, record.time, record.created_at, record.createTime, record.startTime,
    record.lastUpdated, record.created, record.providerLockTimestamp, record.endTime,
    record.hrTime, record._hrTime, record.observedTimestamp, record.timeUnixNano,
    record.usage_time,
    time?.created,
  ];
  for (const value of candidates) {
    const ts = parseStructuredTs(value);
    if (ts) {
      dates.add(dateKey(ts));
      found = true;
    }
  }
  const nestedRows = [
    ...recordArray(record, 'messages'),
    ...recordArray(record, 'history'),
    ...recordArray(data, 'messages'),
    ...recordArray(data, 'history'),
    ...recordArray(set, 'messages'),
    ...recordArray(usageLedger, 'events'),
    ...recordArray(record, 'events'),
  ];
  for (const row of nestedRows) found = collectRecordDates(row, dates) || found;
  return found;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function recordArray(record: Record<string, unknown> | undefined, key: string): Record<string, unknown>[] {
  if (!record || !Array.isArray(record[key])) return [];
  return record[key].filter(isRecord);
}

function parseStructuredTs(value: unknown): Date | null {
  if (Array.isArray(value) && value.length > 0) {
    const seconds = Number(value[0]);
    const nanos = Number(value[1] ?? 0);
    if (Number.isFinite(seconds) && Number.isFinite(nanos)) {
      return parseTs(seconds * 1_000 + nanos / 1_000_000);
    }
  }
  if (typeof value === 'number' || (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value))) {
    const raw = Number(value);
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const abs = Math.abs(raw);
    const millis = abs >= 1e17 ? raw / 1e6 : abs >= 1e14 ? raw / 1e3 : raw;
    return parseTs(millis);
  }
  return parseTs(value as string | number | undefined);
}

async function addFileModifiedDate(filePath: string, dates: Set<string>): Promise<void> {
  const timestamp = await fileModifiedTs(filePath);
  if (timestamp) dates.add(dateKey(timestamp));
}

async function walkForFiles(dir: string, ext: string, result: string[]): Promise<void> {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkForFiles(fullPath, ext, result);
    } else if (entry.name.endsWith(ext)) {
      result.push(fullPath);
    }
  }
}

async function discoverGeminiDates(dates: Set<string>): Promise<void> {
  const baseDir = join(homedir(), '.gemini', 'tmp');
  const files: string[] = [];
  await walkForGeminiJsonl(baseDir, files);

  for (const filePath of files) {
    const content = await safeReadUtf8(filePath);
    if (!content) continue;

    let session:
      | { timestamp?: string | number; createTime?: string | number; startTime?: string | number; messages?: { timestamp?: string | number; createTime?: string | number }[]; history?: { timestamp?: string | number; createTime?: string | number }[]; data?: { createTime?: string | number; messages?: { timestamp?: string | number; createTime?: string | number }[]; history?: { timestamp?: string | number; createTime?: string | number }[] } }
      | Array<{ timestamp?: string | number }>;
    try {
      session = JSON.parse(content);
    } catch {
      continue;
    }

    if (Array.isArray(session)) {
      for (const row of session) {
        const ts = parseTimestamp(row.timestamp);
        if (ts) dates.add(toDateKey(ts));
      }
      continue;
    }

    const topLevelTs = parseTimestamp(session.timestamp ?? session.createTime ?? session.startTime ?? session.data?.createTime);
    if (topLevelTs) dates.add(toDateKey(topLevelTs));

    const messages = [
      ...(session.messages ?? []),
      ...(session.history ?? []),
      ...(session.data?.messages ?? []),
      ...(session.data?.history ?? []),
    ];
    for (const msg of messages) {
      const ts = parseTimestamp(msg.timestamp ?? msg.createTime);
      if (ts) {
        dates.add(toDateKey(ts));
      }
    }
  }
}

async function walkForGeminiJsonl(dir: string, result: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkForGeminiJsonl(fullPath, result);
    } else if (entry.name.endsWith('.json')) {
      result.push(fullPath);
    }
  }
}

async function discoverCopilotVscodeDates(dates: Set<string>): Promise<void> {
  const home = homedir();
  const logFiles: string[] = [];
  await walkForFiles(join(home, 'Library', 'Application Support', 'Code', 'logs'), '.log', logFiles);
  for (const filePath of logFiles) {
    if (basename(filePath) !== 'GitHub Copilot Chat.log') continue;
    const content = await safeReadUtf8(filePath);
    if (!content) continue;
    for (const line of content.split('\n')) {
      if (!line.includes('ccreq:') || !line.includes('| success |')) continue;
      const ts = parseTimestamp(line.match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+)/)?.[1]?.replace(' ', 'T'));
      if (ts) dates.add(toDateKey(ts));
    }
  }

  const sessionFiles: string[] = [];
  await walkForFiles(join(home, 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage'), '.json', sessionFiles);
  for (const filePath of sessionFiles) {
    if (basename(dirname(filePath)) !== 'chatSessions') continue;
    const content = await safeReadUtf8(filePath);
    if (!content) continue;
    let session: { requests?: Array<{ timestamp?: string | number; response?: unknown[]; result?: { errorDetails?: { responseIsIncomplete?: boolean } } }> };
    try {
      session = JSON.parse(content);
    } catch {
      continue;
    }
    for (const request of session.requests ?? []) {
      if ((request.response?.length ?? 0) === 0) continue;
      if (request.result?.errorDetails?.responseIsIncomplete) continue;
      const ts = parseTimestamp(request.timestamp);
      if (ts) dates.add(toDateKey(ts));
    }
  }
}

async function discoverAntigravityDates(dates: Set<string>): Promise<void> {
  const home = homedir();

  // 新版 Antigravity 的真实 usage 存于 conversations/*.db（gen_metadata），
  // 日期按 session createdAt 归属；brain/browser_recordings 的 JSON 布局随版本变化，
  // 不能作为唯一日期来源，仅作旧版本兼容补充。
  for (const dbDate of await discoverAntigravityDbDates()) {
    dates.add(dbDate);
  }

  const brainFiles: string[] = [];
  const browserFiles: string[] = [];
  for (const root of await discoverAntigravityRoots(undefined, home)) {
    await walkForFiles(join(root, 'brain'), '.json', brainFiles);
    await walkForFiles(join(root, 'browser_recordings'), '.json', browserFiles);
  }

  for (const filePath of brainFiles) {
    if (basename(filePath) !== 'task.md.metadata.json') continue;
    const content = await safeReadUtf8(filePath);
    if (!content) continue;
    let data: { updatedAt?: string | number };
    try {
      data = JSON.parse(content);
    } catch {
      continue;
    }
    const ts = parseTimestamp(data.updatedAt);
    if (ts) dates.add(toDateKey(ts));
  }

  for (const filePath of browserFiles) {
    if (basename(filePath) !== 'metadata.json') continue;
    const content = await safeReadUtf8(filePath);
    if (!content) continue;
    let data: { highlights?: Array<{ start_time?: string | number; end_time?: string | number }> };
    try {
      data = JSON.parse(content);
    } catch {
      continue;
    }
    const ts = parseTimestamp(data.highlights?.[0]?.start_time ?? data.highlights?.[0]?.end_time);
    if (ts) dates.add(toDateKey(ts));
  }
}

async function discoverClaudeDates(dates: Set<string>): Promise<void> {
  for (const baseDir of getClaudeProjectDirs()) {
    let projectDirs: string[];
    try {
      projectDirs = await readdir(baseDir);
    } catch {
      continue;
    }

    for (const projectDir of projectDirs) {
      const jsonlFiles: string[] = [];
      try {
        await walkForClaudeJsonl(join(baseDir, projectDir), jsonlFiles);
      } catch {
        continue;
      }

      for (const filePath of jsonlFiles) {
        const content = await safeReadUtf8(filePath);
        if (!content) continue;

        for (const line of content.split('\n')) {
          if (!line.trim()) continue;
          let record: { timestamp?: string };
          try {
            record = JSON.parse(line);
          } catch {
            continue;
          }
          const ts = parseTimestamp(record.timestamp);
          if (ts) dates.add(toDateKey(ts));
        }
      }
    }
  }
}

async function discoverCodexDates(dates: Set<string>): Promise<void> {
  const baseDir = getCodexBaseDir();
  const files = await collectCodexSessionFiles(baseDir);

  for (const filePath of files) {
    for await (const line of readCodexSessionLines(filePath)) {
      if (!line.trim()) continue;
      let record: { type?: string; timestamp?: string; payload?: { type?: string } };
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record.type !== 'event_msg' || record.payload?.type !== 'token_count') continue;
      const ts = parseTimestamp(record.timestamp);
      if (ts) dates.add(toDateKey(ts));
    }
  }
}

async function walkForClaudeJsonl(dir: string, result: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkForClaudeJsonl(fullPath, result);
    } else if (entry.name.endsWith('.jsonl')) {
      result.push(fullPath);
    }
  }
}

async function safeReadUtf8(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf-8');
  } catch {
    return null;
  }
}

function parseTimestamp(value?: string | number): Date | null {
  if (value === undefined || value === null || value === '') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function getTodayLocalDate(): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function toDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getOrCreate(map: Map<string, Totals>, key: string): Totals {
  const existing = map.get(key);
  if (existing) return existing;
  const next = createEmptyTotals();
  map.set(key, next);
  return next;
}

function withTotalTokens(totals: Omit<Totals, 'totalTokens' | 'estimatedCostUsd'>): Totals {
  return {
    ...totals,
    totalTokens:
      totals.inputTokens +
      totals.cachedInputTokens +
      totals.cacheWriteTokens +
      totals.outputTokens +
      totals.reasoningOutputTokens,
    estimatedCostUsd: 0,
  };
}

function createEmptyTotals(): Totals {
  return {
    eventCount: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
  };
}

function mergeTotals(target: Totals, source: Totals): Totals {
  target.eventCount += source.eventCount;
  target.inputTokens += source.inputTokens;
  target.cachedInputTokens += source.cachedInputTokens;
  target.cacheWriteTokens += source.cacheWriteTokens;
  target.outputTokens += source.outputTokens;
  target.reasoningOutputTokens += source.reasoningOutputTokens;
  target.totalTokens += source.totalTokens;
  target.estimatedCostUsd += source.estimatedCostUsd;
  return target;
}

function toBreakdownTotals(
  breakdown: IngestBreakdown,
  warnings: Set<string>,
  usageDate: string,
  pricingCatalog?: PricingCatalog,
): Totals {
  const estimatedCostUsd = calculateBreakdownCost(breakdown, warnings, pricingCatalog, usageDate);
  return {
    eventCount: breakdown.eventCount,
    inputTokens: breakdown.inputTokens,
    cachedInputTokens: breakdown.cachedInputTokens,
    cacheWriteTokens: breakdown.cacheWriteTokens,
    outputTokens: breakdown.outputTokens,
    reasoningOutputTokens: breakdown.reasoningOutputTokens,
    totalTokens:
      breakdown.inputTokens +
      breakdown.cachedInputTokens +
      breakdown.cacheWriteTokens +
      breakdown.outputTokens +
      breakdown.reasoningOutputTokens,
    estimatedCostUsd,
  };
}

/**
 * 计算单个 breakdown 的成本：
 * 1. Explicit supplier actuals are retained; client estimates remain sidecar evidence.
 * 2. Catalog estimates are reused only when their version and per-request semantics match.
 * 3. 否则委托给 @aiusage/shared 的 calculateCost
 *
 * 失败/估算情况注入 warning 给上层报告展示。
 */
export function calculateBreakdownCost(
  breakdown: IngestBreakdown,
  warnings: Set<string>,
  pricingCatalog?: PricingCatalog,
  usageDate?: string,
): number {
  const effectivePricingVersion = pricingCatalog?.version ?? PRICING_VERSION;
  const pricingModelKey = breakdown.pricingModelKey?.trim() || breakdown.model;
  const rawModel = breakdown.rawModel ?? breakdown.model;
  const isCodex = breakdown.product === 'codex';
  const hasPerRequestEvidence = breakdown.costEvidence === 'per_request';
  const effectiveModelKey = isCodex && !hasPerRequestEvidence
    ? pricingModelKey.replace(/-(fast|priority)$/i, '')
    : pricingModelKey;
  const outputIncludesReasoning = breakdown.outputTokensIncludesReasoning
    ?? (isCodex && ['openai', 'openai-codex', 'openai_codex'].includes(String(breakdown.provider)));
  const sourceCostMatchesCatalog =
    breakdown.pricingVersion === effectivePricingVersion;
  const providerReportedCost = breakdown.costSource === 'provider_actual';
  const sameVersionRequestEstimate = breakdown.costSource === 'catalog_estimate'
    && breakdown.costEvidence === 'per_request'
    && !outputIncludesReasoning;
  if (breakdown.costUSD != null && breakdown.costUSD >= 0
    && (providerReportedCost
      || (sameVersionRequestEstimate && sourceCostMatchesCatalog))) {
    return breakdown.costUSD;
  }

  const result = calculateCost(
    breakdown.provider,
    breakdown.product,
    effectiveModelKey,
    {
      inputTokens: breakdown.inputTokens,
      cachedInputTokens: breakdown.cachedInputTokens,
      cacheWriteTokens: breakdown.cacheWriteTokens,
      cacheWrite5mTokens: breakdown.cacheWrite5mTokens,
      cacheWrite1hTokens: breakdown.cacheWrite1hTokens,
      outputTokens: breakdown.outputTokens,
      reasoningOutputTokens: outputIncludesReasoning ? 0 : breakdown.reasoningOutputTokens,
    },
    {
      requestCount: breakdown.eventCount,
      catalog: pricingCatalog,
      usageDate,
      costEvidence: isCodex && !hasPerRequestEvidence ? 'assumed_standard' : breakdown.costEvidence,
    },
  );

  if (result.costStatus === 'unavailable') {
    warnings.add(`${breakdown.provider}/${breakdown.product}/${rawModel} 暂无定价配置，已跳过成本估算。`);
  } else if (result.costStatus === 'estimated' && isCodex && !hasPerRequestEvidence) {
    warnings.add(`${rawModel} 缺少请求级服务等级证据，按 standard 价格估算。`);
  } else if (result.costStatus === 'estimated' && result.resolvedModel && result.resolvedModel !== pricingModelKey) {
    warnings.add(`${rawModel} 已按 ${result.resolvedModel} 的公开单价估算。`);
  } else if (result.costStatus === 'estimated' && result.matchedTierIndex !== undefined && breakdown.eventCount > 1) {
    warnings.add(`${rawModel} 的阶梯价格已按每事件平均输入量估算。`);
  }

  return result.estimatedCostUsd;
}

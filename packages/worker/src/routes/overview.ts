import { CACHE_PRESETS, jsonCached, jsonError, jsonNoStore } from "../utils/response.js";
import {
	resolvePublicProjectFilter,
	toPublicInteractionItems,
	toPublicProjectIdentity,
} from "../utils/privacy.js";
import { prepareDashboardQuery } from "../utils/sql.js";
import type { Env } from "../types.js";
import {
	canonicalProviderSqlExpression,
	canonicalizeModel,
	canonicalizeProvider,
	displayModelName,
	type OverviewComparisonPayload,
	type ProviderDailyTrendItem,
} from "@aiusage/shared";
import {
	canonicalModelValue,
	mergeCanonicalModelRows,
	parseRawModelValues,
	selectCanonicalModelValues,
} from "../utils/model-aggregation.js";

const LEGACY_CODEX_REASONING_INCLUDED_SQL = `
  b.product = 'codex'
  AND b.provider IN ('openai', 'openai-codex', 'openai_codex')
  AND COALESCE(b.output_tokens_includes_reasoning, 1) != 0
`;
export const EFFECTIVE_OUTPUT_TOKENS_SQL = `CASE
  WHEN ${LEGACY_CODEX_REASONING_INCLUDED_SQL}
    THEN MAX(COALESCE(b.output_tokens, 0) - COALESCE(b.reasoning_output_tokens, 0), 0)
  ELSE COALESCE(b.output_tokens, 0)
END`;
export const TOTAL_TOKENS_SQL = `
  COALESCE(b.input_tokens, 0) +
  COALESCE(b.cached_input_tokens, 0) +
  COALESCE(b.cache_write_tokens, 0) +
  ${EFFECTIVE_OUTPUT_TOKENS_SQL} +
  COALESCE(b.reasoning_output_tokens, 0)
`;

const PRICED_ROW_SQL = "b.cost_status != 'unavailable' AND b.cost_source != 'legacy_unknown'";
const PROJECT_DISPLAY_SQL = `COALESCE(b.project_alias, b.project_display)`;
const ACTIVITY_PROJECT_DISPLAY_SQL = `COALESCE(a.project_alias, a.project_display)`;
const PROVIDER_SQL = canonicalProviderSqlExpression("b.provider", "b.model");
const RAW_MODEL_SQL = `COALESCE(
  CASE WHEN json_valid(b.extra_metrics_json)
    THEN json_extract(b.extra_metrics_json, '$.raw_model')
  END,
  b.model
)`;
// Keep raw-model arrays without joining json_each to the money/token rows.
const RAW_MODELS_SQL = `json_group_array(DISTINCT json(COALESCE(
  CASE WHEN json_valid(b.extra_metrics_json) THEN
    CASE WHEN json_type(b.extra_metrics_json, '$.raw_models') = 'array'
      THEN json_extract(b.extra_metrics_json, '$.raw_models') END
  END,
  json_array(${RAW_MODEL_SQL})
))) AS raw_models`;
const ACTIVITY_PROVIDER_SQL = canonicalProviderSqlExpression("a.provider");

type FilterKey =
	| "deviceId"
	| "provider"
	| "product"
	| "channel"
	| "model"
	| "project";

export interface DashboardFilters {
	minDate: string | null;
	maxDate: string | null;
	rangeDays: number | null;
	range: string;
	deviceId: string[];
	provider: string[];
	product: string[];
	channel: string[];
	model: string[];
	project: string[];
	/** 默认 true；false 仅用于排查 raw model。 */
	mergeModelAliases?: boolean;
	/** canonical filter 已解析出的数据库 pricing model 值。 */
	modelDatabaseValues?: string[];
}

export interface WhereParts {
	whereClause: string;
	params: (string | number)[];
}

interface FacetItem {
	value: string;
	label: string;
	estimatedCostUsd: number;
	eventCount: number;
	rawModels?: string[];
	aliasCount?: number;
}

export function buildModelAggregationQuery(
	whereClause: string,
	mergeModelAliases = true,
): string {
	const modelExpression = mergeModelAliases ? "b.model" : RAW_MODEL_SQL;
	return `
      SELECT
        ${modelExpression} AS value,
        ${mergeModelAliases ? `${RAW_MODELS_SQL},` : ""}
        COUNT(*) AS total_rows,
        SUM(CASE WHEN ${PRICED_ROW_SQL} THEN 1 ELSE 0 END) AS priced_rows,
        SUM(CASE WHEN ${PRICED_ROW_SQL} THEN b.estimated_cost_usd ELSE 0 END) AS known_usd,
        COALESCE(SUM(b.estimated_cost_usd), 0) AS estimated_cost_usd,
        COALESCE(SUM(b.event_count), 0) AS event_count,
        COALESCE(SUM(${TOTAL_TOKENS_SQL}), 0) AS total_tokens
      FROM daily_usage_breakdown b
      ${whereClause}
      GROUP BY ${modelExpression}
      ORDER BY total_tokens DESC, value ASC
    `;
}

export function buildSankeyQuery(
	whereClause: string,
	mergeModelAliases = true,
): string {
	const modelExpression = mergeModelAliases ? "b.model" : RAW_MODEL_SQL;
	const modelSelect = mergeModelAliases ? "b.model" : `${RAW_MODEL_SQL} AS model`;
	return `
      SELECT
        ${modelSelect},
        ${RAW_MODELS_SQL},
        ${PROJECT_DISPLAY_SQL} AS project,
        COALESCE(SUM(${TOTAL_TOKENS_SQL}), 0) AS total_tokens
      FROM daily_usage_breakdown b
      ${whereClause}
      GROUP BY ${modelExpression}, ${PROJECT_DISPLAY_SQL}
      HAVING COALESCE(SUM(${TOTAL_TOKENS_SQL}), 0) > 0
      ORDER BY total_tokens DESC, b.model ASC, project ASC
    `;
}

async function loadCanonicalModelFilterValues(
	filters: DashboardFilters,
	env: Env,
): Promise<string[] | undefined> {
	if (filters.mergeModelAliases === false || filters.model.length === 0) {
		return undefined;
	}
	const where = buildWhere(
		{
			...filters,
			minDate: null,
			maxDate: null,
			rangeDays: null,
			range: "all",
		},
		"model",
	);
	const rows = await prepareQuery(env, `
    SELECT DISTINCT b.model
    FROM daily_usage_breakdown b
    ${where.whereClause}
  `)
		.bind(...where.params)
		.all<{ model: string | null }>();
	return selectCanonicalModelValues(
		(rows.results ?? []).map((row) => row.model),
		filters.model,
	);
}

export async function handleOverview(url: URL, env: Env): Promise<Response> {
	const parsedFilters = parseFilters(url);
	if (!parsedFilters)
		return jsonError(400, "INVALID_PAYLOAD", "Invalid range parameter", true);

	const projectFilter = await resolvePublicProjectFilter(
		parsedFilters.project,
		env,
	);
	const baseFilters = { ...parsedFilters, project: projectFilter.databaseValues };
	const modelDatabaseValues = await loadCanonicalModelFilterValues(baseFilters, env);
	const filters = { ...baseFilters, modelDatabaseValues };
	const mergeModelAliases = filters.mergeModelAliases !== false;
	if (filters.range === "latest") {
		const scope = buildWhere(filters);
		const latest = await prepareQuery(env, `
			SELECT MAX(b.usage_date) AS day FROM daily_usage_breakdown b ${scope.whereClause}
		`).bind(...scope.params).first<{ day: string | null }>();
		filters.minDate = filters.maxDate = latest?.day ?? todayDateString();
		filters.rangeDays = 1;
	}
	const where = buildWhere(filters);
	const snapshotWhere = buildSnapshotWhere(filters);
	const previousFilters = buildPreviousFilters(filters);

	// 热力图固定查最近 365 天（不受 range 过滤器影响，但保留 device/provider 等维度过滤）
	const heatmapMinDate = (() => {
		const d = new Date();
		d.setDate(d.getDate() - 364);
		return d.toISOString().split("T")[0];
	})();
	const heatmapWhere = buildWhere({
		...filters,
		minDate: heatmapMinDate,
		maxDate: todayDateString(),
		rangeDays: 365,
		range: "365d",
	});

	const [
		summary,
		trendRows,
		providerTrendRows,
		tokenRows,
		costCoverageRows,
		snapshotCoverageRows,
		unpricedModelRows,
		modelRows,
		channelRows,
		flowRows,
		heatmapRows,
		devices,
		providers,
		products,
		channels,
		models,
		projects,
		interactionMetrics,
		comparison,
	] = await Promise.all([
		prepareQuery(env, `
      SELECT
        COUNT(DISTINCT b.device_id) AS active_devices,
        MAX(b.updated_at) AS last_usage_update,
        COUNT(DISTINCT b.usage_date) AS active_days,
        COALESCE(SUM(b.event_count), 0) AS total_events,
        COALESCE(SUM(b.session_count), 0) AS total_sessions,
        COALESCE(SUM(CASE WHEN b.estimated_cost_usd > 0 THEN b.event_count ELSE 0 END), 0) AS cost_bearing_events,
        COALESCE(SUM(b.estimated_cost_usd), 0) AS total_cost_usd
      FROM daily_usage_breakdown b
      ${where.whereClause}
    `)
			.bind(...where.params)
			.first<{
				active_devices: number;
				last_usage_update: string | null;
				active_days: number;
				total_events: number;
				total_sessions: number;
				cost_bearing_events: number;
				total_cost_usd: number;
			}>(),
		prepareQuery(env, `
      SELECT
        b.usage_date,
        COALESCE(SUM(b.event_count), 0) AS event_count,
        COALESCE(SUM(b.estimated_cost_usd), 0) AS estimated_cost_usd
      FROM daily_usage_breakdown b
      ${where.whereClause}
      GROUP BY b.usage_date
      ORDER BY b.usage_date
    `)
			.bind(...where.params)
			.all<{
				usage_date: string;
				event_count: number;
				estimated_cost_usd: number;
			}>(),
		prepareQuery(env, `
      SELECT
        b.usage_date,
        ${PROVIDER_SQL} AS provider,
        b.model,
        COALESCE(SUM(b.estimated_cost_usd), 0) AS estimated_cost_usd,
        MAX(CASE WHEN ${PRICED_ROW_SQL} THEN 0 ELSE 1 END) AS has_unknown_cost
      FROM daily_usage_breakdown b
      ${where.whereClause}
      GROUP BY b.usage_date, ${PROVIDER_SQL}, b.model
      ORDER BY b.usage_date, provider
    `)
			.bind(...where.params)
			.all<{
				usage_date: string;
				provider: string;
				model?: string;
				estimated_cost_usd: number;
				has_unknown_cost: number;
			}>(),
		prepareQuery(env, `
      SELECT
        b.usage_date,
        COALESCE(SUM(b.input_tokens), 0) AS input_tokens,
        COALESCE(SUM(b.cached_input_tokens), 0) AS cached_input_tokens,
        COALESCE(SUM(b.cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(${EFFECTIVE_OUTPUT_TOKENS_SQL}), 0) AS output_tokens,
        COALESCE(SUM(b.reasoning_output_tokens), 0) AS reasoning_output_tokens,
        COALESCE(SUM(${TOTAL_TOKENS_SQL}), 0) AS total_tokens
      FROM daily_usage_breakdown b
      ${where.whereClause}
      GROUP BY b.usage_date
      ORDER BY b.usage_date
    `)
			.bind(...where.params)
			.all<{
				usage_date: string;
				input_tokens: number;
				cached_input_tokens: number;
				cache_write_tokens: number;
				output_tokens: number;
				reasoning_output_tokens: number;
				total_tokens: number;
			}>(),
		prepareQuery(env, `
      SELECT
        COALESCE(SUM(${TOTAL_TOKENS_SQL}), 0) AS total_tokens,
        COALESCE(SUM(CASE WHEN ${PRICED_ROW_SQL} THEN ${TOTAL_TOKENS_SQL} ELSE 0 END), 0) AS covered_tokens,
        COALESCE(SUM(CASE WHEN b.cost_status = 'unavailable' THEN ${TOTAL_TOKENS_SQL} ELSE 0 END), 0) AS unpriced_tokens,
        COALESCE(SUM(CASE WHEN b.cost_status != 'unavailable' AND b.cost_source = 'explicit_free' THEN ${TOTAL_TOKENS_SQL} ELSE 0 END), 0) AS explicit_free_tokens,
        COALESCE(SUM(CASE WHEN b.cost_status != 'unavailable' AND b.cost_source = 'legacy_unknown' THEN ${TOTAL_TOKENS_SQL} ELSE 0 END), 0) AS legacy_unknown_tokens,
        COALESCE(SUM(b.reported_cost_usd), 0) AS client_reported_estimate_usd
      FROM daily_usage_breakdown b
      ${where.whereClause}
    `)
			.bind(...where.params)
			.first<{
				total_tokens: number;
				covered_tokens: number;
				unpriced_tokens: number;
				explicit_free_tokens: number;
				legacy_unknown_tokens: number;
				client_reported_estimate_usd: number;
			}>(),
		prepareQuery(env, `
      SELECT
        COUNT(*) AS snapshot_days,
        COALESCE(SUM(CASE WHEN d.snapshot_complete = 1 THEN 1 ELSE 0 END), 0) AS complete_snapshot_days
      FROM daily_usage d
      ${snapshotWhere.whereClause}
    `)
			.bind(...snapshotWhere.params)
			.first<{ snapshot_days: number; complete_snapshot_days: number }>(),
		prepareQuery(env, `
      SELECT b.provider, b.product, b.model,
        COUNT(*) AS rows,
        COALESCE(SUM(${TOTAL_TOKENS_SQL}), 0) AS total_tokens
      FROM daily_usage_breakdown b
      ${where.whereClause}${where.whereClause ? ' AND' : ' WHERE'} (b.cost_status = 'unavailable')
      GROUP BY b.provider, b.product, b.model
      ORDER BY total_tokens DESC, b.provider, b.product, b.model
      LIMIT 50
    `)
			.bind(...where.params)
			.all<{ provider: string; product: string; model: string; rows: number; total_tokens: number }>(),
		prepareQuery(env, buildModelAggregationQuery(where.whereClause, mergeModelAliases))
			.bind(...where.params)
			.all<{
				value: string;
				raw_models?: string;
				priced_rows: number;
				total_rows: number;
				known_usd: number;
				estimated_cost_usd: number;
				event_count: number;
				total_tokens: number;
			}>(),
		prepareQuery(env, `
      SELECT
        b.channel AS value,
        COALESCE(SUM(b.estimated_cost_usd), 0) AS estimated_cost_usd,
        COALESCE(SUM(b.event_count), 0) AS event_count
      FROM daily_usage_breakdown b
      ${where.whereClause}
      GROUP BY b.channel
      HAVING b.channel IS NOT NULL AND b.channel != ''
      ORDER BY estimated_cost_usd DESC, value ASC
    `)
			.bind(...where.params)
			.all<{
				value: string;
				estimated_cost_usd: number;
				event_count: number;
			}>(),
		prepareQuery(env, buildSankeyQuery(where.whereClause, mergeModelAliases))
			.bind(...where.params)
			.all<{
				model: string;
				raw_models?: string;
				project: string;
				total_tokens: number;
			}>(),
		prepareQuery(env, `
      SELECT
        b.usage_date,
        COALESCE(SUM(${TOTAL_TOKENS_SQL}), 0) AS total_tokens,
        COALESCE(SUM(b.estimated_cost_usd), 0) AS estimated_cost_usd
      FROM daily_usage_breakdown b
      ${heatmapWhere.whereClause}
      GROUP BY b.usage_date
      ORDER BY b.usage_date
    `)
			.bind(...heatmapWhere.params)
			.all<{
				usage_date: string;
				total_tokens: number;
				estimated_cost_usd: number;
			}>(),
		loadFacetOptions("device_id", filters, env),
		loadFacetOptions("provider", filters, env),
		loadFacetOptions("product", filters, env),
		loadFacetOptions("channel", filters, env),
		loadFacetOptions("model", filters, env),
		loadFacetOptions("project", filters, env),
		loadInteractionMetrics(filters, env),
		previousFilters
			? loadComparison(previousFilters, env)
			: Promise.resolve(null),
	]);

	const activeDays = Number(summary?.active_days ?? 0);
	const totalEvents = Number(summary?.total_events ?? 0);
	const totalSessions = Number(summary?.total_sessions ?? 0);
	const costBearingEvents = Number(summary?.cost_bearing_events ?? 0);
	const totalCostUsd = roundUsd(summary?.total_cost_usd ?? 0);
	const coverage = costCoverageRows;
	const totalCoverageTokens = Number(coverage?.total_tokens ?? 0);
	const snapshotDays = Number(snapshotCoverageRows?.snapshot_days ?? 0);
	const completeSnapshotDays = Number(snapshotCoverageRows?.complete_snapshot_days ?? 0);
	const costCoverage = {
		totalTokens: totalCoverageTokens,
		coveredTokens: Number(coverage?.covered_tokens ?? 0),
		unpricedTokens: Number(coverage?.unpriced_tokens ?? 0),
		explicitFreeTokens: Number(coverage?.explicit_free_tokens ?? 0),
		legacyUnknownTokens: Number(coverage?.legacy_unknown_tokens ?? 0),
		clientReportedEstimateUsd: roundUsd(coverage?.client_reported_estimate_usd ?? 0),
		coveragePercent: totalCoverageTokens > 0
			? roundUsd((Number(coverage?.covered_tokens ?? 0) / totalCoverageTokens) * 100)
			: 100,
		snapshotDays,
		completeSnapshotDays,
		unverifiedSnapshotDays: Math.max(snapshotDays - completeSnapshotDays, 0),
		snapshotCompletenessPercent: snapshotDays > 0
			? roundUsd((completeSnapshotDays / snapshotDays) * 100)
			: 100,
		unpricedModels: (unpricedModelRows.results ?? []).map((row) => ({
			provider: row.provider,
			product: row.product,
			model: row.model,
			totalTokens: Number(row.total_tokens ?? 0),
			rows: Number(row.rows ?? 0),
		})),
	};
	const modelAggregates = mergeCanonicalModelRows(
		(modelRows.results ?? []).map((row) => ({
			model: row.value,
			rawModels: row.raw_models,
			pricing: { pricedRows: row.priced_rows, totalRows: row.total_rows, knownUsd: row.known_usd, unverifiedUsd: row.estimated_cost_usd - row.known_usd },
			estimatedCostUsd: row.estimated_cost_usd,
			eventCount: row.event_count,
			totalTokens: row.total_tokens,
		})),
		mergeModelAliases,
	);

	const respond = (data: unknown) => filters.range === "custom" || filters.range === "latest"
		? jsonNoStore(data, true)
		: jsonCached(data, CACHE_PRESETS.dashboard, true);
	return respond(
		{
			totalDays: filters.rangeDays ?? activeDays,
			activeDevices: Number(summary?.active_devices ?? 0),
			lastUsageUpdate: summary?.last_usage_update ?? null,
			activeDays,
			totalEvents,
			totalSessions,
			costBearingEvents,
			totalCostUsd,
			costCoverage,
			averageDailyCostUsd:
				activeDays > 0 ? roundUsd(totalCostUsd / activeDays) : 0,
			dailyTrend: (trendRows.results ?? []).map((row) => ({
				usageDate: row.usage_date,
				eventCount: Number(row.event_count ?? 0),
				estimatedCostUsd: roundUsd(row.estimated_cost_usd ?? 0),
			})),
			providerDailyTrend: mergeProviderTrendRows(
				providerTrendRows.results ?? [],
			),
			tokenComposition: (tokenRows.results ?? []).map((row) => ({
				usageDate: row.usage_date,
				inputTokens: Number(row.input_tokens ?? 0),
				cachedInputTokens: Number(row.cached_input_tokens ?? 0),
				cacheWriteTokens: Number(row.cache_write_tokens ?? 0),
				outputTokens: Number(row.output_tokens ?? 0),
				reasoningOutputTokens: Number(row.reasoning_output_tokens ?? 0),
				totalTokens: Number(row.total_tokens ?? 0),
			})),
			modelCostShare: modelAggregates.map((row) => ({
				value: row.value,
				label: row.displayName,
				pricing: row.pricing,
				estimatedCostUsd: roundUsd(row.estimatedCostUsd),
				eventCount: row.eventCount,
				totalTokens: row.totalTokens,
				...modelMetadata(row.rawModels, row.value, mergeModelAliases),
			})),
			channelCostShare: (channelRows.results ?? []).map((row) => ({
				value: row.value,
				label: row.value,
				estimatedCostUsd: roundUsd(row.estimated_cost_usd ?? 0),
				eventCount: Number(row.event_count ?? 0),
			})),
			sankey: await buildSankey(flowRows.results ?? [], env, mergeModelAliases),
			heatmap: (heatmapRows.results ?? []).map((row) => ({
				usageDate: row.usage_date,
				totalTokens: Number(row.total_tokens ?? 0),
				estimatedCostUsd: roundUsd(row.estimated_cost_usd ?? 0),
			})),
			interactionMetrics,
			comparison,
			filters: {
				selection: {
					range: filters.range,
					startDate: filters.minDate ?? trendRows.results?.at(0)?.usage_date ?? null,
					endDate: filters.maxDate ?? trendRows.results?.at(-1)?.usage_date ?? null,
					deviceId: filters.deviceId,
					provider: filters.provider,
					product: filters.product,
					channel: filters.channel,
					model: filters.model,
					project: projectFilter.selection,
					mergeModelAliases,
				},
				options: {
					devices,
					providers,
					products,
					channels,
					models,
					projects,
				},
			},
		},
	);
}

export function parseFilters(url: URL): DashboardFilters | null {
	const range = readTextParam(url, "range") ?? "30d";
	const window = range === "custom"
		? customDateWindow(url.searchParams.get("startDate"), url.searchParams.get("endDate"))
		: buildDateWindow(range === "latest" ? "all" : range);
	if (!window) return null;
	const mergeModelAliases = readBooleanParam(url, "mergeModelAliases", true);
	const requestedModels = readTextParams(url, "model");

	return {
		minDate: window.minDate,
		maxDate: window.maxDate,
		rangeDays: window.days,
		range,
		deviceId: readTextParams(url, "deviceId"),
		provider: [
			...new Set(
				readTextParams(url, "provider").map((value) =>
					canonicalizeProvider({ provider: value }),
				),
			),
		],
		product: readTextParams(url, "product"),
		channel: readTextParams(url, "channel"),
		model: mergeModelAliases
			? [...new Set(requestedModels.map((value) => canonicalizeModel(value)))]
			: requestedModels,
		project: readTextParams(url, "project"),
		mergeModelAliases,
	};
}

function customDateWindow(start: string | null, end: string | null) {
	const valid = (day: string | null): day is string => {
		if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
		const date = new Date(day + "T00:00:00Z");
		return Number.isFinite(date.getTime()) && formatDate(date) === day;
	};
	if (!valid(start) || !valid(end) || start > end) return null;
	return { minDate: start, maxDate: end, days: diffUtcDays(parseDateOnly(start), parseDateOnly(end)) + 1 };
}

function readTextParams(url: URL, key: string): string[] {
	const values = url.searchParams
		.getAll(key)
		.flatMap((value) => value.split(","))
		.map((value) => value.trim())
		.filter(Boolean);
	return [...new Set(values)];
}

function addValueFilter(
	clauses: string[],
	params: (string | number)[],
	expression: string,
	values: string[],
): void {
	if (values.length === 0) return;
	if (values.length === 1) {
		clauses.push(`${expression} = ?`);
		params.push(values[0]);
		return;
	}
	clauses.push(`${expression} IN (${values.map(() => "?").join(", ")})`);
	params.push(...values);
}

function readTextParam(url: URL, key: string): string | null {
	const value = url.searchParams.get(key);
	if (!value) return null;
	const trimmed = value.trim();
	return trimmed === "" ? null : trimmed;
}

function readBooleanParam(url: URL, key: string, fallback: boolean): boolean {
	const value = readTextParam(url, key)?.toLowerCase();
	if (!value) return fallback;
	if (["0", "false", "off", "no"].includes(value)) return false;
	if (["1", "true", "on", "yes"].includes(value)) return true;
	return fallback;
}

function addModelFilter(
	clauses: string[],
	params: (string | number)[],
	filters: DashboardFilters,
): void {
	if (filters.model.length === 0) return;
	if (filters.mergeModelAliases !== false && filters.modelDatabaseValues !== undefined) {
		if (filters.modelDatabaseValues.length === 0) {
			clauses.push("1 = 0");
		} else {
			addValueFilter(clauses, params, "b.model", filters.modelDatabaseValues);
		}
		return;
	}
	addValueFilter(
		clauses,
		params,
		filters.mergeModelAliases === false ? RAW_MODEL_SQL : "b.model",
		filters.model,
	);
}

function modelMetadata(
	rawModels: string | readonly string[] | null | undefined,
	fallback: string,
	mergeAliases: boolean,
): { rawModels?: string[]; aliasCount?: number } {
	const values = parseRawModelValues(rawModels, fallback);
	if (!mergeAliases || values.length === 0) return {};
	return {
		rawModels: values,
		...(values.length > 1 ? { aliasCount: values.length } : {}),
	};
}

export function buildWhere(
	filters: DashboardFilters,
	omit?: FilterKey,
): WhereParts {
	const clauses: string[] = [];
	const params: (string | number)[] = [];

	if (filters.minDate) {
		clauses.push("b.usage_date >= ?");
		params.push(filters.minDate);
	}
	if (filters.maxDate) {
		clauses.push("b.usage_date <= ?");
		params.push(filters.maxDate);
	}
	if (omit !== "deviceId")
		addValueFilter(clauses, params, "b.device_id", filters.deviceId);
	if (omit !== "provider")
		addValueFilter(clauses, params, PROVIDER_SQL, filters.provider);
	if (omit !== "product")
		addProductFilter(clauses, params, "b", filters.product);
	if (omit !== "channel")
		addValueFilter(clauses, params, "b.channel", filters.channel);
	if (omit !== "model") addModelFilter(clauses, params, filters);
	if (omit !== "project")
		addValueFilter(clauses, params, PROJECT_DISPLAY_SQL, filters.project);

	return {
		whereClause: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
		params,
	};
}

/** Completeness applies at device/date level, so provider/model filters are omitted. */
export function buildSnapshotWhere(filters: DashboardFilters): WhereParts {
	const clauses: string[] = [];
	const params: (string | number)[] = [];
	if (filters.minDate) {
		clauses.push('d.usage_date >= ?');
		params.push(filters.minDate);
	}
	if (filters.maxDate) {
		clauses.push('d.usage_date <= ?');
		params.push(filters.maxDate);
	}
	addValueFilter(clauses, params, 'd.device_id', filters.deviceId);
	return {
		whereClause: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
		params,
	};
}

async function loadFacetOptions(
	column: string,
	filters: DashboardFilters,
	env: Env,
): Promise<FacetItem[]> {
	const omit = toFilterKey(column);
	const where = buildWhere(filters, omit);
	const isModelColumn = column === "model";
	const mergeModelAliases = filters.mergeModelAliases !== false;
	const columnExpr =
		column === "project"
			? PROJECT_DISPLAY_SQL
			: column === "provider"
				? PROVIDER_SQL
				: isModelColumn
					? (mergeModelAliases ? "b.model" : RAW_MODEL_SQL)
					: `b.${column}`;
	const modelSelect = column === "provider" ? "b.model AS model," : "";
	const rawModelSelect = isModelColumn && mergeModelAliases
		? `${RAW_MODELS_SQL},`
		: "";
	const groupExpr =
		column === "provider" ? `${columnExpr}, b.model` : columnExpr;
	const limitClause = column === "provider" || (isModelColumn && mergeModelAliases)
		? ""
		: "LIMIT 80";
	const rows = await prepareQuery(env, `
    SELECT
      ${columnExpr} AS value,
      ${modelSelect}
      ${rawModelSelect}
      COALESCE(SUM(b.estimated_cost_usd), 0) AS estimated_cost_usd,
      COALESCE(SUM(b.event_count), 0) AS event_count
    FROM daily_usage_breakdown b
    ${where.whereClause}
    GROUP BY ${groupExpr}
    HAVING value IS NOT NULL AND value != ''
    ORDER BY estimated_cost_usd DESC, value ASC
    ${limitClause}
  `)
		.bind(...where.params)
		.all<{
			value: string;
			model?: string;
			raw_models?: string;
			estimated_cost_usd: number;
			event_count: number;
		}>();

	if (isModelColumn) {
		return mergeCanonicalModelRows(
			(rows.results ?? []).map((row) => ({
				model: row.value,
				rawModels: row.raw_models,
				estimatedCostUsd: row.estimated_cost_usd,
				eventCount: row.event_count,
			})),
			mergeModelAliases,
		)
			.slice(0, 80)
			.map((row) => ({
				value: row.value,
				label: row.displayName,
				estimatedCostUsd: roundUsd(row.estimatedCostUsd),
				eventCount: row.eventCount,
				...modelMetadata(row.rawModels, row.value, mergeModelAliases),
			}));
	}

	const deviceLabels =
		column === "device_id"
			? await loadDeviceLabels(
					(rows.results ?? []).map((r) => r.value),
					env,
				)
			: null;

	const items = await Promise.all(
		(rows.results ?? []).map(async (row) => {
			const provider =
				column === "provider"
					? canonicalizeProvider({ provider: row.value, model: row.model })
					: row.value;
			const identity =
				column === "project"
					? await toPublicProjectIdentity(row.value, env)
					: null;
			return {
				value: identity?.value ?? provider,
				label:
					identity?.label ??
					(column === "device_id"
						? (deviceLabels?.get(row.value) ?? row.value)
						: column === "product"
							? productLabel(row.value, false)
							: row.value),
				estimatedCostUsd: roundUsd(row.estimated_cost_usd ?? 0),
				eventCount: Number(row.event_count ?? 0),
			};
		}),
	);
	if (column === "project") return mergeFacetItems(items);
	if (column === "provider") return mergeProviderFacetItems(items);
	return column === "product" ? addCombinedTraeFacet(items) : items;
}

export function mergeProviderTrendRows(
	rows: Array<{
		usage_date: string;
		provider: string;
		model?: string;
		estimated_cost_usd: number;
		has_unknown_cost: number;
	}>,
): ProviderDailyTrendItem[] {
	const merged = new Map<string, ProviderDailyTrendItem>();
	for (const row of rows) {
		const provider = canonicalizeProvider({
			provider: row.provider,
			model: row.model,
		});
		const key = `${row.usage_date}\0${provider}`;
		const existing = merged.get(key);
		if (existing) {
			existing.estimatedCostUsd += Number(row.estimated_cost_usd ?? 0);
			existing.hasUnknownCost ||= row.has_unknown_cost === 1;
		} else {
			merged.set(key, {
				usageDate: row.usage_date,
				provider,
				estimatedCostUsd: Number(row.estimated_cost_usd ?? 0),
				hasUnknownCost: row.has_unknown_cost === 1,
			});
		}
	}
	return [...merged.values()]
		.map((row) => ({
			...row,
			estimatedCostUsd: roundUsd(row.estimatedCostUsd),
		}))
		.sort(
			(a, b) =>
				a.usageDate.localeCompare(b.usageDate) ||
				a.provider.localeCompare(b.provider),
		);
}

export function mergeProviderFacetItems(items: FacetItem[]): FacetItem[] {
	return mergeFacetItems(
		items.map((item) => ({
			...item,
			value: canonicalizeProvider({ provider: item.value }),
		})),
	);
}

export function mergeFacetItems(items: FacetItem[]): FacetItem[] {
	const merged = new Map<string, FacetItem>();
	for (const item of items) {
		const existing = merged.get(item.value);
		if (existing) {
			existing.estimatedCostUsd = roundUsd(
				existing.estimatedCostUsd + item.estimatedCostUsd,
			);
			existing.eventCount += item.eventCount;
		} else {
			merged.set(item.value, { ...item });
		}
	}
	return [...merged.values()].sort(
		(a, b) =>
			b.estimatedCostUsd - a.estimatedCostUsd || a.label.localeCompare(b.label),
	);
}

async function loadDeviceLabels(
	deviceIds: string[],
	env: Env,
): Promise<Map<string, string>> {
	const map = new Map<string, string>();
	if (!deviceIds.length) return map;
	for (const id of deviceIds) {
		const row = await prepareQuery(env, "SELECT public_label, hostname FROM devices WHERE device_id = ?",)
			.bind(id)
			.first<{ public_label: string | null; hostname: string | null }>();
		if (row) {
			map.set(id, row.public_label || row.hostname || id);
		}
	}
	return map;
}

function toFilterKey(column: string): FilterKey {
	if (column === "device_id") return "deviceId";
	return column as FilterKey;
}

async function loadInteractionMetrics(filters: DashboardFilters, env: Env) {
	const where = buildActivityWhere(filters);
	let rows;
	try {
		rows = await Promise.all([
			prepareQuery(env, `
      SELECT
        COALESCE(SUM(CASE WHEN a.kind != 'user_message' AND a.confidence = 'exact' THEN a.event_count ELSE 0 END), 0) AS exact_count,
        COALESCE(SUM(CASE WHEN a.kind != 'user_message' AND a.confidence = 'proxy' THEN a.event_count ELSE 0 END), 0) AS proxy_count,
        COALESCE(SUM(CASE WHEN a.kind = 'user_message' THEN a.event_count ELSE 0 END), 0) AS user_message_count,
        COALESCE(SUM(CASE WHEN a.kind = 'function_call' THEN a.event_count ELSE 0 END), 0) AS function_call_count,
        COALESCE(SUM(CASE WHEN a.kind IN ('tool_call', 'custom_tool_call', 'mcp_tool_call') THEN a.event_count ELSE 0 END), 0) AS tool_call_count,
        COALESCE(SUM(CASE WHEN a.kind = 'skill_call' THEN a.event_count ELSE 0 END), 0) AS skill_call_count,
        COALESCE(SUM(CASE WHEN a.kind = 'skill_proxy' THEN a.event_count ELSE 0 END), 0) AS skill_proxy_count,
        COALESCE(SUM(CASE WHEN a.kind = 'agent_call' THEN a.event_count ELSE 0 END), 0) AS subagent_count
      FROM daily_activity_breakdown a
      ${where.whereClause}
    `)
				.bind(...where.params)
				.first<{
					exact_count: number;
					proxy_count: number;
					user_message_count: number;
					function_call_count: number;
					tool_call_count: number;
					skill_call_count: number;
					skill_proxy_count: number;
					subagent_count: number;
				}>(),
			loadActivityTopList(
				where,
				env,
				`
      a.kind IN ('function_call', 'custom_tool_call', 'tool_call', 'web_search', 'tool_search', 'image_generation', 'mcp_tool_call')
    `,
				`a.source || '|' || a.name`,
				`a.name || ' (' || a.source || ')'`,
			),
			loadActivityTopList(
				where,
				env,
				`
      a.kind IN ('skill_call', 'skill_proxy')
    `,
				`a.source || '|' || a.name || '|' || a.confidence`,
				`a.name || ' (' || CASE WHEN a.confidence = 'proxy' THEN 'proxy' ELSE a.source END || ')'`,
			),
			loadActivityTopList(
				where,
				env,
				`
      a.kind = 'agent_call'
    `,
				`a.source || '|' || a.name`,
				`a.name || ' (' || a.source || ')'`,
			),
			loadActivityTopList(
				where,
				env,
				`
      a.kind IS NOT NULL
    `,
				`a.kind`,
				`a.kind`,
			),
		]);
	} catch (error) {
		if (String(error).includes("daily_activity_breakdown"))
			return emptyInteractionMetrics();
		throw error;
	}

	const [summary, topTools, topSkills, topAgents, kindShare] = rows;
	const [publicTopTools, publicTopSkills, publicTopAgents] = await Promise.all([
		toPublicInteractionItems(topTools, "tool", env),
		toPublicInteractionItems(topSkills, "skill", env),
		toPublicInteractionItems(topAgents, "agent", env),
	]);

	const exactCount = Number(summary?.exact_count ?? 0);
	const proxyCount = Number(summary?.proxy_count ?? 0);
	const userMessageCount = Number(summary?.user_message_count ?? 0);

	return {
		exactCount,
		proxyCount,
		userMessageCount,
		functionCallCount: Number(summary?.function_call_count ?? 0),
		toolCallCount: Number(summary?.tool_call_count ?? 0),
		skillCallCount: Number(summary?.skill_call_count ?? 0),
		skillProxyCount: Number(summary?.skill_proxy_count ?? 0),
		subagentCount: Number(summary?.subagent_count ?? 0),
		topTools: publicTopTools,
		topSkills: publicTopSkills,
		topAgents: publicTopAgents,
		kindShare,
	};
}

async function loadComparison(
	filters: DashboardFilters,
	env: Env,
): Promise<OverviewComparisonPayload> {
	const where = buildWhere(filters);
	const activityWhere = buildActivityWhere(filters);

	const [summary, activity] = await Promise.all([
		prepareQuery(env, `
      SELECT
        COUNT(DISTINCT b.usage_date) AS active_days,
        COALESCE(SUM(b.event_count), 0) AS total_events,
        COALESCE(SUM(b.session_count), 0) AS total_sessions,
        COALESCE(SUM(b.estimated_cost_usd), 0) AS total_cost_usd,
        COALESCE(SUM(b.input_tokens), 0) AS input_tokens,
        COALESCE(SUM(b.cached_input_tokens), 0) AS cached_input_tokens,
        COALESCE(SUM(b.cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(${EFFECTIVE_OUTPUT_TOKENS_SQL}), 0) AS output_tokens,
        COALESCE(SUM(b.reasoning_output_tokens), 0) AS reasoning_output_tokens
      FROM daily_usage_breakdown b
      ${where.whereClause}
    `)
			.bind(...where.params)
			.first<{
				active_days: number;
				total_events: number;
				total_sessions: number;
				total_cost_usd: number;
				input_tokens: number;
				cached_input_tokens: number;
				cache_write_tokens: number;
				output_tokens: number;
				reasoning_output_tokens: number;
			}>(),
		prepareQuery(env, `
      SELECT
        COALESCE(SUM(CASE WHEN a.kind = 'user_message' THEN a.event_count ELSE 0 END), 0) AS user_message_count
      FROM daily_activity_breakdown a
      ${activityWhere.whereClause}
    `)
			.bind(...activityWhere.params)
			.first<{ user_message_count: number }>()
			.catch((error) => {
				if (String(error).includes("daily_activity_breakdown")) return null;
				throw error;
			}),
	]);

	const activeDays = Number(summary?.active_days ?? 0);
	const inputTokens = Number(summary?.input_tokens ?? 0);
	const cachedInputTokens = Number(summary?.cached_input_tokens ?? 0);
	const cacheWriteTokens = Number(summary?.cache_write_tokens ?? 0);
	const outputTokens = Number(summary?.output_tokens ?? 0);
	const reasoningOutputTokens = Number(summary?.reasoning_output_tokens ?? 0);
	const totalTokens =
		inputTokens +
		cachedInputTokens +
		cacheWriteTokens +
		outputTokens +
		reasoningOutputTokens;
	const cacheDenominator = inputTokens + cachedInputTokens;
	const totalCostUsd = roundUsd(summary?.total_cost_usd ?? 0);

	return {
		activeDays,
		totalEvents: Number(summary?.total_events ?? 0),
		totalSessions: Number(summary?.total_sessions ?? 0),
		totalCostUsd,
		averageDailyCostUsd:
			activeDays > 0 ? roundUsd(totalCostUsd / activeDays) : 0,
		inputTokens,
		cachedInputTokens,
		cacheWriteTokens,
		outputTokens,
		reasoningOutputTokens,
		totalTokens,
		cacheHitRate:
			cacheDenominator > 0 ? (cachedInputTokens / cacheDenominator) * 100 : 0,
		userMessageCount: activity
			? Number(activity.user_message_count ?? 0)
			: undefined,
	};
}

function emptyInteractionMetrics() {
	return {
		exactCount: 0,
		proxyCount: 0,
		userMessageCount: 0,
		functionCallCount: 0,
		toolCallCount: 0,
		skillCallCount: 0,
		skillProxyCount: 0,
		subagentCount: 0,
		topTools: [],
		topSkills: [],
		topAgents: [],
		kindShare: [],
	};
}

async function loadActivityTopList(
	where: WhereParts,
	env: Env,
	extraCondition: string,
	keyExpr: string,
	labelExpr: string,
) {
	const combinedWhere = where.whereClause
		? `${where.whereClause} AND ${extraCondition}`
		: `WHERE ${extraCondition}`;
	const rows = await prepareQuery(env, `
    SELECT
      ${keyExpr} AS value,
      ${labelExpr} AS label,
      COALESCE(SUM(a.event_count), 0) AS event_count,
      COALESCE(SUM(CASE WHEN a.confidence = 'proxy' THEN a.event_count ELSE 0 END), 0) AS proxy_count
    FROM daily_activity_breakdown a
    ${combinedWhere}
    GROUP BY value, label
    ORDER BY event_count DESC, label ASC
    LIMIT 12
  `)
		.bind(...where.params)
		.all<{
			value: string;
			label: string;
			event_count: number;
			proxy_count: number;
		}>();

	return (rows.results ?? []).map((row) => ({
		value: row.value,
		label: row.label,
		eventCount: Number(row.event_count ?? 0),
		proxyCount: Number(row.proxy_count ?? 0),
	}));
}

export function buildActivityWhere(filters: DashboardFilters): WhereParts {
	const clauses: string[] = [];
	const params: (string | number)[] = [];

	if (filters.minDate) {
		clauses.push("a.usage_date >= ?");
		params.push(filters.minDate);
	}
	if (filters.maxDate) {
		clauses.push("a.usage_date <= ?");
		params.push(filters.maxDate);
	}
	addValueFilter(clauses, params, "a.device_id", filters.deviceId);
	addValueFilter(clauses, params, ACTIVITY_PROVIDER_SQL, filters.provider);
	addProductFilter(clauses, params, "a", filters.product);
	if (filters.channel.length > 0 && !filters.channel.includes("cli")) {
		clauses.push("1 = 0");
	}
	if (filters.model.length > 0) {
		clauses.push("1 = 0");
	}
	addValueFilter(
		clauses,
		params,
		ACTIVITY_PROJECT_DISPLAY_SQL,
		filters.project,
	);

	return {
		whereClause: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
		params,
	};
}

export async function buildSankey(
	rows: Array<{
		model: string;
		raw_models?: string | null;
		project: string;
		total_tokens: number;
	}>,
	env: Env,
	mergeModelAliases = true,
): Promise<{
	nodes: Array<{
		id: string;
		label: string;
		layer: number;
		totalTokens: number;
		rawModels?: string[];
		aliasCount?: number;
	}>;
	links: Array<{ source: string; target: string; value: number }>;
}> {
	const modelTotals = new Map<string, number>();
	const modelRawModels = new Map<string, Set<string>>();
	const projectTotals = new Map<
		string,
		{
			identity: Awaited<ReturnType<typeof toPublicProjectIdentity>>;
			totalTokens: number;
		}
	>();
	const flowLinks = new Map<string, number>();

	for (const row of rows) {
		const value = Number(row.total_tokens ?? 0);
		if (!value) continue;

		const model = canonicalModelValue(row.model, mergeModelAliases);
		modelTotals.set(model, (modelTotals.get(model) ?? 0) + value);
		const rawModels = parseRawModelValues(row.raw_models, row.model);
		const rawModelSet = modelRawModels.get(model) ?? new Set<string>();
		for (const rawModel of rawModels) rawModelSet.add(rawModel);
		modelRawModels.set(model, rawModelSet);

		const identity = await toPublicProjectIdentity(row.project, env);
		const projectTotal = projectTotals.get(identity.nodeId);
		if (projectTotal) {
			projectTotal.totalTokens += value;
		} else {
			projectTotals.set(identity.nodeId, { identity, totalTokens: value });
		}

		const key = `${model}\u0000${identity.nodeId}`;
		flowLinks.set(key, (flowLinks.get(key) ?? 0) + value);
	}

	const nodes = [
		...sortedNodeEntries(modelTotals).map(([model, totalTokens]) => {
			const rawModels = [...(modelRawModels.get(model) ?? new Set([model]))]
				.sort((left, right) => left.localeCompare(right));
			return {
				id: `model-${model}`,
				label: mergeModelAliases ? displayModelName(model) : model,
				layer: 0,
				totalTokens,
				...modelMetadata(rawModels, model, mergeModelAliases),
			};
		}),
		...sortedNodeEntries(
			new Map(
				[...projectTotals].map(([nodeId, project]) => [
					nodeId,
					project.totalTokens,
				]),
			),
		).map(([nodeId, totalTokens]) => ({
			id: nodeId,
			label: projectTotals.get(nodeId)!.identity.label,
			layer: 1,
			totalTokens,
		})),
	];

	const links = sortedLinkEntries(flowLinks).map(([key, value]) => {
		const separator = key.indexOf("\u0000");
		const model = key.slice(0, separator);
		const projectNodeId = key.slice(separator + 1);
		return {
			source: `model-${model}`,
			target: projectNodeId,
			value,
		};
	});

	return { nodes, links };
}

function sortedNodeEntries(map: Map<string, number>): Array<[string, number]> {
	return [...map.entries()].sort((a, b) => {
		if (b[1] !== a[1]) return b[1] - a[1];
		return a[0].localeCompare(b[0], "zh-CN");
	});
}

function sortedLinkEntries(map: Map<string, number>): Array<[string, number]> {
	return [...map.entries()].sort((a, b) => b[1] - a[1]);
}

function roundUsd(value: number): number {
	return Math.round(Number(value || 0) * 10000) / 10000;
}

function prepareQuery(env: Env, sql: string) {
	return prepareDashboardQuery(env.DB, "overview", sql);
}

export function buildDateWindow(
	range: string,
	now: Date = new Date(),
):
	| { minDate: string | null; maxDate: string | null; days: number | null }
	| undefined {
	if (range === "all") return { minDate: null, maxDate: null, days: null };

	const today = startOfUtcDay(now);
	let start: Date;
	let days: number;
	if (range === "7d") days = 7;
	else if (range === "30d") days = 30;
	else if (range === "3m" || range === "90d") days = 90;
	else if (range === "6m" || range === "180d") days = 180;
	else if (range === "month") {
		start = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
		days = diffUtcDays(start, today) + 1;
		return { minDate: formatDate(start), maxDate: formatDate(today), days };
	} else return undefined;

	start = addUtcDays(today, -(days - 1));
	return { minDate: formatDate(start), maxDate: formatDate(today), days };
}

function buildPreviousFilters(
	filters: DashboardFilters,
): DashboardFilters | null {
	if (!filters.minDate || !filters.rangeDays) return null;
	const currentStart = parseDateOnly(filters.minDate);
	return {
		...filters,
		minDate: formatDate(addUtcDays(currentStart, -filters.rangeDays)),
		maxDate: formatDate(addUtcDays(currentStart, -1)),
	};
}

function todayDateString(): string {
	return formatDate(startOfUtcDay(new Date()));
}

function startOfUtcDay(date: Date): Date {
	return new Date(
		Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
	);
}

function parseDateOnly(value: string): Date {
	const [year, month, day] = value.split("-").map(Number);
	return new Date(Date.UTC(year, month - 1, day));
}

function addUtcDays(date: Date, days: number): Date {
	const next = new Date(date);
	next.setUTCDate(next.getUTCDate() + days);
	return next;
}

function diffUtcDays(start: Date, end: Date): number {
	return Math.round(
		(startOfUtcDay(end).getTime() - startOfUtcDay(start).getTime()) /
			86_400_000,
	);
}

function formatDate(date: Date): string {
	return date.toISOString().split("T")[0];
}

function addProductFilter(
	clauses: string[],
	params: (string | number)[],
	tableAlias: "a" | "b",
	products: string[],
): void {
	if (products.length === 0) return;
	const expanded = new Set<string>();
	for (const product of products) {
		if (product === "trae") {
			expanded.add("trae");
			expanded.add("trae-cn");
			expanded.add("trae-intl");
		} else {
			expanded.add(product);
		}
	}
	const values = [...expanded];
	if (values.length === 1) {
		clauses.push(`${tableAlias}.product = ?`);
		params.push(values[0]);
		return;
	}
	clauses.push(
		`${tableAlias}.product IN (${values.map(() => "?").join(", ")})`,
	);
	params.push(...values);
}

function productLabel(value: string, combined: boolean): string {
	if (value === "trae-cn") return "Trae CN";
	if (value === "trae-intl") return "Trae International";
	if (value === "trae") return combined ? "Trae (All)" : "Trae (Legacy)";
	return value;
}

function addCombinedTraeFacet(items: FacetItem[]): FacetItem[] {
	const traeItems = items.filter(
		(item) =>
			item.value === "trae" ||
			item.value === "trae-cn" ||
			item.value === "trae-intl",
	);
	if (traeItems.length <= 1) return items;

	const combined: FacetItem = {
		value: "trae",
		label: productLabel("trae", true),
		estimatedCostUsd: roundUsd(
			traeItems.reduce((sum, item) => sum + item.estimatedCostUsd, 0),
		),
		eventCount: traeItems.reduce((sum, item) => sum + item.eventCount, 0),
	};
	return [
		...items.filter(
			(item) =>
				item.value !== "trae" &&
				item.value !== "trae-cn" &&
				item.value !== "trae-intl",
		),
		combined,
		...traeItems.filter((item) => item.value !== "trae"),
	].sort(
		(a, b) =>
			b.estimatedCostUsd - a.estimatedCostUsd || a.label.localeCompare(b.label),
	);
}

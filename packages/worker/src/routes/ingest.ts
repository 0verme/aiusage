import {
	canonicalizeProvider,
	type CostStatus,
	type CostSource,
	type ReportedCostSource,
	type IngestActivityItem,
	type IngestBreakdown,
	type IngestPayload,
} from "@aiusage/shared";
import { jsonNoStore, jsonError } from "../utils/response.js";
import { verifyDeviceToken } from "../utils/token.js";
import {
	calculateIngestBreakdownCost,
	getWorstCostStatus,
	PRICING_VERSION,
} from "../utils/pricing.js";
import { mergeCanonicalModelRows } from "../utils/model-aggregation.js";
import { InvalidSnapshot, prepareSnapshot, SnapshotConflict } from './antigravity-snapshot.js';
import type { Env } from "../types.js";

// The historical PK cannot represent two independent imports in the same bucket.
// Accept exact retransmission, but surface a collision instead of reporting a lost import as success.
const IMPORT_CONFLICT = `ON CONFLICT DO UPDATE SET ingest_source='collision'
  WHERE ingest_source <> 'import' OR ${['event_count','input_tokens','cached_input_tokens','cache_write_tokens','output_tokens','reasoning_output_tokens','extra_metrics_json','reported_cost_usd','reported_cost_source'].map(c => `daily_usage_breakdown.${c} IS NOT excluded.${c}`).join(' OR ')}`;

// Compare persisted usage/cost facts, not whether a row looks like a scanner row.
// On divergence force the existing NOT NULL constraint to roll back the whole day
// (including any preceding snapshot, DELETE or INSERT), without a schema migration.
const SCAN_CONFLICT = `ON CONFLICT DO UPDATE SET ingest_source=NULL
  WHERE daily_usage_breakdown.ingest_source NOT IN ('legacy','scanner') OR ${[
	'event_count', 'session_count', 'input_tokens', 'cached_input_tokens', 'cache_write_tokens',
	'output_tokens', 'reasoning_output_tokens', 'output_tokens_includes_reasoning',
	'estimated_cost_usd', 'cost_status', 'cost_source', 'reported_cost_usd', 'reported_cost_source',
	'extra_metrics_json',
  ].map(c => `daily_usage_breakdown.${c} IS NOT excluded.${c}`).join(' OR ')}`;

interface PreparedBreakdown {
	breakdown: IngestBreakdown;
	cost: ReturnType<typeof calculateIngestBreakdownCost>;
	cacheWrite5mTokens: number;
	cacheWrite1hTokens: number;
	rawProviders: Set<string>;
	rawModels: Set<string>;
}

/** 服务端落库前统一 provider，防御旧版 CLI 上传 alias。 */
export function canonicalizeIngestBreakdown(
	breakdown: IngestBreakdown,
): IngestBreakdown {
	return {
		...breakdown,
		provider: canonicalizeProvider({
			provider: breakdown.provider,
			product: breakdown.product,
			model: breakdown.rawModel?.trim() || breakdown.model?.trim() || "unknown",
		}),
	};
}

function normalizeRawProvider(provider?: string | null): string {
	const value = provider?.trim().toLowerCase() ?? "";
	return value || "unknown";
}

function mergePreparedBreakdown(
	target: PreparedBreakdown,
	incoming: PreparedBreakdown,
): void {
	const current = target.breakdown;
	const next = incoming.breakdown;
	current.eventCount += next.eventCount;
	current.sessionCount = (current.sessionCount ?? 0) + (next.sessionCount ?? 0);
	current.inputTokens += next.inputTokens;
	current.cachedInputTokens += next.cachedInputTokens;
	current.cacheWriteTokens += next.cacheWriteTokens;
	current.cacheWrite5mTokens =
		(current.cacheWrite5mTokens ?? 0) + (next.cacheWrite5mTokens ?? 0);
	current.cacheWrite1hTokens =
		(current.cacheWrite1hTokens ?? 0) + (next.cacheWrite1hTokens ?? 0);
	current.outputTokens += next.outputTokens;
	current.reasoningOutputTokens += next.reasoningOutputTokens;
	if (current.sourceOutputTokens != null || next.sourceOutputTokens != null) {
		current.sourceOutputTokens = (current.sourceOutputTokens ?? 0) + (next.sourceOutputTokens ?? 0);
	}
	if (current.outputTokensIncludesReasoning !== next.outputTokensIncludesReasoning) {
		current.outputTokensIncludesReasoning = false;
	}
	if (current.costEvidence !== next.costEvidence) current.costEvidence = 'unknown';
	if (current.costGranularity !== next.costGranularity) current.costGranularity = 'unknown';
	if (current.costUSD != null || next.costUSD != null) {
		current.costUSD = (current.costUSD ?? 0) + (next.costUSD ?? 0);
	}

	target.cacheWrite5mTokens += incoming.cacheWrite5mTokens;
	target.cacheWrite1hTokens += incoming.cacheWrite1hTokens;
	target.cost = {
		...target.cost,
		estimatedCostUsd:
			Math.round(
				(target.cost.estimatedCostUsd + incoming.cost.estimatedCostUsd) * 10000,
			) / 10000,
		costStatus: getWorstCostStatus([
			target.cost.costStatus,
			incoming.cost.costStatus,
		]),
		costSource: combineCostSources([target.cost.costSource, incoming.cost.costSource]),
		reportedCostUsd: sumOptional(target.cost.reportedCostUsd, incoming.cost.reportedCostUsd),
		reportedCostSource: combineReportedCostSources(target.cost.reportedCostSource, incoming.cost.reportedCostSource),
	};
	for (const provider of incoming.rawProviders)
		target.rawProviders.add(provider);
	for (const model of incoming.rawModels) target.rawModels.add(model);
}

function combineCostSources(sources: CostSource[]): CostSource {
	const distinct = new Set(sources);
	return distinct.size === 1 ? (sources[0] ?? 'legacy_unknown') : 'mixed';
}

function combineReportedCostSources(
	left?: ReportedCostSource,
	right?: ReportedCostSource,
): ReportedCostSource | undefined {
	if (!left) return right;
	if (!right || left === right) return left;
	return 'mixed';
}

function sumOptional(left?: number, right?: number): number | undefined {
	if (left == null) return right;
	if (right == null) return left;
	return left + right;
}

function inputOutputIncludesReasoning(breakdown: IngestBreakdown): boolean {
	if (breakdown.outputTokensIncludesReasoning != null) return breakdown.outputTokensIncludesReasoning;
	return breakdown.product === 'codex'
		&& ['openai', 'openai-codex', 'openai_codex'].includes(String(breakdown.provider));
}

export async function handleIngest(
	request: Request,
	env: Env,
): Promise<Response> {
	// 校验 DEVICE_TOKEN
	const auth = request.headers.get("Authorization")?.replace("Bearer ", "");
	if (!auth) return jsonError(401, "INVALID_TOKEN", "Missing authorization");

	const tokenPayload = await verifyDeviceToken(auth, env.DEVICE_TOKEN_SECRET);
	if (!tokenPayload)
		return jsonError(401, "INVALID_TOKEN", "Invalid device token");

	const body = await request.json<IngestPayload>();
	if (!Array.isArray(body.days)) return jsonError(400, "INVALID_PAYLOAD", "days must be an array");
	const v2 = new URL(request.url).pathname === '/api/v2/ingest/daily';
	for (const day of body.days) {
		if (!Array.isArray(day.breakdowns) || !/^\d{4}-\d{2}-\d{2}$/.test(day.usageDate)) return jsonError(400, 'INVALID_DAY', 'Invalid day');
		if (v2 && typeof day.snapshotComplete !== 'boolean') return jsonError(400, 'INVALID_DAY', 'v2 requires an explicit scan or import');
		if (day.antigravitySnapshot !== undefined && (!v2 || !day.antigravitySnapshot)) return jsonError(400, 'INVALID_SNAPSHOT', 'Use v2 for snapshot evidence');
		if (v2 && !day.antigravitySnapshot && day.breakdowns.some(b => b.product === 'antigravity')) return jsonError(400, 'INVALID_SNAPSHOT', 'Missing scan evidence');
		if (day.snapshotComplete === false) {
			const scope = day.productScope;
			if (!Array.isArray(scope) || scope.length === 0) {
				return jsonError(400, "INCOMPLETE_SNAPSHOT", "Partial days require a non-empty productScope");
			}
			const allowed = new Set(scope);
			if (day.breakdowns.some((breakdown) => !allowed.has(breakdown.product))) {
				return jsonError(400, "INVALID_PRODUCT_SCOPE", "Partial-day breakdowns must be within productScope");
			}
		}
	}

	// 校验一致性
	if (body.siteId !== tokenPayload.siteId) {
		return jsonError(403, "SITE_ID_MISMATCH", "Site ID mismatch");
	}
	if (body.device.deviceId !== tokenPayload.deviceId) {
		return jsonError(403, "DEVICE_ID_MISMATCH", "Device ID mismatch");
	}

	// 校验设备状态与 token_version
	const device = await env.DB.prepare(
		"SELECT status, token_version FROM devices WHERE device_id = ?",
	)
		.bind(tokenPayload.deviceId)
		.first<{ status: string; token_version: number }>();

	if (!device) return jsonError(401, "INVALID_TOKEN", "Device not found");
	if (device.status !== "active")
		return jsonError(403, "DEVICE_DISABLED", "Device has been disabled");
	if (device.token_version !== tokenPayload.tokenVersion) {
		return jsonError(401, "TOKEN_VERSION_MISMATCH", "Token version mismatch");
	}

	for (const day of body.days.filter((item) => item.snapshotComplete === false)) {
		const existing = await env.DB.prepare(
			"SELECT snapshot_complete FROM daily_usage WHERE device_id = ? AND usage_date = ?",
		)
			.bind(tokenPayload.deviceId, day.usageDate)
			.first<{ snapshot_complete: number | null }>();
		if (!existing || Number(existing.snapshot_complete) !== 1) {
			return jsonError(409, "BASE_SNAPSHOT_MISSING", `A complete daily snapshot is required before importing ${day.usageDate}`);
		}
	}

	const now = new Date().toISOString();
	const costSummary: Record<
		string,
		{ estimatedCostUsd: number; costStatus: CostStatus }
	> = {};

	for (const day of body.days) {
		const isPartialDay = day.snapshotComplete === false;
		if (!isPartialDay && !day.breakdowns.length && !day.antigravitySnapshot) continue; // empty, no coverage
		let snapshot: Awaited<ReturnType<typeof prepareSnapshot>> | undefined;
		try {
			if (day.antigravitySnapshot) snapshot = await prepareSnapshot(env.DB, tokenPayload.deviceId, day);
		} catch (error) {
			if (error instanceof InvalidSnapshot) return jsonError(400, 'INVALID_SNAPSHOT', error.message);
			if (error instanceof SnapshotConflict) return jsonError(409, 'SNAPSHOT_CONFLICT', error.message);
			throw error;
		}
		const breakdownsByKey = new Map<string, PreparedBreakdown>();

		// 按 breakdown 写入
		for (const b of day.breakdowns) {
			const cacheWrite5mTokens = b.cacheWrite5mTokens ?? b.cacheWriteTokens;
			const cacheWrite1hTokens = b.cacheWrite1hTokens ?? 0;
			// 优先采用 scanner 侧按 event 精确累计的 costUSD（GPT-5.6 长上下文档）
			const legacyModel = b.model?.trim() || "unknown";
			const rawModel = b.rawModel?.trim() ? b.rawModel : b.model?.trim() ? b.model : legacyModel;
			const pricingModelKey = b.pricingModelKey?.trim() || legacyModel;
			const cost = calculateIngestBreakdownCost({
				...b,
				model: pricingModelKey,
				rawModel,
				pricingModelKey,
			}, day.usageDate);
			const canonicalBreakdown = canonicalizeIngestBreakdown({
				...b,
				// Keep the legacy model field pricing-compatible. If a newer client
				// sends raw model + pricing key separately, the key is the storage
				// dimension and the exact raw value is retained in extra_metrics_json.
				model: pricingModelKey,
				rawModel,
				pricingModelKey,
				project: b.project || "unknown",
			});
			const dimensions = [
				canonicalBreakdown.provider,
				canonicalBreakdown.product,
				canonicalBreakdown.channel,
				canonicalBreakdown.model,
				canonicalBreakdown.pricingModelKey,
				canonicalBreakdown.project,
			];
			const key = JSON.stringify(dimensions);
			const existing = breakdownsByKey.get(key);

			if (existing) {
				mergePreparedBreakdown(existing, {
					breakdown: canonicalBreakdown,
					cost,
					cacheWrite5mTokens,
					cacheWrite1hTokens,
					rawProviders: new Set([normalizeRawProvider(b.provider)]),
					rawModels: new Set([rawModel]),
				});
			} else {
				breakdownsByKey.set(key, {
					breakdown: canonicalBreakdown,
					cost,
					cacheWrite5mTokens,
					cacheWrite1hTokens,
					rawProviders: new Set([normalizeRawProvider(b.provider)]),
					rawModels: new Set([rawModel]),
				});
			}
		}

		const statements = [...snapshot?.statements ?? []];
		if (!isPartialDay) {
			statements.push(env.DB.prepare(`INSERT INTO daily_usage (device_id, usage_date, snapshot_complete, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?) ON CONFLICT (device_id, usage_date) DO UPDATE SET snapshot_complete = MAX(snapshot_complete, excluded.snapshot_complete)
			`).bind(tokenPayload.deviceId, day.usageDate, day.breakdowns.length ? 1 : 0, now, now));
			// Never infer ownership from channel, project=unknown or its privacy encoding.
			// A pre-migration row could be an independent import. Leave it untouched.
			const products = [...new Set(day.breakdowns.map(b => b.product).filter(p => p !== 'antigravity'))];
			if (v2 && products.length) statements.push(env.DB.prepare(`DELETE FROM daily_usage_breakdown
				WHERE device_id=? AND usage_date=? AND product IN (SELECT value FROM json_each(?))
				AND product <> 'antigravity' AND ingest_source='scanner' AND prior_estimated_cost_usd IS NULL
			`).bind(tokenPayload.deviceId, day.usageDate, JSON.stringify(products)));
		}

		for (const {
			breakdown: b,
			cost,
			cacheWrite5mTokens,
			cacheWrite1hTokens,
			rawProviders,
			rawModels,
		} of breakdownsByKey.values()) {
			const rawProject = b.project || "unknown";
			const extraMetrics: Record<string, unknown> = {
				cache_write_5m_tokens: cacheWrite5mTokens,
				cache_write_1h_tokens: cacheWrite1hTokens,
			};
			if (b.sourceOutputTokens != null) extraMetrics.source_output_tokens = b.sourceOutputTokens;
			if (b.costEvidence) extraMetrics.cost_evidence = b.costEvidence;
			if (b.costGranularity) extraMetrics.cost_granularity = b.costGranularity;
			const rawModelList = [...rawModels]
				.filter(Boolean)
				.sort((left, right) => left.localeCompare(right));
			if (rawModelList.some((rawModel) => rawModel !== b.model)) {
				extraMetrics.raw_models = rawModelList;
				extraMetrics.raw_model = rawModelList[0];
			}
			if (b.pricingModelKey && b.pricingModelKey !== b.model) {
				extraMetrics.pricing_model_key = b.pricingModelKey;
			}
			const rawProviderList = [...rawProviders];
			if (rawProviderList.some((provider) => provider !== b.provider)) {
				extraMetrics.raw_providers = rawProviderList;
			}
			const isFullPath =
				rawProject.startsWith("/") || /^[A-Z]:\\/i.test(rawProject);
			const projectDisplay =
				b.projectDisplay ??
				(isFullPath
					? rawProject.split("/").filter(Boolean).pop() || "unknown"
					: rawProject);
			const projectAlias = b.projectAlias ?? null;

			const managed = !!snapshot && b.product === 'antigravity';
			const legacyLocal = !isPartialDay && b.product === 'antigravity' && ['cli','ide'].includes(b.channel) && !managed;
			const independent = isPartialDay || b.channel === 'api' || (b.product === 'antigravity' && !managed && !legacyLocal);
			const source = independent ? 'import' : managed ? 'antigravity-local' : v2 ? 'scanner' : 'legacy';
			statements.push(env.DB.prepare(`
        INSERT INTO daily_usage_breakdown
          (device_id, usage_date, provider, product, channel, model, project,
           project_display, project_alias,
           event_count, session_count, input_tokens, cached_input_tokens, cache_write_tokens,
           output_tokens, reasoning_output_tokens, output_tokens_includes_reasoning,
           estimated_cost_usd, cost_status, cost_source, reported_cost_usd, reported_cost_source,
           pricing_version, extra_metrics_json, created_at, updated_at, ingest_source)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ${legacyLocal ? 'CASE WHEN EXISTS (SELECT 1 FROM antigravity_heads WHERE device_id=?1 AND usage_date=?2) THEN NULL ELSE ? END' : '?'}
        WHERE true
        ${managed ? '' : independent ? IMPORT_CONFLICT : SCAN_CONFLICT}
      `)
				.bind(
					tokenPayload.deviceId,
					day.usageDate,
					b.provider,
					b.product,
					b.channel,
					b.model || "unknown",
					rawProject,
					projectDisplay,
					projectAlias,
					b.eventCount,
					b.sessionCount ?? 0,
					b.inputTokens,
					b.cachedInputTokens,
					b.cacheWriteTokens,
					b.outputTokens,
					b.reasoningOutputTokens,
				inputOutputIncludesReasoning(b) ? 1 : 0,
					cost.estimatedCostUsd,
					cost.costStatus,
				cost.costSource,
				cost.reportedCostUsd ?? null,
				cost.reportedCostSource ?? null,
					cost.pricingVersion,
					JSON.stringify(extraMetrics),
					now,
					now,
					source,
			));
		}

		// Incoming totals exclude retained history/imports. Sum the committed row set once.
		statements.push(env.DB.prepare(`UPDATE daily_usage SET
			(event_count, input_tokens, cached_input_tokens, cache_write_tokens, output_tokens,
			 reasoning_output_tokens, estimated_cost_usd, cost_status, cost_source) = (
			 SELECT COALESCE(SUM(event_count),0), COALESCE(SUM(input_tokens),0), COALESCE(SUM(cached_input_tokens),0),
			 COALESCE(SUM(cache_write_tokens),0), COALESCE(SUM(output_tokens),0), COALESCE(SUM(reasoning_output_tokens),0),
			 ROUND(COALESCE(SUM(estimated_cost_usd),0),4), CASE WHEN MAX(cost_status='unavailable') THEN 'unavailable'
			 WHEN MAX(cost_status='estimated') THEN 'estimated' ELSE 'exact' END,
			 CASE WHEN COUNT(DISTINCT cost_source)>1 THEN 'mixed' ELSE COALESCE(MIN(cost_source),'legacy_unknown') END
			 FROM daily_usage_breakdown WHERE device_id=?1 AND usage_date=?2),
			 pricing_version=?3, updated_at=?4, ingest_id=lower(hex(randomblob(16)))
			 WHERE device_id=?1 AND usage_date=?2`).bind(tokenPayload.deviceId, day.usageDate, PRICING_VERSION, now));
		if (day.activity !== undefined) statements.push(...activityStatements(env, tokenPayload.deviceId, day.usageDate, day.activity.items, now));
		try {
			if (!snapshot?.replay) await env.DB.batch(statements);
		} catch (error) {
			if (/NOT NULL constraint failed: daily_usage_breakdown\.ingest_source\b/.test(String(error))) {
				return jsonError(409, 'SCAN_CONFLICT', `Scan for ${day.usageDate} was not applied: conflicting retained usage/cost or missing Antigravity evidence. Keep the original device and local logs; reconcile the day before retrying.`);
			}
			if (/import_collision/.test(String(error))) return jsonError(409, 'IMPORT_COLLISION', 'Existing row has different usage or unverifiable provenance');
			if (!snapshot || !/antigravity_(coverage|identity|order)|UNIQUE constraint failed/.test(String(error))) throw error;
			// A concurrent byte-identical retry may have won after our pre-read.
			const committed = await env.DB.prepare('SELECT digest FROM antigravity_heads WHERE device_id=? AND usage_date=?')
				.bind(tokenPayload.deviceId, day.usageDate).first<string>('digest');
			if (committed !== snapshot.digest) return jsonError(409, 'SNAPSHOT_CONFLICT', 'Scan conflicts with retained history or a concurrent scan; rescan before retrying');
		}

		const summary = await env.DB.prepare('SELECT estimated_cost_usd, cost_status, ingest_id FROM daily_usage WHERE device_id=? AND usage_date=?')
			.bind(tokenPayload.deviceId, day.usageDate).first<{estimated_cost_usd:number; cost_status:CostStatus; ingest_id:string}>();

		// 计算 top project / model 并回填 daily_usage
		const topProject = await env.DB.prepare(`
      SELECT COALESCE(project_alias, project_display) as project, SUM(estimated_cost_usd) as total_cost
      FROM daily_usage_breakdown
      WHERE device_id = ? AND usage_date = ?
      GROUP BY COALESCE(project_alias, project_display) ORDER BY total_cost DESC LIMIT 1
    `)
			.bind(tokenPayload.deviceId, day.usageDate)
			.first<{ project: string; total_cost: number }>();

		const topModelRows = await env.DB.prepare(`
      SELECT b.model, SUM(estimated_cost_usd) AS total_cost
      FROM daily_usage_breakdown b
      WHERE b.device_id = ? AND b.usage_date = ?
      GROUP BY b.model ORDER BY total_cost DESC, b.model ASC
    `)
			.bind(tokenPayload.deviceId, day.usageDate)
			.all<{ model: string; total_cost: number }>();
		const topModel = mergeCanonicalModelRows(
			(topModelRows.results ?? []).map((row) => ({
				model: row.model,
				estimatedCostUsd: row.total_cost,
			})),
		)[0];

		await env.DB.prepare(`
      UPDATE daily_usage
      SET top_project_by_cost = ?, top_project_cost_usd = ?,
          top_model_by_cost = ?, top_model_cost_usd = ?
      WHERE device_id = ? AND usage_date = ? AND ingest_id = ?
    `)
			.bind(
				topProject?.project ?? "unknown",
				topProject?.total_cost ?? 0,
				topModel?.value ?? "unknown",
				topModel?.estimatedCostUsd ?? 0,
				tokenPayload.deviceId,
				day.usageDate,
				summary?.ingest_id ?? null,
			)
			.run();

		costSummary[day.usageDate] = {
			estimatedCostUsd: summary?.estimated_cost_usd ?? 0,
			costStatus: summary?.cost_status ?? 'unavailable',
		};
	}

	// 更新 last_seen_at + 别名（sync 时自动同步本地别名）
	await env.DB.prepare(
		"UPDATE devices SET last_seen_at = ?, app_version = ?, public_label = COALESCE(?, public_label) WHERE device_id = ?",
	)
		.bind(
			now,
			body.device.appVersion,
			body.device.deviceAlias ?? null,
			tokenPayload.deviceId,
		)
		.run();

	return jsonNoStore({ daysProcessed: body.days.length, costSummary });
}

export function activityStatements(
	env: Env,
	deviceId: string,
	usageDate: string,
	items: IngestActivityItem[],
	now: string,
): D1PreparedStatement[] {
	const statements = [env.DB.prepare('DELETE FROM daily_activity_breakdown WHERE device_id = ? AND usage_date = ?').bind(deviceId, usageDate)];

		for (const item of items) {
			const count = Math.max(0, Math.floor(Number(item.count ?? 0)));
			if (count === 0) continue;
			const provider = canonicalizeProvider({
				provider: item.provider,
				product: item.product,
			});
			const product = item.product || "unknown";
			const rawProject = item.project || "unknown";
			const isFullPath =
				rawProject.startsWith("/") || /^[A-Z]:\\/i.test(rawProject);
			const projectDisplay =
				item.projectDisplay ??
				(isFullPath
					? rawProject.split("/").filter(Boolean).pop() || "unknown"
					: rawProject);

			statements.push(env.DB.prepare(`
        INSERT INTO daily_activity_breakdown
          (device_id, usage_date, provider, product, source, project,
           project_display, project_alias, kind, name, confidence, event_count,
           created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
				.bind(
					deviceId,
					usageDate,
					provider,
					product,
					item.source || `${provider}/${product}`,
					rawProject,
					projectDisplay,
					item.projectAlias ?? null,
					item.kind || "unknown",
					item.name || "unknown",
					item.confidence === "proxy" ? "proxy" : "exact",
					count,
					now,
					now,
				));
		}
	return statements;
}

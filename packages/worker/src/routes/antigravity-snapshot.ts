import type { IngestDay } from '@aiusage/shared';

export class SnapshotConflict extends Error {}
export class InvalidSnapshot extends Error {}

/** SQL below is added to ingest's *same day batch*. Pre-reads only optimize
 * exact retries. All admission/ownership checks that authorize DELETE run in D1. */
export async function prepareSnapshot(db: D1Database, device: string, day: IngestDay) {
  const s = day.antigravitySnapshot!;
  if (day.snapshotComplete !== true || s.version !== 1 || typeof s.writer !== 'string' || !/^[\da-f-]{36}$/i.test(s.writer)
      || !Number.isSafeInteger(s.revision) || s.revision < 1) throw new InvalidSnapshot('Invalid Antigravity scan revision');
  if (!Array.isArray(s.sources) || !s.sources.length || s.sources.some(id => typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id))
      || new Set(s.sources).size !== s.sources.length) throw new InvalidSnapshot('Missing or invalid source inventory');
  const ids = new Set<string>();
  const statements: D1PreparedStatement[] = [];
  const date = day.usageDate;
  for (const b of day.breakdowns) {
    if (b.product !== 'antigravity') {
      if (b.antigravityEvents !== undefined) throw new InvalidSnapshot('Unexpected event evidence');
      continue;
    }
    const events = b.antigravityEvents;
    if (!['cli','ide'].includes(b.channel) || !b.project || !Array.isArray(events) || !events.length || events.length !== b.eventCount) throw new InvalidSnapshot('Missing Antigravity row evidence');
    const totals = [0, 0, 0, 0, 0];
    for (const event of events) {
      if (!Array.isArray(event) || event.length !== 6 || typeof event[0] !== 'string' || !/^[0-9a-f]{64}$/.test(event[0]) || ids.has(event[0])) throw new InvalidSnapshot('Invalid or duplicate event identity');
      ids.add(event[0]);
      totals.forEach((_, i) => {
        const n = event[i + 1];
        if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new InvalidSnapshot('Invalid event counters');
        totals[i] += n;
      });
    }
    if ([b.inputTokens,b.cachedInputTokens,b.cacheWriteTokens,b.outputTokens,b.reasoningOutputTokens].some((n,i) => !Number.isSafeInteger(n) || n !== totals[i])) throw new InvalidSnapshot('Event counters do not reconcile');
    for (let i = 0; i < events.length; i += 250) {
      statements.push(db.prepare(`INSERT INTO antigravity_events(device_id,event_id,usage_date,project,tokens,revision)
        SELECT ?, json_extract(value,'$[0]'), ?, ?, json_remove(value,'$[0]'), ? FROM json_each(?) WHERE true
        ON CONFLICT(device_id,event_id) DO UPDATE SET usage_date=excluded.usage_date, project=excluded.project,
        tokens=excluded.tokens, revision=excluded.revision`).bind(device, date, b.project, s.revision, JSON.stringify(events.slice(i,i+250))));
    }
  }
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(day)))), n => n.toString(16).padStart(2,'0')).join('');
  const head = await db.prepare('SELECT writer, revision, digest FROM antigravity_heads WHERE device_id=? AND usage_date=?').bind(device,date).first<{writer:string;revision:number;digest:string}>();
  if (head && head.writer === s.writer && head.revision === s.revision && head.digest === digest) return { replay: true, digest, statements: [] };
  if (head && (head.writer !== s.writer || head.revision >= s.revision)) throw new SnapshotConflict('Out-of-order or conflicting Antigravity scan');
  const projects = `SELECT DISTINCT project FROM antigravity_events WHERE device_id=?1 AND usage_date=?2 AND revision=?4`;
  statements.push(db.prepare(`INSERT INTO antigravity_heads(device_id,usage_date,writer,revision,digest,sources,coverage_ok)
    SELECT ?1,?2,?3,?4,?5,?6,
      NOT EXISTS (SELECT 1 FROM antigravity_events WHERE device_id=?1 AND usage_date=?2 AND revision<>?4 AND project IN (${projects}))
      AND NOT EXISTS (SELECT 1 FROM daily_usage_breakdown WHERE device_id=?1 AND usage_date=?2 AND product='antigravity'
        AND channel IN ('cli','ide') AND (ingest_source='legacy' OR prior_estimated_cost_usd IS NOT NULL OR reported_cost_usd IS NOT NULL) AND project IN (${projects}))
    WHERE true ON CONFLICT(device_id,usage_date) DO UPDATE SET writer=excluded.writer, revision=excluded.revision,
      digest=excluded.digest,sources=excluded.sources,coverage_ok=excluded.coverage_ok`).bind(device,date,s.writer,s.revision,digest,JSON.stringify(s.sources)));
  statements.push(db.prepare(`DELETE FROM daily_usage_breakdown WHERE device_id=? AND usage_date=? AND product='antigravity'
    AND ingest_source='antigravity-local' AND project IN (SELECT project FROM antigravity_events WHERE device_id=? AND usage_date=? AND revision=?)`).bind(device,date,device,date,s.revision));
  return { replay: false, digest, statements };
}

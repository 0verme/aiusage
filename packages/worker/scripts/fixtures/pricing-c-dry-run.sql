-- Synthetic data. Load only into an empty, isolated local D1 in a task worktree.
INSERT INTO devices (device_id, timezone, first_seen_at, last_seen_at)
VALUES ('fixture-c', 'UTC', '2026-11-30T12:00:00Z', '2026-12-02T12:00:00Z');

INSERT INTO daily_usage (device_id, usage_date, created_at, updated_at)
VALUES ('fixture-c', '2026-11-30', 'fixture', 'fixture'),
       ('fixture-c', '2026-12-01', 'fixture', 'fixture'),
       ('fixture-c', '2026-12-02', 'fixture', 'fixture');

INSERT INTO daily_usage_breakdown (
  device_id, usage_date, provider, product, model, event_count, session_count,
  input_tokens, cached_input_tokens, output_tokens, estimated_cost_usd,
  cost_status, cost_source, pricing_version, created_at, updated_at
)
VALUES
  ('fixture-c', '2026-11-30', 'google', 'antigravity', 'gemini-4-carbon', 10, 1, 1000000, 1000000, 1000000, 12.1, 'exact', 'catalog_estimate', '2026-11-22-route-pricing-v1', 'fixture', 'fixture'),
  ('fixture-c', '2026-12-01', 'google', 'antigravity', 'gemini-4-carbon', 10, 1, 1000000, 1000000, 1000000, 12.1, 'exact', 'catalog_estimate', '2026-11-22-route-pricing-v1', 'fixture', 'fixture'),
  ('fixture-c', '2026-12-02', 'google', 'antigravity', 'gemini-4-carbon', 10, 1, 1000000, 1000000, 1000000, 12.1, 'exact', 'catalog_estimate', '2026-11-22-route-pricing-v1', 'fixture', 'fixture'),
  ('fixture-c', '2026-12-02', 'anthropic', 'claude-code', 'claude-fable-5-2', 10, 1, 1000000, 1000000, 1000000, 0, 'unavailable', 'unavailable', '2026-11-22-route-pricing-v1', 'fixture', 'fixture'),
  ('fixture-c', '2026-12-02', 'google', 'antigravity', 'gemini-3.8-flash-tiered', 10, 1, 1000000, 1000000, 1000000, 0, 'unavailable', 'unavailable', '2026-11-22-route-pricing-v1', 'fixture', 'fixture');

UPDATE daily_usage SET
  (event_count, input_tokens, cached_input_tokens, output_tokens, estimated_cost_usd, cost_status, cost_source) = (
    SELECT sum(event_count), sum(input_tokens), sum(cached_input_tokens), sum(output_tokens), sum(estimated_cost_usd),
      CASE WHEN sum(cost_status = 'unavailable') > 0 THEN 'unavailable' ELSE 'exact' END,
      CASE WHEN sum(cost_status = 'unavailable') > 0 THEN 'mixed' ELSE 'catalog_estimate' END
    FROM daily_usage_breakdown b WHERE b.device_id = daily_usage.device_id AND b.usage_date = daily_usage.usage_date
  ), pricing_version = '2026-11-22-route-pricing-v1';

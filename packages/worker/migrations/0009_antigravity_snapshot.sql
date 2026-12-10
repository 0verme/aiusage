-- Additive only. Do not infer ownership of any pre-migration row.
ALTER TABLE daily_usage_breakdown ADD COLUMN ingest_source TEXT NOT NULL DEFAULT 'legacy'
  CONSTRAINT import_collision CHECK (ingest_source <> 'collision');
-- Optimistic guard for derived canonical top-model/project, calculated in JS.
ALTER TABLE daily_usage ADD COLUMN ingest_id TEXT;
CREATE TABLE antigravity_heads (
  device_id TEXT NOT NULL, usage_date TEXT NOT NULL, writer TEXT NOT NULL,
  revision INTEGER NOT NULL, digest TEXT NOT NULL, sources TEXT NOT NULL,
  coverage_ok INTEGER NOT NULL CONSTRAINT antigravity_coverage CHECK (coverage_ok = 1),
  PRIMARY KEY (device_id, usage_date)
);
CREATE TRIGGER antigravity_order BEFORE UPDATE ON antigravity_heads
WHEN NEW.writer <> OLD.writer OR NEW.revision <= OLD.revision
BEGIN SELECT RAISE(ABORT, 'antigravity_order'); END;
CREATE TRIGGER antigravity_sources BEFORE UPDATE ON antigravity_heads
WHEN EXISTS (SELECT value FROM json_each(OLD.sources) EXCEPT SELECT value FROM json_each(NEW.sources))
BEGIN SELECT RAISE(ABORT, 'antigravity_coverage'); END;

-- An event can never silently migrate between two independently committed days/projects.
CREATE TABLE antigravity_events (
  device_id TEXT NOT NULL, event_id TEXT NOT NULL, usage_date TEXT NOT NULL,
  project TEXT NOT NULL, tokens TEXT NOT NULL, revision INTEGER NOT NULL,
  PRIMARY KEY (device_id, event_id)
);
CREATE INDEX antigravity_day ON antigravity_events(device_id, usage_date, revision, project);
CREATE TRIGGER antigravity_identity BEFORE UPDATE ON antigravity_events
WHEN NEW.usage_date <> OLD.usage_date OR NEW.project <> OLD.project
  OR EXISTS (SELECT 1 FROM json_each(OLD.tokens) t WHERE t.value > json_extract(NEW.tokens, '$[' || t.key || ']'))
BEGIN SELECT RAISE(ABORT, 'antigravity_identity'); END;

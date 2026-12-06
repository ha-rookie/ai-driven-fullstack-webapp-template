-- Existing environment-wide operations control row; no separate control store.
ALTER TABLE operation_modes ADD COLUMN ai_global_enabled INTEGER NOT NULL DEFAULT 1 CHECK(ai_global_enabled IN (0,1));
ALTER TABLE operation_modes ADD COLUMN ai_rename_enabled INTEGER NOT NULL DEFAULT 1 CHECK(ai_rename_enabled IN (0,1));
ALTER TABLE operation_modes ADD COLUMN ai_triage_enabled INTEGER NOT NULL DEFAULT 1 CHECK(ai_triage_enabled IN (0,1));
ALTER TABLE operation_modes ADD COLUMN ai_provider_enabled INTEGER NOT NULL DEFAULT 1 CHECK(ai_provider_enabled IN (0,1));
ALTER TABLE operation_modes ADD COLUMN ai_version INTEGER NOT NULL DEFAULT 1 CHECK(typeof(ai_version)='integer' AND ai_version BETWEEN 1 AND 9007199254740991);
ALTER TABLE operation_modes ADD COLUMN ai_updated_at TEXT;
ALTER TABLE operation_modes ADD COLUMN ai_updated_by TEXT;
ALTER TABLE operation_modes ADD COLUMN ai_reason TEXT;

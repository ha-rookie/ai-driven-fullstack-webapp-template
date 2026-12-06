CREATE TABLE usage_ledger (
  environment TEXT NOT NULL CHECK(environment IN ('local','test')),
  occurrence_key TEXT NOT NULL CHECK(length(occurrence_key)=64),
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64),
  tenant_id TEXT NOT NULL CHECK(length(tenant_id) BETWEEN 1 AND 128),
  occurred_at TEXT NOT NULL,
  record_json TEXT NOT NULL CHECK(json_valid(record_json) AND length(CAST(record_json AS BLOB))<=4096),
  PRIMARY KEY(environment,occurrence_key),
  CHECK(json_extract(record_json,'$.environment') IS environment
    AND json_extract(record_json,'$.key') IS occurrence_key
    AND json_extract(record_json,'$.fingerprint') IS fingerprint
    AND json_extract(record_json,'$.tenantId') IS tenant_id
    AND json_extract(record_json,'$.occurredAt') IS occurred_at)
);
CREATE INDEX usage_ledger_time ON usage_ledger(environment,tenant_id,occurred_at,occurrence_key);
CREATE INDEX usage_ledger_execution ON usage_ledger(environment,tenant_id,json_extract(record_json,'$.execution.kind'),json_extract(record_json,'$.execution.id'));
CREATE TRIGGER usage_ledger_immutable BEFORE UPDATE ON usage_ledger
BEGIN SELECT RAISE(ABORT,'immutable usage occurrence'); END;
CREATE TRIGGER usage_ledger_no_delete BEFORE DELETE ON usage_ledger
BEGIN SELECT RAISE(ABORT,'usage retention requires explicit policy'); END;

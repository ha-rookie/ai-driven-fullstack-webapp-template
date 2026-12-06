-- Shared enforcement state, not billing or audit history.
CREATE TABLE agent_rate_buckets (
  environment TEXT NOT NULL CHECK(environment IN ('local','test')),
  bucket_key TEXT NOT NULL CHECK(length(bucket_key) BETWEEN 1 AND 256),
  count INTEGER NOT NULL CHECK(count BETWEEN 1 AND 9007199254740991),
  reset_at_ms INTEGER NOT NULL CHECK(reset_at_ms>0),
  PRIMARY KEY(environment,bucket_key)
);
CREATE INDEX agent_rate_bucket_expiry ON agent_rate_buckets(environment,reset_at_ms);
CREATE TABLE agent_quota_reservations (
  environment TEXT NOT NULL CHECK(environment IN ('local','test')),
  lease_id TEXT NOT NULL CHECK(length(lease_id) BETWEEN 1 AND 128),
  owner_key TEXT NOT NULL CHECK(length(owner_key)=64),
  bucket_keys TEXT NOT NULL CHECK(json_valid(bucket_keys) AND json_type(bucket_keys)='array' AND json_array_length(bucket_keys) BETWEEN 1 AND 5),
  quota_expires_at_ms INTEGER NOT NULL,
  lease_expires_at_ms INTEGER NOT NULL,
  released INTEGER NOT NULL DEFAULT 0 CHECK(released IN (0,1)),
  PRIMARY KEY(environment,lease_id)
);
CREATE INDEX agent_quota_expiry ON agent_quota_reservations(environment,released,quota_expires_at_ms);

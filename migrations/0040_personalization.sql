-- #292 Personalization. Local-first. Remote migration requires its own gate.
PRAGMA foreign_keys = ON;
CREATE TABLE personalization_favorites (
  environment TEXT NOT NULL CHECK(environment IN ('local','test','preview','production')),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK(length(target_type) BETWEEN 1 AND 64),
  target_key TEXT NOT NULL CHECK(length(target_key) BETWEEN 1 AND 128),
  created_at INTEGER NOT NULL CHECK(typeof(created_at)='integer' AND created_at BETWEEN 1 AND 9007199254740991),
  version INTEGER NOT NULL DEFAULT 1 CHECK(typeof(version)='integer' AND version BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY(environment,user_id,target_type,target_key)
);
CREATE INDEX idx_personalization_favorites_order ON personalization_favorites(environment,user_id,created_at DESC,target_type,target_key);
CREATE TABLE personalization_pinned_placements (
  environment TEXT NOT NULL CHECK(environment IN ('local','test','preview','production')),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  placement TEXT NOT NULL CHECK(length(placement) BETWEEN 1 AND 64),
  version INTEGER NOT NULL CHECK(typeof(version)='integer' AND version BETWEEN 1 AND 9007199254740991),
  items_json TEXT NOT NULL CHECK(length(items_json)<=65536 AND json_valid(items_json) AND json_type(items_json)='array' AND json_array_length(items_json)<=100),
  PRIMARY KEY(environment,user_id,placement)
);
CREATE TABLE personalization_recents (
  environment TEXT NOT NULL CHECK(environment IN ('local','test','preview','production')),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK(length(target_type) BETWEEN 1 AND 64),
  target_key TEXT NOT NULL CHECK(length(target_key) BETWEEN 1 AND 128),
  last_accessed_at INTEGER NOT NULL CHECK(typeof(last_accessed_at)='integer' AND last_accessed_at BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY(environment,user_id,target_type,target_key)
);
CREATE INDEX idx_personalization_recents_order ON personalization_recents(environment,user_id,last_accessed_at DESC,target_type,target_key);

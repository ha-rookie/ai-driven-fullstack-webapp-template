-- #293: owner/environment-scoped notification preferences. Local-first.
PRAGMA foreign_keys = ON;
CREATE TABLE notification_preferences (
  environment TEXT NOT NULL CHECK(environment IN ('local','test','preview','production')),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  schema_version INTEGER NOT NULL CHECK(typeof(schema_version)='integer' AND schema_version=1),
  version INTEGER NOT NULL CHECK(typeof(version)='integer' AND version BETWEEN 1 AND 9007199254740991),
  channels_json TEXT NOT NULL CHECK(length(channels_json)<=16384 AND json_valid(channels_json) AND json_type(channels_json)='object'),
  categories_json TEXT NOT NULL CHECK(length(categories_json)<=16384 AND json_valid(categories_json) AND json_type(categories_json)='object'),
  updated_at TEXT NOT NULL CHECK(length(updated_at)=24),
  PRIMARY KEY(environment,user_id)
);

-- #278: Local-first, environment-scoped agent registry. No credential issuance or seed.
PRAGMA foreign_keys = ON;
CREATE TABLE agent_identities (
  environment TEXT NOT NULL CHECK(environment IN ('local','test','preview','production')),
  id TEXT NOT NULL CHECK(length(id) BETWEEN 1 AND 128),
  status TEXT NOT NULL CHECK(status IN ('active','disabled','revoked')),
  grants_json TEXT NOT NULL CHECK(length(grants_json)<=32768 AND json_valid(grants_json) AND json_type(grants_json)='array'),
  PRIMARY KEY(environment,id)
);
CREATE TABLE agent_clients (
  environment TEXT NOT NULL CHECK(environment IN ('local','test','preview','production')),
  id TEXT NOT NULL CHECK(length(id) BETWEEN 1 AND 128),
  status TEXT NOT NULL CHECK(status IN ('active','disabled','revoked')),
  grants_json TEXT NOT NULL CHECK(length(grants_json)<=32768 AND json_valid(grants_json) AND json_type(grants_json)='array'),
  PRIMARY KEY(environment,id)
);
CREATE TABLE agent_connections (
  environment TEXT NOT NULL,
  id TEXT NOT NULL CHECK(length(id) BETWEEN 1 AND 128),
  agent_id TEXT NOT NULL,
  instance_id TEXT NOT NULL CHECK(length(instance_id) BETWEEN 1 AND 128),
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK(status IN ('active','disabled','revoked')),
  consent_active INTEGER NOT NULL CHECK(consent_active IN (0,1)),
  PRIMARY KEY(environment,id),
  UNIQUE(environment,agent_id,instance_id,client_id,user_id),
  FOREIGN KEY(environment,agent_id) REFERENCES agent_identities(environment,id) ON DELETE CASCADE,
  FOREIGN KEY(environment,client_id) REFERENCES agent_clients(environment,id) ON DELETE CASCADE
);
CREATE INDEX idx_agent_connections_user ON agent_connections(user_id);
CREATE INDEX idx_agent_connections_client ON agent_connections(environment,client_id);
CREATE TABLE agent_credentials (
  environment TEXT NOT NULL,
  token_hash TEXT NOT NULL CHECK(length(token_hash)=43),
  connection_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL CHECK(typeof(expires_at)='integer' AND expires_at BETWEEN 1 AND 9007199254740991),
  status TEXT NOT NULL CHECK(status IN ('active','revoked')),
  grants_json TEXT NOT NULL CHECK(length(grants_json)<=32768 AND json_valid(grants_json) AND json_type(grants_json)='array'),
  PRIMARY KEY(environment,token_hash),
  FOREIGN KEY(environment,connection_id) REFERENCES agent_connections(environment,id) ON DELETE CASCADE
);
CREATE INDEX idx_agent_credentials_connection ON agent_credentials(environment,connection_id);

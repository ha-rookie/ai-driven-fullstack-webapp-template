-- #279 durable fixed proposal and one-use execution state. Local migration only.
PRAGMA foreign_keys = ON;
CREATE TABLE agent_approval_proposals (
  environment TEXT NOT NULL CHECK(environment IN ('local','test','preview','production')),
  id TEXT NOT NULL CHECK(length(id) BETWEEN 1 AND 128),
  agent_id TEXT NOT NULL CHECK(length(agent_id) BETWEEN 1 AND 128),
  instance_id TEXT NOT NULL CHECK(length(instance_id) BETWEEN 1 AND 128),
  client_id TEXT NOT NULL CHECK(length(client_id) BETWEEN 1 AND 128),
  requester_id TEXT NOT NULL CHECK(length(requester_id) BETWEEN 1 AND 128),
  approver_id TEXT NOT NULL CHECK(length(approver_id) BETWEEN 1 AND 128 AND approver_id<>requester_id),
  scope_id TEXT NOT NULL CHECK(length(scope_id) BETWEEN 1 AND 128),
  resource_id TEXT NOT NULL CHECK(length(resource_id) BETWEEN 1 AND 128),
  tool_id TEXT NOT NULL CHECK(length(tool_id) BETWEEN 1 AND 128),
  action TEXT NOT NULL CHECK(length(action) BETWEEN 1 AND 128),
  policy_version INTEGER NOT NULL CHECK(typeof(policy_version)='integer' AND policy_version BETWEEN 1 AND 9007199254740991),
  target_version INTEGER NOT NULL CHECK(typeof(target_version)='integer' AND target_version BETWEEN 1 AND 9007199254740990),
  params_json TEXT NOT NULL CHECK(length(CAST(params_json AS BLOB))<=8192 AND json_valid(params_json)),
  reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 512),
  expires_at INTEGER NOT NULL CHECK(typeof(expires_at)='integer' AND expires_at BETWEEN 1 AND 9007199254740991),
  state TEXT NOT NULL CHECK(state IN ('initializing','pending','approved','rejected','revision_required','expired','executing','executed','unknown')),
  revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision BETWEEN 1 AND 9007199254740991),
  workflow_id TEXT UNIQUE REFERENCES workflow_instances(id) ON DELETE RESTRICT,
  decided_by TEXT,
  PRIMARY KEY(environment,id),
  CHECK((state='initializing' AND workflow_id IS NULL AND decided_by IS NULL) OR
        (state='pending' AND workflow_id IS NOT NULL AND decided_by IS NULL) OR
        (state='expired' AND workflow_id IS NOT NULL AND (decided_by IS NULL OR decided_by=approver_id)) OR
        (state IN ('approved','rejected','revision_required','executing','executed','unknown') AND
          workflow_id IS NOT NULL AND decided_by IS NOT NULL AND decided_by=approver_id))
);
CREATE INDEX idx_agent_approval_approver ON agent_approval_proposals(environment,approver_id,state,expires_at);
CREATE TRIGGER agent_approval_insert_initial BEFORE INSERT ON agent_approval_proposals
WHEN NEW.state<>'initializing' OR NEW.revision<>1
BEGIN SELECT RAISE(ABORT,'invalid approval creation'); END;
CREATE TRIGGER agent_approval_snapshot_fixed BEFORE UPDATE ON agent_approval_proposals
WHEN NEW.environment IS NOT OLD.environment OR NEW.id IS NOT OLD.id OR
 NEW.agent_id IS NOT OLD.agent_id OR NEW.instance_id IS NOT OLD.instance_id OR
 NEW.client_id IS NOT OLD.client_id OR NEW.requester_id IS NOT OLD.requester_id OR
 NEW.approver_id IS NOT OLD.approver_id OR NEW.scope_id IS NOT OLD.scope_id OR
 NEW.resource_id IS NOT OLD.resource_id OR NEW.tool_id IS NOT OLD.tool_id OR
 NEW.action IS NOT OLD.action OR NEW.policy_version IS NOT OLD.policy_version OR
 NEW.target_version IS NOT OLD.target_version OR NEW.params_json IS NOT OLD.params_json OR
 NEW.reason IS NOT OLD.reason OR NEW.expires_at IS NOT OLD.expires_at OR
 (OLD.workflow_id IS NOT NULL AND NEW.workflow_id IS NOT OLD.workflow_id) OR
 (OLD.decided_by IS NOT NULL AND NEW.decided_by IS NOT OLD.decided_by)
BEGIN SELECT RAISE(ABORT,'immutable approval snapshot'); END;
CREATE TRIGGER agent_approval_transition BEFORE UPDATE ON agent_approval_proposals
WHEN NEW.revision<>OLD.revision+1 OR NOT (
 (OLD.state='initializing' AND NEW.state='pending') OR
 (OLD.state='pending' AND NEW.state IN ('approved','rejected','revision_required','expired')) OR
 (OLD.state='approved' AND NEW.state IN ('executing','expired')) OR
 (OLD.state='executing' AND NEW.state IN ('executed','unknown')))
BEGIN SELECT RAISE(ABORT,'invalid approval transition'); END;

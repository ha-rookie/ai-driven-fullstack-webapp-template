-- #281 Agent metadata only; #51 async_job_runs remains execution state authority.
CREATE TABLE agent_tasks (
  environment TEXT NOT NULL CHECK(environment IN ('local','test','preview','production')),
  task_id TEXT NOT NULL CHECK(length(task_id) BETWEEN 1 AND 128),
  run_id TEXT NOT NULL CHECK(length(run_id) BETWEEN 1 AND 128 AND run_id<>task_id),
  agent_id TEXT NOT NULL CHECK(length(agent_id) BETWEEN 1 AND 128),
  instance_id TEXT NOT NULL CHECK(length(instance_id) BETWEEN 1 AND 128),
  client_id TEXT NOT NULL CHECK(length(client_id) BETWEEN 1 AND 128),
  requester_id TEXT NOT NULL CHECK(length(requester_id) BETWEEN 1 AND 128),
  scope_id TEXT NOT NULL CHECK(length(scope_id) BETWEEN 1 AND 128),
  resource_id TEXT NOT NULL CHECK(length(resource_id) BETWEEN 1 AND 128),
  tool_id TEXT NOT NULL CHECK(length(tool_id) BETWEEN 1 AND 128),
  action TEXT NOT NULL CHECK(length(action) BETWEEN 1 AND 128),
  mode TEXT NOT NULL CHECK(mode IN ('read','write')),
  submission_key TEXT NOT NULL CHECK(length(submission_key)=75 AND substr(submission_key,1,11)='agent-task:'),
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64),
  correlation_id TEXT NOT NULL CHECK(length(correlation_id) BETWEEN 1 AND 128),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL CHECK(updated_at>=created_at),
  expires_at INTEGER NOT NULL CHECK(typeof(expires_at)='integer' AND expires_at>0),
  revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision BETWEEN 1 AND 9007199254740991),
  gate TEXT NOT NULL CHECK(gate IN ('ready','waiting_approval','released','cancelled','expired')),
  approval_id TEXT,
  PRIMARY KEY(environment,task_id),
  UNIQUE(environment,run_id), UNIQUE(environment,submission_key), UNIQUE(environment,approval_id),
  FOREIGN KEY(environment,approval_id) REFERENCES agent_approval_proposals(environment,id) ON DELETE RESTRICT,
  CHECK((mode='read' AND approval_id IS NULL AND gate<>'waiting_approval') OR
        (mode='write' AND gate<>'ready' AND (gate<>'released' OR approval_id IS NOT NULL)))
);
CREATE INDEX idx_agent_tasks_owner ON agent_tasks(environment,requester_id,scope_id,updated_at,task_id);
CREATE TRIGGER agent_task_initial BEFORE INSERT ON agent_tasks
WHEN NEW.revision<>1 OR NEW.approval_id IS NOT NULL OR
 NOT ((NEW.mode='read' AND NEW.gate='ready') OR (NEW.mode='write' AND NEW.gate='waiting_approval'))
BEGIN SELECT RAISE(ABORT,'invalid task initial state'); END;
CREATE TRIGGER agent_task_fixed BEFORE UPDATE ON agent_tasks
WHEN NEW.environment IS NOT OLD.environment OR NEW.task_id IS NOT OLD.task_id OR NEW.run_id IS NOT OLD.run_id OR
 NEW.agent_id IS NOT OLD.agent_id OR NEW.instance_id IS NOT OLD.instance_id OR NEW.client_id IS NOT OLD.client_id OR
 NEW.requester_id IS NOT OLD.requester_id OR NEW.scope_id IS NOT OLD.scope_id OR NEW.resource_id IS NOT OLD.resource_id OR
 NEW.tool_id IS NOT OLD.tool_id OR NEW.action IS NOT OLD.action OR NEW.mode IS NOT OLD.mode OR
 NEW.submission_key IS NOT OLD.submission_key OR NEW.fingerprint IS NOT OLD.fingerprint OR
 NEW.correlation_id IS NOT OLD.correlation_id OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at OR
 (OLD.approval_id IS NOT NULL AND NEW.approval_id IS NOT OLD.approval_id)
BEGIN SELECT RAISE(ABORT,'immutable task metadata'); END;
CREATE TRIGGER agent_task_transition BEFORE UPDATE ON agent_tasks
WHEN NEW.revision<>OLD.revision+1 OR NEW.updated_at<OLD.updated_at OR NOT (
 (OLD.gate='ready' AND NEW.gate IN ('released','cancelled','expired') AND NEW.approval_id IS OLD.approval_id) OR
 (OLD.gate='waiting_approval' AND NEW.gate IN ('cancelled','expired') AND NEW.approval_id IS OLD.approval_id) OR
 (OLD.gate='waiting_approval' AND NEW.gate='waiting_approval' AND OLD.approval_id IS NULL AND NEW.approval_id IS NOT NULL) OR
 (OLD.gate='waiting_approval' AND NEW.gate='released' AND OLD.approval_id IS NOT NULL AND NEW.approval_id IS OLD.approval_id))
BEGIN SELECT RAISE(ABORT,'invalid task transition'); END;

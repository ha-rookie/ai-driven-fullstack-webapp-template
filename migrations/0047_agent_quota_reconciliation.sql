ALTER TABLE agent_quota_reservations ADD COLUMN execution_kind TEXT CHECK(execution_kind IN ('task','approval'));
ALTER TABLE agent_quota_reservations ADD COLUMN execution_id TEXT;
ALTER TABLE agent_quota_reservations ADD COLUMN execution_revision INTEGER;
CREATE TRIGGER agent_quota_execution_binding BEFORE UPDATE OF execution_kind,execution_id,execution_revision ON agent_quota_reservations
WHEN OLD.execution_kind IS NOT NULL OR NEW.execution_kind IS NULL OR NEW.execution_id IS NULL
 OR length(NEW.execution_id) NOT BETWEEN 1 AND 128 OR NEW.execution_revision IS NULL
 OR typeof(NEW.execution_revision)<>'integer' OR NEW.execution_revision NOT BETWEEN 1 AND 9007199254740989
 OR OLD.released<>0
BEGIN SELECT RAISE(ABORT,'invalid quota execution binding'); END;

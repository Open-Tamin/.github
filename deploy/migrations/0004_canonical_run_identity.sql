-- Reject only new malformed identities; preserve historical WORM evidence.
CREATE TRIGGER IF NOT EXISTS handoff_approvals_canonical_run BEFORE INSERT ON handoff_approvals
WHEN length(NEW.run_id) NOT BETWEEN 1 AND 20 OR NEW.run_id GLOB '*[^0-9]*' OR substr(NEW.run_id,1,1)='0'
 OR length(NEW.run_attempt) NOT BETWEEN 1 AND 20 OR NEW.run_attempt GLOB '*[^0-9]*' OR substr(NEW.run_attempt,1,1)='0'
BEGIN SELECT RAISE(ABORT,'noncanonical run identity'); END;

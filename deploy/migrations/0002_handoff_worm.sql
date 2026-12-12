-- WORM must hold even when SQLite recursive_triggers is disabled (INSERT OR REPLACE).
-- The stage writer now skips existing receipts/checkpoints explicitly before INSERT.
CREATE TRIGGER IF NOT EXISTS handoff_approvals_no_replace BEFORE INSERT ON handoff_approvals
WHEN EXISTS(SELECT 1 FROM handoff_approvals WHERE run_id=NEW.run_id AND run_attempt=NEW.run_attempt)
BEGIN SELECT RAISE(ABORT,'immutable approval'); END;
CREATE TRIGGER IF NOT EXISTS handoff_receipts_no_replace BEFORE INSERT ON handoff_receipts
WHEN EXISTS(SELECT 1 FROM handoff_receipts WHERE (run_id=NEW.run_id AND run_attempt=NEW.run_attempt) OR token_id=NEW.token_id)
BEGIN SELECT RAISE(ABORT,'immutable receipt'); END;
CREATE TRIGGER IF NOT EXISTS handoff_staged_no_replace BEFORE INSERT ON handoff_staged
WHEN EXISTS(SELECT 1 FROM handoff_staged WHERE run_id=NEW.run_id AND run_attempt=NEW.run_attempt)
BEGIN SELECT RAISE(ABORT,'immutable staged evidence'); END;

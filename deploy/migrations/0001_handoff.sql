-- Private controller staging only. No application or production deployment authority.
CREATE TABLE IF NOT EXISTS handoff_approvals (
 source_sha TEXT NOT NULL CHECK(length(source_sha)=40),
 workflow_sha TEXT NOT NULL CHECK(length(workflow_sha)=40),
 run_id TEXT NOT NULL,
 run_attempt TEXT NOT NULL,
 expires_at INTEGER NOT NULL,
 evidence_ref TEXT NOT NULL CHECK(length(evidence_ref) BETWEEN 1 AND 256),
 PRIMARY KEY(run_id,run_attempt)
);
CREATE TABLE IF NOT EXISTS handoff_receipts (
 run_id TEXT NOT NULL,
 run_attempt TEXT NOT NULL,
 source_sha TEXT NOT NULL,
 workflow_sha TEXT NOT NULL,
 artifact_sha256 TEXT NOT NULL CHECK(length(artifact_sha256)=64),
 token_id TEXT NOT NULL UNIQUE,
 reserved_at INTEGER NOT NULL,
 PRIMARY KEY(run_id,run_attempt),
 FOREIGN KEY(run_id,run_attempt) REFERENCES handoff_approvals(run_id,run_attempt)
);
CREATE TABLE IF NOT EXISTS handoff_staged (
 run_id TEXT NOT NULL,
 run_attempt TEXT NOT NULL,
 artifact_sha256 TEXT NOT NULL CHECK(length(artifact_sha256)=64),
 staged_at INTEGER NOT NULL,
 PRIMARY KEY(run_id,run_attempt),
 FOREIGN KEY(run_id,run_attempt) REFERENCES handoff_receipts(run_id,run_attempt)
);
CREATE TRIGGER IF NOT EXISTS handoff_receipts_no_update BEFORE UPDATE ON handoff_receipts BEGIN SELECT RAISE(ABORT,'immutable receipt'); END;
CREATE TRIGGER IF NOT EXISTS handoff_receipts_no_delete BEFORE DELETE ON handoff_receipts BEGIN SELECT RAISE(ABORT,'immutable receipt'); END;
CREATE TRIGGER IF NOT EXISTS handoff_staged_no_update BEFORE UPDATE ON handoff_staged BEGIN SELECT RAISE(ABORT,'immutable staged evidence'); END;
CREATE TRIGGER IF NOT EXISTS handoff_staged_no_delete BEFORE DELETE ON handoff_staged BEGIN SELECT RAISE(ABORT,'immutable staged evidence'); END;
CREATE TRIGGER IF NOT EXISTS handoff_approvals_no_update BEFORE UPDATE ON handoff_approvals BEGIN SELECT RAISE(ABORT,'immutable approval'); END;
CREATE TRIGGER IF NOT EXISTS handoff_approvals_no_delete BEFORE DELETE ON handoff_approvals BEGIN SELECT RAISE(ABORT,'immutable approval'); END;

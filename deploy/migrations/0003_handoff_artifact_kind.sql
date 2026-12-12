-- One immutable admission, typed artifact, same receipt/staging rail. Prior rows remain source.
ALTER TABLE handoff_approvals ADD COLUMN artifact_kind TEXT NOT NULL DEFAULT 'source' CHECK(artifact_kind IN ('source','release-build'));

-- from 20261218222950_add_skipped_error_document_state.check.sql
-- Every statement returns zero violating rows; negative probes raise on a
-- broken constraint. No assertion requires a fixture row to exist.
DO $$ BEGIN
  -- SKIPPED_ERROR is a valid document state only with zero retained windows.
  BEGIN
    INSERT INTO generation_document ("generationId",path,"blobSha","contentHash","originalWindowCount","retainedWindowCount",state)
      VALUES (repeat('b',24),'bad-skipped-error.md',repeat('d',40),'sha256:'||repeat('d',64),1,1,'SKIPPED_ERROR');
    RAISE EXCEPTION 'missing SKIPPED_ERROR zero-retained-window bound';
  EXCEPTION WHEN check_violation THEN NULL; END;
  -- And it is still bounded by the shared document constraints.
  BEGIN
    INSERT INTO generation_document ("generationId",path,"blobSha","contentHash","originalWindowCount","retainedWindowCount",state)
      VALUES (repeat('b',24),'bad-skipped-error-hash.md','not-a-sha','sha256:'||repeat('d',64),0,0,'SKIPPED_ERROR');
    RAISE EXCEPTION 'missing SKIPPED_ERROR blob hash bound';
  EXCEPTION WHEN check_violation THEN NULL; END;
  -- The existing states keep their old invariants.
  BEGIN
    INSERT INTO generation_document ("generationId",path,"blobSha","contentHash","originalWindowCount","retainedWindowCount",state)
      VALUES (repeat('b',24),'bad-indexed.md',repeat('d',40),'sha256:'||repeat('d',64),1,0,'INDEXED');
    RAISE EXCEPTION 'missing INDEXED nonzero retained bound';
  EXCEPTION WHEN check_violation THEN NULL; END;
  RAISE EXCEPTION USING ERRCODE='P9999';
EXCEPTION WHEN SQLSTATE 'P9999' THEN NULL;
END $$;
-- The enum offers the additive state alongside the existing labels.
SELECT 'SKIPPED_ERROR enum label missing' WHERE NOT EXISTS
 (SELECT FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
  WHERE t.typname = 'GenerationDocumentState' AND e.enumlabel = 'SKIPPED_ERROR');

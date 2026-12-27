-- from 20261222000000_index_build_progress.check.sql
-- Every statement returns zero violating rows; negative probes raise on a
-- broken guard. No assertion requires a fixture row to exist: the probes build
-- their own rows and roll them back at the end of the block.
DO $$ BEGIN
  INSERT INTO "user" (id,name,email,"emailVerified",role,"twoFactorEnabled") VALUES
   ('fx_progress_owner','Progress Owner','progress@example.test',true,'admin',true);
  INSERT INTO knowledge_base (id,"ownerId",name,slug,description,state,"headSha") VALUES
   ('fx_progress_kb','fx_progress_owner','Progress KB','progress-fixture','','ACTIVE',repeat('e',40));
  INSERT INTO durable_job (id,"dedupKey",kind,desired,state,"leaseUntil") VALUES
   ('fx_progress_job','fx-progress-job','INDEX_KB','{}','RUNNING',now()+interval '1 day');
  INSERT INTO index_generation (id,"kbId","jobId",epoch,"commitSha","documentCount","chunkCount") VALUES
   (repeat('e',24),'fx_progress_kb','fx_progress_job',0,repeat('e',40),0,0);
  -- Progress only on the live BUILDING attempt: a PENDING row refuses it.
  BEGIN
    UPDATE index_generation SET "progressPhase"='converting',"progressDone"=0 WHERE id=repeat('e',24);
    RAISE EXCEPTION 'missing progress-outside-BUILDING guard';
  EXCEPTION WHEN check_violation THEN NULL; END;
  UPDATE index_generation SET state='BUILDING' WHERE id=repeat('e',24);
  -- The live attempt writes progress (total still unknown in Pass 1).
  BEGIN
    UPDATE index_generation SET "progressPhase"='converting',"progressDone"=2,"progressTotal"=NULL
    WHERE id=repeat('e',24);
  EXCEPTION WHEN check_violation THEN RAISE EXCEPTION 'progress write refused on the live attempt'; END;
  -- Phase without a count, and a total below done, are refused.
  BEGIN
    UPDATE index_generation SET "progressPhase"='embedding',"progressDone"=NULL,"progressTotal"=NULL
    WHERE id=repeat('e',24);
    RAISE EXCEPTION 'missing phase-without-done guard';
  EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN
    UPDATE index_generation SET "progressPhase"='embedding',"progressDone"=5,"progressTotal"=3
    WHERE id=repeat('e',24);
    RAISE EXCEPTION 'missing progress-bounds guard';
  EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN
    UPDATE index_generation SET "progressPhase"='embedding',"progressDone"=1,"progressTotal"=4
    WHERE id=repeat('e',24);
  EXCEPTION WHEN check_violation THEN RAISE EXCEPTION 'progress write refused for embedding phase'; END;
  -- Settling must clear progress in the same statement.
  BEGIN
    UPDATE index_generation SET state='FAILED' WHERE id=repeat('e',24);
    RAISE EXCEPTION 'missing progress-cleared-on-settle guard';
  EXCEPTION WHEN check_violation THEN NULL; END;
  -- Without a live job attempt no progress write is accepted either.
  UPDATE durable_job SET "leaseUntil"=now()-interval '1 minute' WHERE id='fx_progress_job';
  BEGIN
    UPDATE index_generation SET "progressPhase"='embedding',"progressDone"=2,"progressTotal"=4
    WHERE id=repeat('e',24);
    RAISE EXCEPTION 'missing live-attempt progress guard';
  EXCEPTION WHEN check_violation THEN NULL; END;
  -- Settling clears the columns and is accepted.
  BEGIN
    UPDATE index_generation SET state='FAILED',"progressPhase"=NULL,"progressDone"=NULL,"progressTotal"=NULL
    WHERE id=repeat('e',24);
  EXCEPTION WHEN check_violation THEN RAISE EXCEPTION 'clearing progress on settle refused'; END;
  -- Roll back the probe rows; this is an assertion, not a data fixture.
  RAISE EXCEPTION USING ERRCODE='P9999';
EXCEPTION WHEN SQLSTATE 'P9999' THEN NULL;
END $$;
-- The progress columns are additive and nullable with no default; the phase enum is closed.
SELECT 'index_generation progress columns changed' WHERE NOT EXISTS
 (SELECT FROM information_schema.columns WHERE table_schema='public' AND table_name='index_generation'
   AND column_name='progressPhase' AND udt_name='BuildProgressPhase' AND is_nullable='YES' AND column_default IS NULL);
SELECT 'index_generation progressDone changed' WHERE NOT EXISTS
 (SELECT FROM information_schema.columns WHERE table_schema='public' AND table_name='index_generation'
   AND column_name='progressDone' AND data_type='integer' AND is_nullable='YES' AND column_default IS NULL);
SELECT 'index_generation progressTotal changed' WHERE NOT EXISTS
 (SELECT FROM information_schema.columns WHERE table_schema='public' AND table_name='index_generation'
   AND column_name='progressTotal' AND data_type='integer' AND is_nullable='YES' AND column_default IS NULL);
SELECT 'BuildProgressPhase labels changed' WHERE
 (SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid
   WHERE t.typname='BuildProgressPhase') IS DISTINCT FROM ARRAY['converting','embedding'];
-- Progress never survives a non-BUILDING row, whatever the fixture data was.
SELECT 'progress outside BUILDING' FROM index_generation
 WHERE state <> 'BUILDING' AND ("progressPhase" IS NOT NULL OR "progressDone" IS NOT NULL OR "progressTotal" IS NOT NULL);

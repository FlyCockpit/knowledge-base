-- knowledge-base:transactional
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
-- knowledge-base:history-capture (records the history table for the commit marker; keep it here)
DO $knowledge_base$ BEGIN PERFORM set_config('knowledge_base.history', coalesce(to_regclass('_prisma_migrations')::oid::text, ''), true); END $knowledge_base$;

-- Release migration: 2 migration(s) added since v1.1.4, concatenated in order by `pnpm db:release-squash` Never edit; replaces.json lists what it replaces (docs/schema-migrations.md § Releases).

-- knowledge-base:from 20261222000000_index_build_progress
-- CreateEnum
CREATE TYPE "BuildProgressPhase" AS ENUM ('converting', 'embedding');

-- AlterTable
ALTER TABLE "index_generation" ADD COLUMN "progressDone" INTEGER,
ADD COLUMN "progressPhase" "BuildProgressPhase",
ADD COLUMN "progressTotal" INTEGER;

-- knowledge-base:reviewed bounded build progress on the live BUILDING attempt
CREATE OR REPLACE FUNCTION public.kb_guard_generation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM public.kb_lock_generation(NEW.id);
  IF TG_OP = 'UPDATE' AND
    (OLD.id, OLD."kbId", OLD.epoch, OLD."commitSha", OLD."providerId", OLD."providerVersion", OLD.fingerprint, OLD.dimensions, OLD."jobId")
    IS DISTINCT FROM
    (NEW.id, NEW."kbId", NEW.epoch, NEW."commitSha", NEW."providerId", NEW."providerVersion", NEW.fingerprint, NEW.dimensions, NEW."jobId") THEN
    RAISE EXCEPTION 'Immutable generation snapshot' USING ERRCODE = '23514';
  END IF;
  -- Disk reservations belong only to the live BUILDING attempt; publish and failure release
  -- them and clear the ids in the same statement as the state change.
  IF cardinality(NEW."quotaReservationIds") > 0 AND NEW.state <> 'BUILDING' THEN
    RAISE EXCEPTION 'Reservations outside BUILDING' USING ERRCODE = '23514';
  END IF;
  -- Build progress is bounded (phase and count agreed; total not below done) and belongs
  -- only to the live BUILDING attempt. Publish, failure and the next attempt's reset clear
  -- all three columns in the same statement as the state change.
  IF (NEW."progressPhase" IS NULL AND (NEW."progressDone" IS NOT NULL OR NEW."progressTotal" IS NOT NULL))
    OR (NEW."progressPhase" IS NOT NULL AND NEW."progressDone" IS NULL)
    OR NEW."progressDone" < 0
    OR NEW."progressTotal" < NEW."progressDone" THEN
    RAISE EXCEPTION 'Invalid generation progress' USING ERRCODE = '23514';
  END IF;
  IF (NEW."progressPhase" IS NOT NULL OR NEW."progressDone" IS NOT NULL OR NEW."progressTotal" IS NOT NULL)
    AND NEW.state <> 'BUILDING' THEN
    RAISE EXCEPTION 'Progress outside BUILDING' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND
    (OLD."progressPhase", OLD."progressDone", OLD."progressTotal")
    IS DISTINCT FROM
    (NEW."progressPhase", NEW."progressDone", NEW."progressTotal") THEN
    IF NOT (
      -- Cleared to NULL when the attempt settles or the next one resets it.
      (NEW."progressPhase" IS NULL AND NEW."progressDone" IS NULL AND NEW."progressTotal" IS NULL)
      OR (
        NEW.state = 'BUILDING'
        AND EXISTS (SELECT FROM public.durable_job j WHERE j.id = NEW."jobId"
          AND j."attemptEpoch" = NEW.attempt AND j.state = 'RUNNING'
          AND j."cancelledAt" IS NULL AND j."leaseUntil" > clock_timestamp())
      )
    ) THEN
      RAISE EXCEPTION 'Invalid generation progress attempt' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND (
    OLD.attempt IS DISTINCT FROM NEW.attempt OR
    (OLD."documentCount", OLD."chunkCount") IS DISTINCT FROM (NEW."documentCount", NEW."chunkCount") OR
    (NEW.state = 'BUILDING' AND OLD.state IN ('FAILED', 'INDEXING'))
  ) AND NOT (
    NEW.state = 'BUILDING' AND OLD.state IN ('PENDING','BUILDING','INDEXING','FAILED')
    AND NEW.attempt >= OLD.attempt
    AND (OLD.state IN ('PENDING','BUILDING') OR NEW.attempt > OLD.attempt)
    AND EXISTS (SELECT FROM public.durable_job j WHERE j.id = NEW."jobId"
      AND j."attemptEpoch" = NEW.attempt AND j.state = 'RUNNING'
      AND j."cancelledAt" IS NULL AND j."leaseUntil" > clock_timestamp())
  ) THEN
    RAISE EXCEPTION 'Invalid generation attempt or accounting' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- A lexical-only (FTS5) generation pins no embedding profile: all four columns are null.
    IF NEW.state <> 'PENDING' OR NOT (
      (NEW."providerId" IS NULL AND NEW."providerVersion" IS NULL
        AND NEW.fingerprint IS NULL AND NEW.dimensions IS NULL)
      OR EXISTS (SELECT FROM public.provider_revision
        WHERE "providerId" = NEW."providerId" AND version = NEW."providerVersion"
          AND dimensions = NEW.dimensions AND fingerprint = NEW.fingerprint)) THEN
      RAISE EXCEPTION 'Invalid generation snapshot' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.state IS DISTINCT FROM OLD.state AND NOT (
    (OLD.state = 'PENDING' AND NEW.state IN ('BUILDING', 'FAILED', 'SUPERSEDED')) OR
    (OLD.state = 'BUILDING' AND NEW.state IN ('INDEXING', 'FAILED', 'SUPERSEDED')) OR
    (OLD.state = 'INDEXING' AND NEW.state IN ('COMPLETE', 'FAILED', 'SUPERSEDED')) OR
    (OLD.state = 'COMPLETE' AND NEW.state = 'SUPERSEDED') OR
    (OLD.state IN ('FAILED','INDEXING') AND NEW.state = 'BUILDING' AND NEW.attempt > OLD.attempt) OR
    (OLD.state IN ('SUPERSEDED','FAILED') AND NEW.state = 'PURGED')) THEN
    RAISE EXCEPTION 'Invalid generation transition' USING ERRCODE = '23514';
  END IF;
  -- Retention tombstone: only a retired, unleased generation without build accounting rows.
  -- Its index file is unlinked after this transaction commits.
  IF TG_OP = 'UPDATE' AND NEW.state = 'PURGED' AND OLD.state <> 'PURGED' AND (
    EXISTS (SELECT FROM public.knowledge_base WHERE "activeGenerationId" = OLD.id)
    OR EXISTS (SELECT FROM public.generation_lease WHERE "generationId" = OLD.id AND "expiresAt" > clock_timestamp())
    OR EXISTS (SELECT FROM public.generation_document WHERE "generationId" = OLD.id)) THEN
    RAISE EXCEPTION 'Generation still referenced' USING ERRCODE = '23514';
  END IF;
  -- Retention clock: owned by this trigger, never by callers.
  IF TG_OP = 'INSERT' THEN
    NEW."retiredAt" := NULL;
  ELSIF NEW.state IS DISTINCT FROM OLD.state THEN
    NEW."retiredAt" := CASE WHEN NEW.state IN ('SUPERSEDED', 'FAILED') THEN clock_timestamp()
      WHEN NEW.state = 'PURGED' THEN OLD."retiredAt" ELSE NULL END;
  ELSE
    NEW."retiredAt" := OLD."retiredAt";
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state = 'COMPLETE' AND NEW.state = 'SUPERSEDED' AND
    EXISTS (SELECT FROM public.knowledge_base WHERE "activeGenerationId" = OLD.id) THEN
    RAISE EXCEPTION 'Invalid generation transition' USING ERRCODE = '23514';
  END IF;
  -- COMPLETE only with exact accounting; the worker verified the published file's counts
  -- against these before INDEXING.
  IF NEW.state = 'COMPLETE' AND (
    NEW."documentCount" <> (SELECT count(*) FROM public.generation_document WHERE "generationId" = NEW.id)
    OR NEW."chunkCount" <> (SELECT COALESCE(sum("retainedWindowCount"), 0) FROM public.generation_document
      WHERE "generationId" = NEW.id)) THEN
    RAISE EXCEPTION 'Incomplete generation accounting' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

-- knowledge-base:from 20261225092432_add_auth_sweep_indexes
-- CreateIndex
CREATE INDEX "session_impersonatedBy_idx" ON "session"("impersonatedBy");

-- CreateIndex
CREATE INDEX "verification_value_idx" ON "verification" USING HASH ("value");

-- knowledge-base:commit-marker (lets the runner prove this transaction committed; keep it last)
DO $knowledge_base$ DECLARE history text := current_setting('knowledge_base.history', true); BEGIN IF history <> '' THEN EXECUTE format('UPDATE %s SET "logs" = %L WHERE "id" = (SELECT "id" FROM %s WHERE "finished_at" IS NULL AND "rolled_back_at" IS NULL ORDER BY "started_at" DESC LIMIT 1)', history::oid::regclass, 'knowledge-base:committed', history::oid::regclass); END IF; END $knowledge_base$;
COMMIT;

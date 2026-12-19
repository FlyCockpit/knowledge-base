-- knowledge-base:transactional
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
-- knowledge-base:history-capture (records the history table for the commit marker; keep it here)
DO $knowledge_base$ BEGIN PERFORM set_config('knowledge_base.history', coalesce(to_regclass('_prisma_migrations')::oid::text, ''), true); END $knowledge_base$;

-- Release migration: 1 migration(s) added since v1.1.3, concatenated in order by `pnpm db:release-squash` Never edit; replaces.json lists what it replaces (docs/schema-migrations.md § Releases).

-- knowledge-base:from 20261218222950_add_skipped_error_document_state
-- AlterEnum
ALTER TYPE "GenerationDocumentState" ADD VALUE 'SKIPPED_ERROR';

-- A document that could not be converted for its generation keeps zero retained
-- windows. Bounds compare `state` as text so this statement does not use the new
-- enum label in the transaction that adds it.
ALTER TABLE public.generation_document DROP CONSTRAINT generation_document_bounds;
ALTER TABLE public.generation_document ADD CONSTRAINT generation_document_bounds CHECK (
  "blobSha" ~ '^[a-f0-9]{40}$' AND "contentHash" ~ '^sha256:[a-f0-9]{64}$'
  AND "originalWindowCount" >= 0 AND "retainedWindowCount" BETWEEN 0 AND "originalWindowCount"
  AND ((state::text = 'EMPTY' AND "originalWindowCount" = 0)
    OR (state::text = 'SKIPPED_REDACTED' AND "originalWindowCount" > 0 AND "retainedWindowCount" = 0)
    OR (state::text = 'SKIPPED_ERROR' AND "retainedWindowCount" = 0)
    OR (state::text = 'INDEXED' AND "retainedWindowCount" > 0)));

-- knowledge-base:commit-marker (lets the runner prove this transaction committed; keep it last)
DO $knowledge_base$ DECLARE history text := current_setting('knowledge_base.history', true); BEGIN IF history <> '' THEN EXECUTE format('UPDATE %s SET "logs" = %L WHERE "id" = (SELECT "id" FROM %s WHERE "finished_at" IS NULL AND "rolled_back_at" IS NULL ORDER BY "started_at" DESC LIMIT 1)', history::oid::regclass, 'knowledge-base:committed', history::oid::regclass); END IF; END $knowledge_base$;
COMMIT;

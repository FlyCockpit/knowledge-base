-- Forward migration 0002: track per-reader download keys and acknowledgements
-- on shared export artifacts so parallel downloaders of the same export keep
-- the artifact alive until every downloader acknowledges (or expiry passes).

ALTER TABLE export_artifacts ADD COLUMN creator_download_key TEXT;
ALTER TABLE export_artifacts ADD COLUMN creator_acknowledged_ms INTEGER;
ALTER TABLE export_aliases ADD COLUMN acknowledged_ms INTEGER;

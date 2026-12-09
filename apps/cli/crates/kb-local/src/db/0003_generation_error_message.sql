-- Forward migration 0003: retain a safe explanation when an index build fails.

ALTER TABLE index_generations ADD COLUMN error_message TEXT;

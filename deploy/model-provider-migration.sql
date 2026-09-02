-- BeeCodeAI Model Provider migration bundle.
-- Execute once during the maintenance window with psql -f.
-- The included canonical migration is the only source of schema/data logic.
BEGIN;

\ir ../server/drizzle/0014_model-provider-config.sql

-- Drizzle normally writes this row after executing the migration.  The manual
-- bundle records the same fact so the next Server start does not re-run 0014.
INSERT INTO "__drizzle_migrations" ("hash", "created_at")
SELECT '68cfb4966a988c7cabe572f47e24f73741d9799f49b6ed018d66d147df990d43', 1788279411226
WHERE NOT EXISTS (
  SELECT 1
  FROM "__drizzle_migrations"
  WHERE "hash" = '68cfb4966a988c7cabe572f47e24f73741d9799f49b6ed018d66d147df990d43'
);

COMMIT;

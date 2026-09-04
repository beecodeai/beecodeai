DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'repos'
      AND column_name = 'workdirCacheJson'
  ) THEN
    UPDATE "repos"
    SET "repoType" = 'empty',
        "gitUrl" = NULL,
        "localPath" = NULL,
        "subdirectory" = NULL,
        "allowInitScript" = false,
        "initSh" = NULL,
        "workdirCacheJson" = NULL,
        "updatedAt" = GREATEST("updatedAt", (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint)
    WHERE "repoType" = 'git'
      AND ("gitUrl" IS NULL OR btrim("gitUrl") = '');

    UPDATE "repos"
    SET "subdirectory" = NULL,
        "allowInitScript" = false,
        "initSh" = NULL,
        "workdirCacheJson" = NULL,
        "updatedAt" = GREATEST("updatedAt", (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint)
    WHERE "repoType" = 'local_path'
      AND (
        "subdirectory" IS NOT NULL OR
        "allowInitScript" OR
        "initSh" IS NOT NULL OR
        "workdirCacheJson" IS NOT NULL
      );
  END IF;
END $$;

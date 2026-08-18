ALTER TABLE "repos" ALTER COLUMN "workdirCacheJson" SET DATA TYPE text USING (
	CASE
		WHEN "workdirCacheJson" IS NULL THEN NULL
		WHEN jsonb_typeof("workdirCacheJson") = 'string' THEN "workdirCacheJson" #>> '{}'
		ELSE "workdirCacheJson"::text
	END
);

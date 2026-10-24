ALTER TABLE "memoryEntries" ADD COLUMN "teamId" integer;
--> statement-breakpoint
UPDATE "memoryEntries" m
SET "teamId" = r."teamId"
FROM "repos" r
WHERE m."repoId" = r."id";
--> statement-breakpoint
DO $$ DECLARE n bigint; BEGIN
  SELECT count(*) INTO n FROM "memoryEntries" WHERE "scope" = 'repo' AND "teamId" IS NULL;
  IF n > 0 THEN RAISE EXCEPTION '0005: % repo memories have no team (dangling repoId?)', n; END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "memoryEntries" DROP CONSTRAINT "memoryEntries_scope";
--> statement-breakpoint
ALTER TABLE "memoryEntries" DROP CONSTRAINT "memoryEntries_shape";
--> statement-breakpoint
DROP INDEX "idx_memoryEntries_repo";
--> statement-breakpoint
UPDATE "memoryEntries" SET "scope" = 'team' WHERE "scope" = 'repo';
--> statement-breakpoint
ALTER TABLE "memoryEntries" DROP COLUMN "repoId";
--> statement-breakpoint
ALTER TABLE "memoryEntries" ADD CONSTRAINT "memoryEntries_scope" CHECK ("scope" IS NULL OR "scope" IN ('team','user'));
--> statement-breakpoint
ALTER TABLE "memoryEntries" ADD CONSTRAINT "memoryEntries_shape" CHECK (
  ("kind" = 'quote' AND "parentId" IS NULL AND "status" IS NOT NULL AND "scope" IS NOT NULL
    AND (("scope" = 'team' AND "teamId" IS NOT NULL AND "userId" IS NULL)
      OR ("scope" = 'user' AND "userId" IS NOT NULL AND "teamId" IS NULL)))
  OR ("kind" = 'reinforce' AND "parentId" IS NOT NULL AND "status" IN ('draft','active','forgotten')
    AND "scope" IS NOT NULL
    AND (("scope" = 'team' AND "teamId" IS NOT NULL AND "userId" IS NULL)
      OR ("scope" = 'user' AND "userId" IS NOT NULL AND "teamId" IS NULL)))
  OR ("kind" = 'forgot' AND "parentId" IS NOT NULL AND "status" IN ('draft','active')
    AND "scope" IS NOT NULL
    AND (("scope" = 'team' AND "teamId" IS NOT NULL AND "userId" IS NULL)
      OR ("scope" = 'user' AND "userId" IS NOT NULL AND "teamId" IS NULL)))
);
--> statement-breakpoint
CREATE INDEX "idx_memoryEntries_team" ON "memoryEntries" USING btree ("scope","teamId","status") WHERE "deletedAt" IS NULL;
--> statement-breakpoint
DO $$ DECLARE n bigint; BEGIN
  SELECT count(*) INTO n FROM "memoryEntries" WHERE "scope" = 'team' AND ("teamId" IS NULL OR "userId" IS NOT NULL);
  IF n > 0 THEN RAISE EXCEPTION '0005: % team memories have invalid owner columns', n; END IF;
  SELECT count(*) INTO n FROM "memoryEntries" WHERE "scope" = 'user' AND ("userId" IS NULL OR "teamId" IS NOT NULL);
  IF n > 0 THEN RAISE EXCEPTION '0005: % user memories have invalid owner columns', n; END IF;
  SELECT count(*) INTO n FROM "memoryEntries" m WHERE m."scope" = 'team' AND NOT EXISTS (SELECT 1 FROM "teams" t WHERE t."id" = m."teamId");
  IF n > 0 THEN RAISE EXCEPTION '0005: % memories reference a missing team', n; END IF;
END $$;
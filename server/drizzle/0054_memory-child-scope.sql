ALTER TABLE "memoryEntries" DROP CONSTRAINT "memoryEntries_shape";--> statement-breakpoint
UPDATE "memoryEntries" c
SET "scope" = q."scope", "repoId" = q."repoId", "userId" = q."userId"
FROM "memoryEntries" q
WHERE c."parentId" = q."id" AND q."kind" = 'quote'
  AND c."kind" IN ('reinforce','forgot') AND c."scope" IS NULL;--> statement-breakpoint
UPDATE "memoryEntries" c
SET "scope" = q."scope", "repoId" = q."repoId", "userId" = q."userId"
FROM "memoryEntries" r
JOIN "memoryEntries" q ON r."parentId" = q."id"
WHERE c."parentId" = r."id" AND r."kind" = 'reinforce'
  AND c."kind" = 'forgot' AND c."scope" IS NULL;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "memoryEntries"
    WHERE "kind" IN ('reinforce','forgot') AND "scope" IS NULL
  ) THEN
    RAISE EXCEPTION 'memoryEntries child rows still lack owner scope (orphan parentId); resolve before applying memoryEntries_shape';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "memoryEntries" ADD CONSTRAINT "memoryEntries_shape" CHECK (
        ("memoryEntries"."kind" = 'quote' AND "memoryEntries"."parentId" IS NULL AND "memoryEntries"."status" IS NOT NULL AND "memoryEntries"."scope" IS NOT NULL
          AND (("memoryEntries"."scope" = 'repo' AND "memoryEntries"."repoId" IS NOT NULL AND "memoryEntries"."userId" IS NULL)
            OR ("memoryEntries"."scope" = 'user' AND "memoryEntries"."userId" IS NOT NULL AND "memoryEntries"."repoId" IS NULL)))
        OR ("memoryEntries"."kind" = 'reinforce' AND "memoryEntries"."parentId" IS NOT NULL AND "memoryEntries"."status" IN ('draft','active','forgotten')
          AND "memoryEntries"."scope" IS NOT NULL
          AND (("memoryEntries"."scope" = 'repo' AND "memoryEntries"."repoId" IS NOT NULL AND "memoryEntries"."userId" IS NULL)
            OR ("memoryEntries"."scope" = 'user' AND "memoryEntries"."userId" IS NOT NULL AND "memoryEntries"."repoId" IS NULL)))
        OR ("memoryEntries"."kind" = 'forgot' AND "memoryEntries"."parentId" IS NOT NULL AND "memoryEntries"."status" IN ('draft','active')
          AND "memoryEntries"."scope" IS NOT NULL
          AND (("memoryEntries"."scope" = 'repo' AND "memoryEntries"."repoId" IS NOT NULL AND "memoryEntries"."userId" IS NULL)
            OR ("memoryEntries"."scope" = 'user' AND "memoryEntries"."userId" IS NOT NULL AND "memoryEntries"."repoId" IS NULL)))
      );

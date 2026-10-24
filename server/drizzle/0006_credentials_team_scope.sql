ALTER TABLE "credentials" ADD COLUMN "teamId" integer;
ALTER TABLE "credentials" ADD COLUMN "autoMaterialize" boolean DEFAULT false NOT NULL;
ALTER TABLE "credentials" DROP CONSTRAINT "credentials_owner_exactly_one";

UPDATE "credentials" c SET "teamId" = r."teamId"
FROM "repos" r WHERE c."repoId" = r."id";

DO $$ DECLARE n bigint; BEGIN
  SELECT count(*) INTO n FROM "credentials" WHERE "repoId" IS NOT NULL AND "teamId" IS NULL;
  IF n > 0 THEN RAISE EXCEPTION '0006: % repo credentials have no team', n; END IF;
END $$;

-- 旧 repo 凭证全部迁团队；库软删的凭证置 deletedAt（已软删保留原值），正文不碰
DO $$ DECLARE active bigint; deleted bigint; BEGIN
  SELECT count(*) FILTER (WHERE r."deletedAt" IS NULL), count(*) FILTER (WHERE r."deletedAt" IS NOT NULL)
  INTO active, deleted FROM "credentials" c JOIN "repos" r ON r.id = c."repoId"
  WHERE c."repoId" IS NOT NULL;
  RAISE NOTICE '0006 repo credentials by repo: active=%, soft-deleted-repo=%', active, deleted;
END $$;

UPDATE "credentials" c SET "deletedAt" = COALESCE(c."deletedAt", r."deletedAt"),
  "updatedAt" = (extract(epoch from now())*1000)::bigint
FROM "repos" r WHERE c."repoId" = r."id" AND r."deletedAt" IS NOT NULL;

UPDATE "credentials" c SET "autoMaterialize" = EXISTS (
  SELECT 1 FROM "credentialRepos" cr
  WHERE cr."credentialId" = c."id" AND cr."autoMaterialize"
) WHERE c."repoId" IS NOT NULL;

WITH ranked AS (
  SELECT c.id, c."teamId", c.name, r.name AS repo_name,
         row_number() OVER (PARTITION BY c."teamId", lower(c.name) ORDER BY c.id) AS rn
  FROM "credentials" c JOIN "repos" r ON r.id = c."repoId"
  WHERE c."repoId" IS NOT NULL AND c."deletedAt" IS NULL
)
UPDATE "credentials" c
SET name = ranked.name || ' · ' || ranked.repo_name,
    "updatedAt" = (extract(epoch from now())*1000)::bigint
FROM ranked WHERE c.id = ranked.id AND ranked.rn > 1;

DO $$ DECLARE n bigint; BEGIN
  SELECT count(*) INTO n FROM (
    SELECT "teamId", lower(name) FROM "credentials"
    WHERE "teamId" IS NOT NULL AND "deletedAt" IS NULL
    GROUP BY 1, 2 HAVING count(*) > 1
  ) d;
  IF n > 0 THEN RAISE EXCEPTION '0006: % team credential name conflicts remain after rename', n; END IF;
END $$;

UPDATE "credentials" SET "repoId" = NULL WHERE "repoId" IS NOT NULL;
DROP INDEX "idx_credentials_repo_name";
DROP INDEX "idx_credentials_repoId";
ALTER TABLE "credentials" DROP COLUMN "repoId";

ALTER TABLE "credentials" ADD CONSTRAINT "credentials_owner_exactly_one"
  CHECK (("ownerUserId" IS NOT NULL)::int + ("teamId" IS NOT NULL)::int + ("taskId" IS NOT NULL)::int = 1);
ALTER TABLE "credentials" ADD CONSTRAINT "credentials_auto_team"
  CHECK ("autoMaterialize" = false OR "teamId" IS NOT NULL);

CREATE UNIQUE INDEX "idx_credentials_team_name"
  ON "credentials" USING btree ("teamId", lower("name"))
  WHERE "teamId" IS NOT NULL AND "deletedAt" IS NULL;
CREATE INDEX "idx_credentials_teamId" ON "credentials" USING btree ("teamId");

DROP TABLE "credentialRepos";

CREATE INDEX IF NOT EXISTS "idx_auditEvents_credentialTask_createdAt_id"
  ON "auditEvents" USING btree ("actorTaskId", "createdAt", id)
  WHERE action = 'daemon/credential/materialize';

DO $$ DECLARE total bigint; team bigint; personal bigint; task bigint; auto bigint; deleted bigint; BEGIN
  SELECT count(*), count(*) FILTER (WHERE "teamId" IS NOT NULL),
         count(*) FILTER (WHERE "ownerUserId" IS NOT NULL),
         count(*) FILTER (WHERE "taskId" IS NOT NULL),
         count(*) FILTER (WHERE "autoMaterialize"),
         count(*) FILTER (WHERE "deletedAt" IS NOT NULL)
  INTO total, team, personal, task, auto, deleted FROM "credentials";
  RAISE NOTICE '0006 credentials: total=%, team=%, personal=%, task=%, auto=%, deleted=%',
    total, team, personal, task, auto, deleted;
END $$;

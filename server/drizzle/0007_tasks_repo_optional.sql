-- 0007：任务可以没有代码库；删除 empty / systemTest 两类假库。
-- 顺序关键：先放开 tasks.repoId NOT NULL，才能把任务置空。
DO $$
DECLARE empty_repos bigint; system_repos bigint; empty_tasks bigint; system_tasks bigint;
BEGIN
  SELECT count(*) FILTER (WHERE "repoType"='empty'), count(*) FILTER (WHERE "repoType"='systemTest')
    INTO empty_repos, system_repos FROM "repos";
  SELECT count(*) INTO empty_tasks FROM "tasks" t JOIN "repos" r ON r.id=t."repoId" WHERE r."repoType"='empty';
  SELECT count(*) INTO system_tasks FROM "tasks" t JOIN "repos" r ON r.id=t."repoId" WHERE r."repoType"='systemTest';
  RAISE NOTICE '0007 before: emptyRepos=%, systemTestRepos=%, emptyTasks=%, systemTestTasks=%',
    empty_repos, system_repos, empty_tasks, system_tasks;
END $$;
--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "repoId" DROP NOT NULL;
--> statement-breakpoint
-- 不更新 updatedAt：历史任务不应因迁移被顶到列表前面。
UPDATE "tasks" t SET "repoId" = NULL
FROM "repos" r
WHERE t."repoId" = r.id AND r."repoType" IN ('empty','systemTest');
--> statement-breakpoint
DELETE FROM "repos" WHERE "repoType" IN ('empty','systemTest');
--> statement-breakpoint
DROP INDEX IF EXISTS "idx_repos_systemTest";
--> statement-breakpoint
DO $$
DECLARE bad text;
BEGIN
  SELECT string_agg(DISTINCT "repoType", ',') INTO bad
  FROM "repos" WHERE "repoType" NOT IN ('git','local_path');
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '0007: unexpected repoType: %', bad;
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "repos" ADD CONSTRAINT "repos_repoType" CHECK ("repos"."repoType" IN ('git','local_path'));
--> statement-breakpoint
DO $$
DECLARE empty_tasks bigint; system_tasks bigint; null_tasks bigint;
BEGIN
  SELECT count(*) INTO null_tasks FROM "tasks" WHERE "repoId" IS NULL;
  SELECT count(*) INTO empty_tasks FROM "tasks" t JOIN "repos" r ON r.id=t."repoId" WHERE r."repoType"='empty';
  SELECT count(*) INTO system_tasks FROM "tasks" t JOIN "repos" r ON r.id=t."repoId" WHERE r."repoType"='systemTest';
  RAISE NOTICE '0007 after: nullRepoTasks=%, emptyTasks=%, systemTestTasks=%', null_tasks, empty_tasks, system_tasks;
END $$;

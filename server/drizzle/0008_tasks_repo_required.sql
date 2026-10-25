ALTER TABLE "repos" DROP CONSTRAINT "repos_repoType";--> statement-breakpoint
DROP INDEX "idx_repos_active_name";--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "repoId" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_repos_active_name" ON "repos" USING btree ("teamId",lower("name")) WHERE "repos"."deletedAt" IS NULL;--> statement-breakpoint
ALTER TABLE "repos" ADD CONSTRAINT "repos_repoType" CHECK ("repos"."repoType" IN ('git','local_path','empty'));
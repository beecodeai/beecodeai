DROP INDEX "idx_repos_name";--> statement-breakpoint
ALTER TABLE "repos" ADD COLUMN "deletedAt" bigint;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_repos_active_name" ON "repos" USING btree (lower("name")) WHERE "repos"."deletedAt" IS NULL;
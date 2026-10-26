ALTER TABLE "repos" DROP CONSTRAINT "repos_git_no_computer";--> statement-breakpoint
ALTER TABLE "repos" DROP CONSTRAINT "repos_repoType";--> statement-breakpoint
ALTER TABLE "repos" ADD COLUMN "giteaRepoId" integer;--> statement-breakpoint
ALTER TABLE "repos" ADD COLUMN "giteaRepoName" text;--> statement-breakpoint
ALTER TABLE "repos" ADD COLUMN "giteaSyncError" text;--> statement-breakpoint
ALTER TABLE "teams" ADD COLUMN "giteaTeamId" integer;--> statement-breakpoint
ALTER TABLE "teams" ADD COLUMN "giteaTeamName" text;--> statement-breakpoint
ALTER TABLE "teams" ADD COLUMN "giteaSyncError" text;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_repos_giteaRepoId" ON "repos" USING btree ("giteaRepoId") WHERE "repos"."giteaRepoId" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_teams_giteaTeamId" ON "teams" USING btree ("giteaTeamId") WHERE "teams"."giteaTeamId" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "repos" ADD CONSTRAINT "repos_gitea_pair" CHECK (("repos"."giteaRepoId" IS NULL) = ("repos"."giteaRepoName" IS NULL));--> statement-breakpoint
ALTER TABLE "repos" ADD CONSTRAINT "repos_builtin_giturl_fields" CHECK ("repos"."repoType" <> 'builtin_gitea' OR "repos"."gitUrl" IS NULL OR ("repos"."giteaRepoId" IS NOT NULL AND "repos"."giteaRepoName" IS NOT NULL AND "repos"."branch" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "repos" ADD CONSTRAINT "repos_gitea_sync_error" CHECK ("repos"."repoType" = 'builtin_gitea' OR "repos"."giteaSyncError" IS NULL);--> statement-breakpoint
ALTER TABLE "repos" ADD CONSTRAINT "repos_git_no_computer" CHECK ("repos"."repoType" NOT IN ('git','builtin_gitea') OR "repos"."computerId" IS NULL);--> statement-breakpoint
ALTER TABLE "repos" ADD CONSTRAINT "repos_repoType" CHECK ("repos"."repoType" IN ('git','builtin_gitea','local_path','empty'));--> statement-breakpoint
ALTER TABLE "teams" ADD CONSTRAINT "teams_gitea_pair" CHECK (("teams"."giteaTeamId" IS NULL) = ("teams"."giteaTeamName" IS NULL));
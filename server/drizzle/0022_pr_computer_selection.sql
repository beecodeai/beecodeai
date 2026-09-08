CREATE TABLE "userRepoPullRequestPreferences" (
	"userId" integer NOT NULL,
	"repoId" integer NOT NULL,
	"computerId" integer NOT NULL,
	"updatedAt" bigint NOT NULL,
	CONSTRAINT "userRepoPullRequestPreferences_userId_repoId_pk" PRIMARY KEY("userId","repoId")
);--> statement-breakpoint
CREATE INDEX "idx_userRepoPullRequestPreferences_computerId" ON "userRepoPullRequestPreferences" USING btree ("computerId");--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'repos' AND column_name = 'repoType'
  ) AND EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'repos' AND column_name = 'computerId'
  ) THEN
    UPDATE "repos" SET "computerId" = NULL WHERE "repoType" = 'git' AND "computerId" IS NOT NULL;
    ALTER TABLE "repos" ADD CONSTRAINT "repos_git_no_computer" CHECK ("repoType" <> 'git' OR "computerId" IS NULL);
  END IF;
END $$;

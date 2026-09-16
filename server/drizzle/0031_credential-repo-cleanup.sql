ALTER TABLE "credentials" DROP CONSTRAINT "credentials_autoMaterialize_repo";--> statement-breakpoint
ALTER TABLE "credentials" ALTER COLUMN "repoId" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "repos" DROP COLUMN "credentialIds";
ALTER TABLE "credentials" ADD COLUMN "repoId" integer;--> statement-breakpoint
ALTER TABLE "credentials" ADD COLUMN "autoMaterialize" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_credentials_repoId" ON "credentials" USING btree ("repoId");--> statement-breakpoint
ALTER TABLE "credentials" ADD CONSTRAINT "credentials_autoMaterialize_repo" CHECK ("credentials"."autoMaterialize" = false OR "credentials"."repoId" IS NOT NULL);
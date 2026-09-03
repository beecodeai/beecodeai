DROP INDEX "idx_credentials_name";--> statement-breakpoint
ALTER TABLE "credentials" ADD COLUMN "deletedAt" bigint;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_credentials_active_name" ON "credentials" USING btree (lower("name")) WHERE "credentials"."deletedAt" IS NULL;--> statement-breakpoint
ALTER TABLE "modelProviders" DROP COLUMN "env";

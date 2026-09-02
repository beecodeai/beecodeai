DROP INDEX IF EXISTS "idx_modelProviders_name";--> statement-breakpoint
ALTER TABLE "modelProviders" ADD COLUMN "deletedAt" bigint;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_modelProviders_active_name" ON "modelProviders" USING btree (lower("name")) WHERE "modelProviders"."deletedAt" IS NULL;

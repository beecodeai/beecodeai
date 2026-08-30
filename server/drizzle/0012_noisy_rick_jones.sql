DROP INDEX IF EXISTS "idx_agents_name";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_computers_name";--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "deletedAt" bigint;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_agents_active_name" ON "agents" USING btree (lower("name")) WHERE "agents"."deletedAt" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_computers_active_name" ON "computers" USING btree (lower("name")) WHERE "computers"."deletedAt" IS NULL;

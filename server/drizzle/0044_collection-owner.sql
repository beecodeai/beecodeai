ALTER TABLE "collections" ADD COLUMN "ownerUserId" integer;--> statement-breakpoint
UPDATE "collections" SET "ownerUserId" = (
  SELECT "id" FROM "users" WHERE "isSuperAdmin" = true AND "status" = 'active' ORDER BY "id" LIMIT 1
);--> statement-breakpoint
ALTER TABLE "collections" ALTER COLUMN "ownerUserId" SET NOT NULL;--> statement-breakpoint
DROP INDEX "idx_collections_name";--> statement-breakpoint
CREATE UNIQUE INDEX "idx_collections_owner_name" ON "collections" USING btree ("ownerUserId",lower("name"));

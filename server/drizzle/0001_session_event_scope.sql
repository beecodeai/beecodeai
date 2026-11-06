ALTER TABLE "sessions" ADD COLUMN "teamId" integer;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "ownerUserId" integer;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "repoId" integer;--> statement-breakpoint
UPDATE "sessions" s SET "teamId" = t."teamId", "ownerUserId" = c."ownerUserId", "repoId" = t."repoId" FROM "tasks" t, "computers" c WHERE t."id" = s."taskId" AND c."id" = s."computerId";--> statement-breakpoint
ALTER TABLE "sessions" ALTER COLUMN "teamId" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ALTER COLUMN "ownerUserId" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ALTER COLUMN "repoId" SET NOT NULL;
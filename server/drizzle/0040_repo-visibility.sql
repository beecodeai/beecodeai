ALTER TABLE "attachments" ADD COLUMN "createdByUserId" integer;--> statement-breakpoint
ALTER TABLE "repos" ADD COLUMN "visibility" text DEFAULT 'internal' NOT NULL;--> statement-breakpoint
ALTER TABLE "repos" ADD CONSTRAINT "repos_visibility" CHECK ("repos"."visibility" IN ('internal','private'));
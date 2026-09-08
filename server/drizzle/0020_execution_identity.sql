ALTER TABLE "computers" ADD COLUMN "ownerUserId" integer;--> statement-breakpoint
ALTER TABLE "computers" ADD COLUMN "enrollmentCode" text;--> statement-breakpoint
ALTER TABLE "computers" ADD COLUMN "enrollmentExpiresAt" bigint;--> statement-breakpoint
ALTER TABLE "computers" ADD COLUMN "computerToken" text;--> statement-breakpoint
UPDATE "computers"
SET "ownerUserId" = (
  SELECT "id" FROM "users" ORDER BY "createdAt" ASC, "id" ASC LIMIT 1
)
WHERE "ownerUserId" IS NULL
  AND EXISTS (SELECT 1 FROM "users");--> statement-breakpoint
ALTER TABLE "computers" ADD CONSTRAINT "computers_enrollment_pair" CHECK (("enrollmentCode" IS NULL) = ("enrollmentExpiresAt" IS NULL));--> statement-breakpoint
ALTER TABLE "computers" ADD CONSTRAINT "computers_enrollmentCode" CHECK ("enrollmentCode" IS NULL OR "enrollmentCode" ~ '^[A-Za-z0-9_-]{12}$');--> statement-breakpoint
ALTER TABLE "computers" ADD CONSTRAINT "computers_computerToken" CHECK ("computerToken" IS NULL OR "computerToken" ~ '^[1-9][0-9]*\.[A-Za-z0-9_-]{43}$');--> statement-breakpoint
ALTER TABLE "computers" ADD CONSTRAINT "computers_computerToken_identity" CHECK ("computerToken" IS NULL OR split_part("computerToken", '.', 1)::integer = "id");

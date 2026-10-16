ALTER TABLE "memoryEntries" ADD COLUMN "firstRecalledAt" bigint;--> statement-breakpoint
ALTER TABLE "memoryEntries" ADD COLUMN "firstRecalledTaskId" integer;--> statement-breakpoint
ALTER TABLE "memoryEntries" ADD COLUMN "lastRecalledAt" bigint;--> statement-breakpoint
ALTER TABLE "memoryEntries" ADD COLUMN "lastRecalledTaskId" integer;
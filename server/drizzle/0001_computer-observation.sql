ALTER TABLE "computers" ADD COLUMN "instanceId" text;--> statement-breakpoint
ALTER TABLE "computers" ADD COLUMN "lastReportSeq" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "computers" ADD COLUMN "lastSeenAt" bigint;--> statement-breakpoint
ALTER TABLE "computers" ADD CONSTRAINT "computers_lastReportSeq" CHECK ("computers"."lastReportSeq" >= 0);
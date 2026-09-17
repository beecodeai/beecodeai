ALTER TABLE "computers" ADD COLUMN "daemonTargetBuildId" text;--> statement-breakpoint
ALTER TABLE "computers" ADD COLUMN "daemonInstalledBuildId" text;--> statement-breakpoint
ALTER TABLE "computers" ADD COLUMN "daemonSyncStatus" text;--> statement-breakpoint
ALTER TABLE "computers" ADD COLUMN "daemonLastError" text;--> statement-breakpoint
ALTER TABLE "computers" ADD COLUMN "daemonLastSyncAt" bigint;--> statement-breakpoint
ALTER TABLE "computers" ADD CONSTRAINT "computers_daemonSyncStatus" CHECK ("computers"."daemonSyncStatus" IS NULL OR "computers"."daemonSyncStatus" IN ('ok','installing','failed'));
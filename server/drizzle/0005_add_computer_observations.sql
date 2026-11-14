ALTER TABLE "computers" ADD COLUMN "lastEngineStatesJson" jsonb;--> statement-breakpoint
ALTER TABLE "computers" ADD COLUMN "lastModelTestStatus" text;--> statement-breakpoint
ALTER TABLE "computers" ADD CONSTRAINT "computers_lastModelTestStatus" CHECK ("computers"."lastModelTestStatus" IS NULL OR "computers"."lastModelTestStatus" IN ('success','failed'));
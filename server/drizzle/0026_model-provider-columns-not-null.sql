UPDATE "modelProviders" SET "apiKey" = '' WHERE "apiKey" IS NULL;--> statement-breakpoint
UPDATE "modelProviders" SET "isSupportResponsesApi" = false WHERE "isSupportResponsesApi" IS NULL;--> statement-breakpoint
UPDATE "modelProviders" SET "models" = '[]'::jsonb WHERE "models" IS NULL;--> statement-breakpoint
ALTER TABLE "modelProviders" ALTER COLUMN "apiKey" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "modelProviders" ALTER COLUMN "isSupportResponsesApi" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "modelProviders" ALTER COLUMN "models" SET NOT NULL;

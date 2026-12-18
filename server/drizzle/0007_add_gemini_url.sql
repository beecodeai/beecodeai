ALTER TABLE "agents" DROP CONSTRAINT "agents_modelApi";--> statement-breakpoint
ALTER TABLE "modelProviders" ADD COLUMN "geminiUrl" text;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_modelApi" CHECK ("agents"."modelApi" IS NULL OR "agents"."modelApi" IN ('anthropic.messages', 'openai.chat', 'google.generative-ai', 'openai.responses'));
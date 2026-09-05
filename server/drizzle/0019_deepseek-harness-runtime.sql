ALTER TABLE "agents" DROP CONSTRAINT IF EXISTS "agents_runtimeType";--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_runtimeType" CHECK ("agents"."runtimeType" IN ('claude','codex','opencode','codebuddy','goose','mimocode','qwencode','kimicode','deepseekharness','pi'));

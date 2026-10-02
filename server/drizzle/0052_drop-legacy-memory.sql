ALTER TABLE "memories" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "memoryPools" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "memoryReinforces" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "memories" CASCADE;--> statement-breakpoint
DROP TABLE "memoryPools" CASCADE;--> statement-breakpoint
DROP TABLE "memoryReinforces" CASCADE;--> statement-breakpoint
DROP INDEX "idx_agents_memoryPoolId";--> statement-breakpoint
ALTER TABLE "agents" DROP COLUMN "memoryPoolId";
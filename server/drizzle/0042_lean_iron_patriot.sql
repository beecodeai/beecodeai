CREATE TABLE `agent_memories` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`agent_id` text NOT NULL,
	`content` text NOT NULL,
	`maintained_by` text NOT NULL,
	`created_task_id` text,
	`last_used_task_id` text,
	`last_activated_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	CONSTRAINT "agent_memories_maintained_by_check" CHECK("agent_memories"."maintained_by" IN ('human', 'agent'))
);
--> statement-breakpoint
CREATE INDEX `idx_agent_memories_agent_current_activity` ON `agent_memories` (`agent_id`,`last_activated_at`,`id`) WHERE "agent_memories"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `idx_agent_memories_agent_forgotten` ON `agent_memories` (`agent_id`,`deleted_at`) WHERE "agent_memories"."deleted_at" IS NOT NULL;
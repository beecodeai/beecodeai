DROP TABLE `comments`;--> statement-breakpoint
DROP INDEX `idx_agents_deleted_at`;--> statement-breakpoint
ALTER TABLE `agents` DROP COLUMN `deleted_at`;--> statement-breakpoint
ALTER TABLE `issue_events` DROP COLUMN `label`;--> statement-breakpoint
ALTER TABLE `issue_events` DROP COLUMN `agent_id`;--> statement-breakpoint
ALTER TABLE `issues` DROP COLUMN `last_comment_id`;--> statement-breakpoint
ALTER TABLE `issues` DROP COLUMN `parent_id`;--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `last_read_comment_id`;
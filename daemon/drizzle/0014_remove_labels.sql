ALTER TABLE `tasks` DROP COLUMN `labels`;--> statement-breakpoint
ALTER TABLE `task_events` DROP COLUMN `labels_added`;--> statement-breakpoint
ALTER TABLE `task_events` DROP COLUMN `labels_removed`;

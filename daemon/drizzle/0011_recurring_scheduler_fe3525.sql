ALTER TABLE `tasks` ADD `dtstart` integer;--> statement-breakpoint
ALTER TABLE `tasks` ADD `next_run_at` integer;--> statement-breakpoint
ALTER TABLE `tasks` DROP COLUMN `recurrence_time`;--> statement-breakpoint
CREATE INDEX `idx_tasks_next_run_at` ON `tasks` (`next_run_at`);

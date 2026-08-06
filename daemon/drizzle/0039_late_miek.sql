ALTER TABLE `tasks` ADD `auto_follow_up_enabled` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `tasks` ADD `auto_follow_up_last_activity_at` integer;--> statement-breakpoint
CREATE INDEX `idx_tasks_auto_follow_up_last_activity_at` ON `tasks` (`auto_follow_up_last_activity_at`);
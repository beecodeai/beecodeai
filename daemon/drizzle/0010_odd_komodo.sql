ALTER TABLE `task_events` ADD `old_stage` text;--> statement-breakpoint
ALTER TABLE `task_events` ADD `new_stage` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `stage` text;--> statement-breakpoint
CREATE INDEX `idx_tasks_stage` ON `tasks` (`stage`);
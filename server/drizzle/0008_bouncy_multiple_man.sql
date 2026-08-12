ALTER TABLE `tasks` ADD `is_recurring` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `tasks` ADD `recurrence_rule` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `recurrence_time` text DEFAULT '09:00' NOT NULL;--> statement-breakpoint
ALTER TABLE `tasks` ADD `last_triggered_at` integer;--> statement-breakpoint
ALTER TABLE `tasks` ADD `recurring_agent_ids` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_tasks_is_recurring` ON `tasks` (`is_recurring`);
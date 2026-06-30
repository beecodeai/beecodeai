ALTER TABLE `stages` ADD `boss_only` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `task_events` ADD `author_task_id` text;
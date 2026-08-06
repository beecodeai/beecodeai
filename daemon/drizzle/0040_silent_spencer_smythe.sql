ALTER TABLE `task_events` ADD `workflow_action` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `workflow_stage` text;--> statement-breakpoint
CREATE INDEX `idx_tasks_workflow_stage` ON `tasks` (`workflow_stage`);
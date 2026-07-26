ALTER TABLE `task_events` ADD `changes_json` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `executor_agent_id` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `reviewer_agent_id` text;
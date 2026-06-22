ALTER TABLE `issues` RENAME TO `tasks`;
--> statement-breakpoint
ALTER TABLE `issue_events` RENAME TO `task_events`;
--> statement-breakpoint
ALTER TABLE `task_events` RENAME COLUMN `issue_id` TO `task_id`;
--> statement-breakpoint
ALTER TABLE `task_events` RENAME COLUMN `related_issue_id` TO `related_task_id`;
--> statement-breakpoint
ALTER TABLE `sessions` RENAME COLUMN `issue_id` TO `task_id`;
--> statement-breakpoint
DROP INDEX IF EXISTS `idx_issues_repo_id`;
--> statement-breakpoint
DROP INDEX IF EXISTS `idx_issues_status`;
--> statement-breakpoint
DROP INDEX IF EXISTS `idx_issues_created_at`;
--> statement-breakpoint
DROP INDEX IF EXISTS `idx_issues_updated_at`;
--> statement-breakpoint
DROP INDEX IF EXISTS `idx_issues_last_event_id`;
--> statement-breakpoint
CREATE INDEX `idx_tasks_repo_id` ON `tasks` (`repo_id`);
--> statement-breakpoint
CREATE INDEX `idx_tasks_status` ON `tasks` (`status`);
--> statement-breakpoint
CREATE INDEX `idx_tasks_created_at` ON `tasks` (`created_at`);
--> statement-breakpoint
CREATE INDEX `idx_tasks_updated_at` ON `tasks` (`updated_at`);
--> statement-breakpoint
CREATE INDEX `idx_tasks_last_event_id` ON `tasks` (`last_event_id`);
--> statement-breakpoint
DROP INDEX IF EXISTS `idx_issue_events_issue_id`;
--> statement-breakpoint
DROP INDEX IF EXISTS `idx_issue_events_type`;
--> statement-breakpoint
DROP INDEX IF EXISTS `idx_issue_events_created_at`;
--> statement-breakpoint
CREATE INDEX `idx_task_events_task_id` ON `task_events` (`task_id`);
--> statement-breakpoint
CREATE INDEX `idx_task_events_type` ON `task_events` (`type`);
--> statement-breakpoint
CREATE INDEX `idx_task_events_created_at` ON `task_events` (`created_at`);
--> statement-breakpoint
DROP INDEX IF EXISTS `idx_sessions_issue_id`;
--> statement-breakpoint
CREATE INDEX `idx_sessions_task_id` ON `sessions` (`task_id`);

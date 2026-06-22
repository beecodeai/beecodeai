CREATE TABLE `agents` (
	`id` text PRIMARY KEY NOT NULL,
	`display_name` text DEFAULT '' NOT NULL,
	`provider_id` text DEFAULT '' NOT NULL,
	`deleted_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_agents_deleted_at` ON `agents` (`deleted_at`);--> statement-breakpoint
CREATE TABLE `comments` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`repo_id` text NOT NULL,
	`issue_id` text NOT NULL,
	`author_id` text,
	`author_type` text NOT NULL,
	`content` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_comments_issue_id` ON `comments` (`issue_id`);--> statement-breakpoint
CREATE INDEX `idx_comments_repo_id` ON `comments` (`repo_id`);--> statement-breakpoint
CREATE INDEX `idx_comments_created_at` ON `comments` (`created_at`);--> statement-breakpoint
CREATE TABLE `issue_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`issue_id` text NOT NULL,
	`type` text NOT NULL,
	`author_id` text,
	`author_type` text NOT NULL,
	`created_at` integer NOT NULL,
	`content` text,
	`old_title` text,
	`new_title` text,
	`label` text,
	`labels_added` text,
	`labels_removed` text,
	`agent_id` text,
	`related_issue_id` text
);
--> statement-breakpoint
CREATE INDEX `idx_issue_events_issue_id` ON `issue_events` (`issue_id`);--> statement-breakpoint
CREATE INDEX `idx_issue_events_type` ON `issue_events` (`type`);--> statement-breakpoint
CREATE INDEX `idx_issue_events_created_at` ON `issue_events` (`created_at`);--> statement-breakpoint
CREATE TABLE `issues` (
	`id` text PRIMARY KEY NOT NULL,
	`num` integer NOT NULL,
	`repo_id` text NOT NULL,
	`title` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`labels` text DEFAULT '[]' NOT NULL,
	`agent_ids` text DEFAULT '[]' NOT NULL,
	`last_comment_id` integer DEFAULT 0 NOT NULL,
	`last_event_id` integer,
	`parent_id` text,
	`related_ids` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`closed_at` integer
);
--> statement-breakpoint
CREATE INDEX `idx_issues_repo_id` ON `issues` (`repo_id`);--> statement-breakpoint
CREATE INDEX `idx_issues_status` ON `issues` (`status`);--> statement-breakpoint
CREATE INDEX `idx_issues_created_at` ON `issues` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_issues_updated_at` ON `issues` (`updated_at`);--> statement-breakpoint
CREATE INDEX `idx_issues_last_event_id` ON `issues` (`last_event_id`);--> statement-breakpoint
CREATE TABLE `repos` (
	`id` text PRIMARY KEY NOT NULL,
	`git_url` text,
	`branch` text DEFAULT 'main',
	`description` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_repos_created_at` ON `repos` (`created_at`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`issue_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`workdir` text NOT NULL,
	`status` text DEFAULT 'created' NOT NULL,
	`opened` integer DEFAULT false NOT NULL,
	`last_read_comment_id` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`ended_at` integer
);
--> statement-breakpoint
CREATE INDEX `idx_sessions_issue_id` ON `sessions` (`issue_id`);--> statement-breakpoint
CREATE INDEX `idx_sessions_agent_id` ON `sessions` (`agent_id`);--> statement-breakpoint
CREATE INDEX `idx_sessions_status` ON `sessions` (`status`);
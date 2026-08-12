CREATE TABLE `pull_requests` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`canonical_url` text NOT NULL,
	`platform` text NOT NULL,
	`host` text NOT NULL,
	`repository_path` text NOT NULL,
	`number` integer NOT NULL,
	`title` text NOT NULL,
	`state` text NOT NULL,
	`author` text,
	`is_draft` integer NOT NULL,
	`head_label` text NOT NULL,
	`base_label` text NOT NULL,
	`merge_state` text NOT NULL,
	`platform_updated_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`last_refreshed_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_pull_requests_canonical_url` ON `pull_requests` (`canonical_url`);
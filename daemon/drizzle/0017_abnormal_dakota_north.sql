ALTER TABLE `agents` ADD `runtime_type` text DEFAULT 'claude' NOT NULL;--> statement-breakpoint
ALTER TABLE `sessions` ADD `runtime_type` text DEFAULT 'claude' NOT NULL;--> statement-breakpoint
ALTER TABLE `sessions` ADD `runtime_session_id` text;
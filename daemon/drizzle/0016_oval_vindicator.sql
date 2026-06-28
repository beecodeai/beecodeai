ALTER TABLE `repos` ADD `repo_type` text DEFAULT 'git' NOT NULL;--> statement-breakpoint
ALTER TABLE `repos` ADD `local_path` text;
ALTER TABLE `tasks` ADD `data_source_ids` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `tasks` ADD `referenced_repo_ids` text DEFAULT '[]' NOT NULL;
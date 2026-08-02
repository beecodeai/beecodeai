CREATE TABLE `credential_files` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`credential_id` text NOT NULL,
	`name` text NOT NULL,
	`content` text NOT NULL,
	`content_encoding` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_credential_files_credential_id_name` ON `credential_files` (`credential_id`,`name`);--> statement-breakpoint
CREATE INDEX `idx_credential_files_credential_id` ON `credential_files` (`credential_id`);
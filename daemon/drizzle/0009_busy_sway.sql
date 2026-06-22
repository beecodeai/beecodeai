CREATE TABLE `stages` (
	`id` text PRIMARY KEY NOT NULL,
	`auto_comment` text,
	`mentioned_agent_ids` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);

CREATE TABLE `model_providers` (
	`id` text PRIMARY KEY NOT NULL,
	`env` text NOT NULL DEFAULT '{}',
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);

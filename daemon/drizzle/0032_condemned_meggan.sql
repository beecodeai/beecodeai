ALTER TABLE `data_sources` RENAME TO `credentials`;--> statement-breakpoint
ALTER TABLE `repos` RENAME COLUMN "data_source_ids" TO "credential_ids";--> statement-breakpoint
ALTER TABLE `tasks` RENAME COLUMN "data_source_ids" TO "credential_ids";
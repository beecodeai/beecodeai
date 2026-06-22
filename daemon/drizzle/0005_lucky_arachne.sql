DROP INDEX `idx_sessions_status`;--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `status`;--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `opened`;
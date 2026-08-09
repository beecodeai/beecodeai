CREATE TEMP TABLE `_validate_message_delivery_mode` (
  `value` text,
  CONSTRAINT `known_message_delivery_mode` CHECK (`value` IS NULL OR `value` = 'external')
);--> statement-breakpoint
INSERT INTO `_validate_message_delivery_mode` (`value`)
SELECT `message_delivery_mode` FROM `agents`;--> statement-breakpoint
UPDATE `agents`
SET `runtime_type` = 'external'
WHERE `message_delivery_mode` = 'external';--> statement-breakpoint
DROP TABLE `_validate_message_delivery_mode`;--> statement-breakpoint
ALTER TABLE `agents` DROP COLUMN `message_delivery_mode`;

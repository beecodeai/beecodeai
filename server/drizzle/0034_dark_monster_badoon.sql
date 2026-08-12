ALTER TABLE `task_events` ADD `changes_json` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `executor_agent_id` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `reviewer_agent_id` text;
--> statement-breakpoint
UPDATE `tasks`
SET
  `executor_agent_id` = COALESCE(
    json_extract(`agent_ids`, '$[0]'),
    json_extract(`paused_agent_ids`, '$[0]')
  ),
  `reviewer_agent_id` = COALESCE(
    json_extract(`agent_ids`, '$[1]'),
    json_extract(`paused_agent_ids`, '$[0]'),
    json_extract(`agent_ids`, '$[0]')
  )
WHERE json_array_length(`agent_ids`) + json_array_length(`paused_agent_ids`) > 0;

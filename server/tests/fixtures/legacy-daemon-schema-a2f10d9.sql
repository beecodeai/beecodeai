-- Frozen legacy Daemon schema fixture.
-- Source commit: a2f10d91469d6429055cbb1d14940a6a3f36abd5
-- Source path: server/drizzle/*.sql

-- Source file: 0000_yielding_gateway.sql
CREATE TABLE `agents` (
	`id` text PRIMARY KEY NOT NULL,
	`display_name` text DEFAULT '' NOT NULL,
	`provider_id` text DEFAULT '' NOT NULL,
	`deleted_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_agents_deleted_at` ON `agents` (`deleted_at`);--> statement-breakpoint
CREATE TABLE `comments` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`repo_id` text NOT NULL,
	`issue_id` text NOT NULL,
	`author_id` text,
	`author_type` text NOT NULL,
	`content` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_comments_issue_id` ON `comments` (`issue_id`);--> statement-breakpoint
CREATE INDEX `idx_comments_repo_id` ON `comments` (`repo_id`);--> statement-breakpoint
CREATE INDEX `idx_comments_created_at` ON `comments` (`created_at`);--> statement-breakpoint
CREATE TABLE `issue_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`issue_id` text NOT NULL,
	`type` text NOT NULL,
	`author_id` text,
	`author_type` text NOT NULL,
	`created_at` integer NOT NULL,
	`content` text,
	`old_title` text,
	`new_title` text,
	`label` text,
	`labels_added` text,
	`labels_removed` text,
	`agent_id` text,
	`related_issue_id` text
);
--> statement-breakpoint
CREATE INDEX `idx_issue_events_issue_id` ON `issue_events` (`issue_id`);--> statement-breakpoint
CREATE INDEX `idx_issue_events_type` ON `issue_events` (`type`);--> statement-breakpoint
CREATE INDEX `idx_issue_events_created_at` ON `issue_events` (`created_at`);--> statement-breakpoint
CREATE TABLE `issues` (
	`id` text PRIMARY KEY NOT NULL,
	`num` integer NOT NULL,
	`repo_id` text NOT NULL,
	`title` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`labels` text DEFAULT '[]' NOT NULL,
	`agent_ids` text DEFAULT '[]' NOT NULL,
	`last_comment_id` integer DEFAULT 0 NOT NULL,
	`last_event_id` integer,
	`parent_id` text,
	`related_ids` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`closed_at` integer
);
--> statement-breakpoint
CREATE INDEX `idx_issues_repo_id` ON `issues` (`repo_id`);--> statement-breakpoint
CREATE INDEX `idx_issues_status` ON `issues` (`status`);--> statement-breakpoint
CREATE INDEX `idx_issues_created_at` ON `issues` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_issues_updated_at` ON `issues` (`updated_at`);--> statement-breakpoint
CREATE INDEX `idx_issues_last_event_id` ON `issues` (`last_event_id`);--> statement-breakpoint
CREATE TABLE `repos` (
	`id` text PRIMARY KEY NOT NULL,
	`git_url` text,
	`branch` text DEFAULT 'main',
	`description` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_repos_created_at` ON `repos` (`created_at`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`issue_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`workdir` text NOT NULL,
	`status` text DEFAULT 'created' NOT NULL,
	`opened` integer DEFAULT false NOT NULL,
	`last_read_comment_id` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`ended_at` integer
);
--> statement-breakpoint
CREATE INDEX `idx_sessions_issue_id` ON `sessions` (`issue_id`);--> statement-breakpoint
CREATE INDEX `idx_sessions_agent_id` ON `sessions` (`agent_id`);--> statement-breakpoint
CREATE INDEX `idx_sessions_status` ON `sessions` (`status`);
--> statement-breakpoint

-- Source file: 0001_slim_wilson_fisk.sql
ALTER TABLE `issue_events` ADD `agents_added` text;--> statement-breakpoint
ALTER TABLE `issue_events` ADD `agents_removed` text;
--> statement-breakpoint

-- Source file: 0002_remarkable_stepford_cuckoos.sql
ALTER TABLE `agents` ADD `description` text DEFAULT '' NOT NULL;
--> statement-breakpoint

-- Source file: 0003_fuzzy_reptil.sql
DROP TABLE `comments`;--> statement-breakpoint
DROP INDEX `idx_agents_deleted_at`;--> statement-breakpoint
ALTER TABLE `agents` DROP COLUMN `deleted_at`;--> statement-breakpoint
ALTER TABLE `issue_events` DROP COLUMN `label`;--> statement-breakpoint
ALTER TABLE `issue_events` DROP COLUMN `agent_id`;--> statement-breakpoint
ALTER TABLE `issues` DROP COLUMN `last_comment_id`;--> statement-breakpoint
ALTER TABLE `issues` DROP COLUMN `parent_id`;--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `last_read_comment_id`;
--> statement-breakpoint

-- Source file: 0004_condemned_tenebrous.sql
ALTER TABLE `sessions` ADD `last_consumed_event_id` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint

-- Source file: 0005_lucky_arachne.sql
DROP INDEX `idx_sessions_status`;--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `status`;--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `opened`;
--> statement-breakpoint

-- Source file: 0006_rename_issue_to_task.sql
ALTER TABLE `issues` RENAME TO `tasks`;
--> statement-breakpoint
ALTER TABLE `issue_events` RENAME TO `task_events`;
--> statement-breakpoint
ALTER TABLE `task_events` RENAME COLUMN `issue_id` TO `task_id`;
--> statement-breakpoint
ALTER TABLE `task_events` RENAME COLUMN `related_issue_id` TO `related_task_id`;
--> statement-breakpoint
ALTER TABLE `sessions` RENAME COLUMN `issue_id` TO `task_id`;
--> statement-breakpoint
DROP INDEX IF EXISTS `idx_issues_repo_id`;
--> statement-breakpoint
DROP INDEX IF EXISTS `idx_issues_status`;
--> statement-breakpoint
DROP INDEX IF EXISTS `idx_issues_created_at`;
--> statement-breakpoint
DROP INDEX IF EXISTS `idx_issues_updated_at`;
--> statement-breakpoint
DROP INDEX IF EXISTS `idx_issues_last_event_id`;
--> statement-breakpoint
CREATE INDEX `idx_tasks_repo_id` ON `tasks` (`repo_id`);
--> statement-breakpoint
CREATE INDEX `idx_tasks_status` ON `tasks` (`status`);
--> statement-breakpoint
CREATE INDEX `idx_tasks_created_at` ON `tasks` (`created_at`);
--> statement-breakpoint
CREATE INDEX `idx_tasks_updated_at` ON `tasks` (`updated_at`);
--> statement-breakpoint
CREATE INDEX `idx_tasks_last_event_id` ON `tasks` (`last_event_id`);
--> statement-breakpoint
DROP INDEX IF EXISTS `idx_issue_events_issue_id`;
--> statement-breakpoint
DROP INDEX IF EXISTS `idx_issue_events_type`;
--> statement-breakpoint
DROP INDEX IF EXISTS `idx_issue_events_created_at`;
--> statement-breakpoint
CREATE INDEX `idx_task_events_task_id` ON `task_events` (`task_id`);
--> statement-breakpoint
CREATE INDEX `idx_task_events_type` ON `task_events` (`type`);
--> statement-breakpoint
CREATE INDEX `idx_task_events_created_at` ON `task_events` (`created_at`);
--> statement-breakpoint
DROP INDEX IF EXISTS `idx_sessions_issue_id`;
--> statement-breakpoint
CREATE INDEX `idx_sessions_task_id` ON `sessions` (`task_id`);

--> statement-breakpoint

-- Source file: 0007_lazy_adam_warlock.sql
CREATE TABLE `collections` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`repo_ids` text DEFAULT '[]' NOT NULL,
	`order` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint

-- Source file: 0008_bouncy_multiple_man.sql
ALTER TABLE `tasks` ADD `is_recurring` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `tasks` ADD `recurrence_rule` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `recurrence_time` text DEFAULT '09:00' NOT NULL;--> statement-breakpoint
ALTER TABLE `tasks` ADD `last_triggered_at` integer;--> statement-breakpoint
ALTER TABLE `tasks` ADD `recurring_agent_ids` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_tasks_is_recurring` ON `tasks` (`is_recurring`);
--> statement-breakpoint

-- Source file: 0009_busy_sway.sql
CREATE TABLE `stages` (
	`id` text PRIMARY KEY NOT NULL,
	`auto_comment` text,
	`mentioned_agent_ids` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint

-- Source file: 0010_odd_komodo.sql
ALTER TABLE `task_events` ADD `old_stage` text;--> statement-breakpoint
ALTER TABLE `task_events` ADD `new_stage` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `stage` text;--> statement-breakpoint
CREATE INDEX `idx_tasks_stage` ON `tasks` (`stage`);
--> statement-breakpoint

-- Source file: 0011_recurring_scheduler_fe3525.sql
ALTER TABLE `tasks` ADD `dtstart` integer;--> statement-breakpoint
ALTER TABLE `tasks` ADD `next_run_at` integer;--> statement-breakpoint
ALTER TABLE `tasks` DROP COLUMN `recurrence_time`;--> statement-breakpoint
CREATE INDEX `idx_tasks_next_run_at` ON `tasks` (`next_run_at`);

--> statement-breakpoint

-- Source file: 0012_add_model_providers.sql
CREATE TABLE `model_providers` (
	`id` text PRIMARY KEY NOT NULL,
	`env` text NOT NULL DEFAULT '{}',
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint

-- Source file: 0013_fine_dragon_lord.sql
ALTER TABLE `repos` ADD `subdirectory` text;
--> statement-breakpoint

-- Source file: 0014_remove_labels.sql
ALTER TABLE `tasks` DROP COLUMN `labels`;--> statement-breakpoint
ALTER TABLE `task_events` DROP COLUMN `labels_added`;--> statement-breakpoint
ALTER TABLE `task_events` DROP COLUMN `labels_removed`;

--> statement-breakpoint

-- Source file: 0015_whole_the_fury.sql
ALTER TABLE `tasks` ADD `paused_agent_ids` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint

-- Source file: 0016_oval_vindicator.sql
ALTER TABLE `repos` ADD `repo_type` text DEFAULT 'git' NOT NULL;--> statement-breakpoint
ALTER TABLE `repos` ADD `local_path` text;
--> statement-breakpoint

-- Source file: 0017_next_captain_marvel.sql
ALTER TABLE `repos` ADD `allow_init_script` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint

-- Source file: 0018_cold_pixie.sql
ALTER TABLE `agents` ADD `runtime_type` text DEFAULT 'claude' NOT NULL;--> statement-breakpoint
ALTER TABLE `sessions` ADD `runtime_type` text DEFAULT 'claude' NOT NULL;--> statement-breakpoint
ALTER TABLE `sessions` ADD `runtime_session_id` text;
--> statement-breakpoint

-- Source file: 0019_thick_drax.sql
CREATE UNIQUE INDEX `idx_tasks_repo_id_num` ON `tasks` (`repo_id`,`num`);
--> statement-breakpoint

-- Source file: 0020_flat_the_call.sql
ALTER TABLE `stages` ADD `boss_only` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint

-- Source file: 0021_pretty_frog_thor.sql
ALTER TABLE `task_events` ADD `author_task_id` text;
--> statement-breakpoint

-- Source file: 0022_natural_landau.sql
ALTER TABLE `model_providers` ADD `order` integer;
--> statement-breakpoint

-- Source file: 0023_melted_stephen_strange.sql
ALTER TABLE `agents` ADD `order` integer;
--> statement-breakpoint

-- Source file: 0024_foamy_molten_man.sql
ALTER TABLE `task_events` ADD `agents_paused` text;
--> statement-breakpoint

-- Source file: 0025_daffy_firelord.sql
ALTER TABLE `agents` ADD `builtin_model` text DEFAULT '' NOT NULL;
--> statement-breakpoint

-- Source file: 0026_whole_sphinx.sql
ALTER TABLE `tasks` ADD `description` text DEFAULT '' NOT NULL;
--> statement-breakpoint

-- Source file: 0027_past_mikhail_rasputin.sql
ALTER TABLE `sessions` ADD `ended_reason` text;
--> statement-breakpoint

-- Source file: 0028_ordinary_spot.sql
CREATE TABLE `data_sources` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`instructions` text DEFAULT '' NOT NULL,
	`env_text` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);

--> statement-breakpoint

-- Source file: 0029_repo_data_source_ids.sql
ALTER TABLE `repos` ADD `data_source_ids` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint

-- Source file: 0030_abnormal_steel_serpent.sql
CREATE INDEX `idx_sessions_ended_at` ON `sessions` (`ended_at`);
--> statement-breakpoint

-- Source file: 0031_ancient_stick.sql
ALTER TABLE `tasks` ADD `data_source_ids` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `tasks` ADD `referenced_repo_ids` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint

-- Source file: 0032_condemned_meggan.sql
ALTER TABLE `data_sources` RENAME TO `credentials`;--> statement-breakpoint
ALTER TABLE `repos` RENAME COLUMN "data_source_ids" TO "credential_ids";--> statement-breakpoint
ALTER TABLE `tasks` RENAME COLUMN "data_source_ids" TO "credential_ids";
--> statement-breakpoint

-- Source file: 0033_early_killraven.sql
ALTER TABLE `repos` ADD `init_sh` text;--> statement-breakpoint
ALTER TABLE `repos` ADD `workdir_cache_json` text;
--> statement-breakpoint

-- Source file: 0034_dark_monster_badoon.sql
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

--> statement-breakpoint

-- Source file: 0035_open_lyja.sql
CREATE UNIQUE INDEX `idx_sessions_active_unique` ON `sessions` (`task_id`,`agent_id`) WHERE "sessions"."ended_at" IS NULL;
--> statement-breakpoint

-- Source file: 0036_aberrant_avengers.sql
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
--> statement-breakpoint

-- Source file: 0037_vengeful_silver_fox.sql
ALTER TABLE `agents` ADD `message_delivery_mode` text;--> statement-breakpoint
ALTER TABLE `agents` ADD `message_delivery_script` text;
--> statement-breakpoint

-- Source file: 0038_supreme_invaders.sql
CREATE TABLE `pull_requests` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`canonical_url` text NOT NULL,
	`platform` text NOT NULL,
	`host` text NOT NULL,
	`repository_path` text NOT NULL,
	`number` integer NOT NULL,
	`title` text NOT NULL,
	`state` text NOT NULL,
	`author` text,
	`is_draft` integer NOT NULL,
	`head_label` text NOT NULL,
	`base_label` text NOT NULL,
	`merge_state` text NOT NULL,
	`platform_updated_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`last_refreshed_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_pull_requests_canonical_url` ON `pull_requests` (`canonical_url`);
--> statement-breakpoint

-- Source file: 0039_late_miek.sql
ALTER TABLE `tasks` ADD `auto_follow_up_enabled` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `tasks` ADD `auto_follow_up_last_activity_at` integer;--> statement-breakpoint
CREATE INDEX `idx_tasks_auto_follow_up_last_activity_at` ON `tasks` (`auto_follow_up_last_activity_at`);
--> statement-breakpoint

-- Source file: 0040_silent_spencer_smythe.sql
ALTER TABLE `task_events` ADD `workflow_action` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `workflow_stage` text;--> statement-breakpoint
CREATE INDEX `idx_tasks_workflow_stage` ON `tasks` (`workflow_stage`);
--> statement-breakpoint

-- Source file: 0041_petite_hydra.sql
ALTER TABLE `tasks` ADD `privileged_mode` integer DEFAULT false NOT NULL;

--> statement-breakpoint

-- Source file: 0042_lean_iron_patriot.sql
CREATE TABLE `agent_memories` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`agent_id` text NOT NULL,
	`content` text NOT NULL,
	`maintained_by` text NOT NULL,
	`created_task_id` text,
	`last_used_task_id` text,
	`last_activated_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	CONSTRAINT "agent_memories_maintained_by_check" CHECK("agent_memories"."maintained_by" IN ('human', 'agent'))
);
--> statement-breakpoint
CREATE INDEX `idx_agent_memories_agent_current_activity` ON `agent_memories` (`agent_id`,`last_activated_at`,`id`) WHERE "agent_memories"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `idx_agent_memories_agent_forgotten` ON `agent_memories` (`agent_id`,`deleted_at`) WHERE "agent_memories"."deleted_at" IS NOT NULL;
--> statement-breakpoint

-- Source file: 0043_rare_jetstream.sql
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

--> statement-breakpoint

-- Source file: 0044_replace_request_revision.sql
UPDATE `task_events`
SET `workflow_action` = 'rediscuss'
WHERE `workflow_action` = 'request-revision';

--> statement-breakpoint

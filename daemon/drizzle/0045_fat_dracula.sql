CREATE TABLE `session_checkpoints` (
	`session_id` text PRIMARY KEY NOT NULL,
	`runtime_session_id` text,
	`last_consumed_event_id` integer DEFAULT 0 NOT NULL,
	CONSTRAINT "session_checkpoints_last_consumed_event_id_nonnegative" CHECK("session_checkpoints"."last_consumed_event_id" >= 0)
);

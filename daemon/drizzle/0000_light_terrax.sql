CREATE TABLE `sessionCheckpoints` (
	`sessionId` text PRIMARY KEY NOT NULL,
	`runtimeSessionId` text,
	`lastConsumedEventId` integer DEFAULT 0 NOT NULL,
	CONSTRAINT "sessionCheckpoints_cursor_non_negative" CHECK("sessionCheckpoints"."lastConsumedEventId" >= 0)
);

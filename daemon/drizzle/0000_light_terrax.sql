CREATE TABLE `sessionCheckpoints` (
	`sessionId` integer PRIMARY KEY NOT NULL,
	`runtimeSessionId` text,
	`lastConsumedEventId` integer DEFAULT 0 NOT NULL,
	CONSTRAINT "sessionCheckpointsCursorNonNegative" CHECK("sessionCheckpoints"."lastConsumedEventId" >= 0)
);

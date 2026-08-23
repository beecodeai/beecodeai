CREATE TABLE `sessionCheckpoints` (
	`sessionId` integer PRIMARY KEY NOT NULL,
	`taskId` integer,
	`agentId` integer,
	`runtimeType` text,
	`runtimeSessionId` text,
	`lastConsumedEventId` integer DEFAULT 0 NOT NULL,
	CONSTRAINT "sessionCheckpointsCursorNonNegative" CHECK("sessionCheckpoints"."lastConsumedEventId" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sessionCheckpointsRuntimeIdentityUnique` ON `sessionCheckpoints` (`runtimeType`,`runtimeSessionId`) WHERE "sessionCheckpoints"."runtimeType" IS NOT NULL AND "sessionCheckpoints"."runtimeSessionId" IS NOT NULL;
CREATE TABLE "serverSettings" (
	"id" integer PRIMARY KEY NOT NULL,
	"reportUsageStats" boolean NOT NULL,
	"updatedAt" bigint NOT NULL,
	"updatedByUserId" integer NOT NULL
);

CREATE TABLE "serverConfigs" (
	"key" varchar(120) PRIMARY KEY NOT NULL,
	"value" text NOT NULL,
	"updatedAt" bigint NOT NULL,
	"updatedByUserId" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "searchRebuilds" ADD COLUMN "indexName" varchar(120);
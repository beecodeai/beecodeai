DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM "computers"
    WHERE "deletedAt" IS NULL
      AND "computerToken" IS NOT NULL
      AND "tokenHash" IS NULL
  ) THEN
    RAISE EXCEPTION 'computer token backfill is incomplete; run the PR1 backfill before dropping the column';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "computers" DROP CONSTRAINT "computers_computerToken";--> statement-breakpoint
ALTER TABLE "computers" DROP CONSTRAINT "computers_computerToken_identity";--> statement-breakpoint
ALTER TABLE "computers" DROP COLUMN "computerToken";
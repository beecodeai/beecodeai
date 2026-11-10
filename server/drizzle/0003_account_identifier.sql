ALTER TABLE "users" RENAME COLUMN "email" TO "account";--> statement-breakpoint
ALTER TABLE "accountActions" RENAME COLUMN "email" TO "account";--> statement-breakpoint
ALTER TABLE "users" RENAME CONSTRAINT "users_email_canonical" TO "users_account_canonical";--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT "users_email_length";--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_account_length" CHECK (char_length("account") BETWEEN 1 AND 254);--> statement-breakpoint
ALTER TABLE "accountActions" RENAME CONSTRAINT "accountActions_email_canonical" TO "accountActions_account_canonical";--> statement-breakpoint
ALTER INDEX "idx_users_email" RENAME TO "idx_users_account";--> statement-breakpoint
ALTER INDEX "idx_accountActions_email_type" RENAME TO "idx_accountActions_account_type";--> statement-breakpoint
UPDATE "users" SET "account" = split_part("account", '@', 1) WHERE "account" LIKE '%@beecodeai.local';--> statement-breakpoint
UPDATE "accountActions" SET "account" = split_part("account", '@', 1) WHERE "account" LIKE '%@beecodeai.local';

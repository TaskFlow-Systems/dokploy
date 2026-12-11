ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "lastSessionAt" timestamp;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "deactivatedAt" timestamp;--> statement-breakpoint
UPDATE "user" SET "lastSessionAt" = now() at time zone 'utc';

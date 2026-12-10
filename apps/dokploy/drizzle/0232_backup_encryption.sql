ALTER TABLE "destination" ADD COLUMN IF NOT EXISTS "encryptionEnabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "destination" ADD COLUMN IF NOT EXISTS "encryptionKey" text;
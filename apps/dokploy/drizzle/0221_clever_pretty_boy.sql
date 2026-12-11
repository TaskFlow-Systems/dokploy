ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "onboardingStep" text;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "onboardingReturnEmails" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "trialPlanPromptSubscriptionId" text;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "serverSetupFailedEmailAt" timestamp;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "serverConnectFailure" text;
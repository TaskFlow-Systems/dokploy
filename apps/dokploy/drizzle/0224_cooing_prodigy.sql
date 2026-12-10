ALTER TABLE "application" ADD COLUMN IF NOT EXISTS "ssoAllowedEmails" text[];--> statement-breakpoint
ALTER TABLE "application" ADD COLUMN IF NOT EXISTS "ssoAllowedGroups" text[];--> statement-breakpoint
ALTER TABLE "application" ADD COLUMN IF NOT EXISTS "ssoAllowedEmailDomains" text[];
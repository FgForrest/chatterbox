DROP TABLE "admin_audit_log" CASCADE;--> statement-breakpoint
DROP TABLE "billing_customers" CASCADE;--> statement-breakpoint
DROP TABLE "email_campaigns" CASCADE;--> statement-breakpoint
DROP TABLE "email_deliveries" CASCADE;--> statement-breakpoint
DROP TABLE "email_suppressions" CASCADE;--> statement-breakpoint
DROP TABLE "email_validations" CASCADE;--> statement-breakpoint
DROP TABLE "founding_member_reservations" CASCADE;--> statement-breakpoint
DROP TABLE "install_script_hits" CASCADE;--> statement-breakpoint
DROP TABLE "newsletter_subscriptions" CASCADE;--> statement-breakpoint
DROP TABLE "stripe_webhook_events" CASCADE;--> statement-breakpoint
DROP TABLE "subscriptions" CASCADE;--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "marketing_email_consent";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "plan";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "plan_transition_until";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "monthly_mynah_seconds_remaining";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "monthly_mynah_grant_reset_at";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "founding_member";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "founding_member_claimed_at";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "ever_paid_at";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "account_deletion_scheduled_at";--> statement-breakpoint
DROP TYPE "public"."founding_member_reservation_status";--> statement-breakpoint
DROP TYPE "public"."stripe_webhook_event_status";--> statement-breakpoint
DROP TYPE "public"."user_plan";
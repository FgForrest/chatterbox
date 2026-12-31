ALTER TABLE "plaud_connections" ADD COLUMN "last_sync_failed_recordings" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "plaud_connections" ADD COLUMN "last_sync_error_code" text;--> statement-breakpoint
ALTER TABLE "plaud_connections" ADD COLUMN "last_sync_error_at" timestamp;
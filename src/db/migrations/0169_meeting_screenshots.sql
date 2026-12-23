CREATE TYPE "public"."recording_screenshot_state" AS ENUM('uploading', 'staged', 'accepted', 'attached');--> statement-breakpoint
CREATE TYPE "public"."storage_deletion_state" AS ENUM('reserved', 'writing', 'delete', 'uncertain');--> statement-breakpoint
CREATE TABLE "recording_screenshots" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"recording_id" text,
	"session_id" text,
	"client_shot_id" text NOT NULL,
	"state" "recording_screenshot_state" NOT NULL,
	"ordinal" integer,
	"offset_ms" integer NOT NULL,
	"captured_at" timestamp with time zone NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"mime_type" text NOT NULL,
	"byte_size" integer NOT NULL,
	"content_digest" text NOT NULL,
	"storage_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recording_screenshots_storage_key_unique" UNIQUE("storage_key"),
	CONSTRAINT "recording_screenshots_session_shot_unique" UNIQUE("session_id","client_shot_id"),
	CONSTRAINT "recording_screenshots_recording_ordinal_unique" UNIQUE("recording_id","ordinal"),
	CONSTRAINT "recording_screenshots_parent_check" CHECK ((
                "recording_screenshots"."state" in ('uploading', 'staged', 'accepted')
                and "recording_screenshots"."session_id" is not null
                and "recording_screenshots"."recording_id" is null
                and "recording_screenshots"."ordinal" is null
            ) or (
                "recording_screenshots"."state" = 'attached'
                and "recording_screenshots"."recording_id" is not null
                and "recording_screenshots"."session_id" is null
                and "recording_screenshots"."ordinal" is not null
                and "recording_screenshots"."ordinal" > 0
            )),
	CONSTRAINT "recording_screenshots_dimensions_check" CHECK ("recording_screenshots"."offset_ms" >= 0 and "recording_screenshots"."width" > 0 and "recording_screenshots"."height" > 0 and "recording_screenshots"."byte_size" > 0)
);
--> statement-breakpoint
CREATE TABLE "storage_deletions" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"storage_key" text NOT NULL,
	"state" "storage_deletion_state" NOT NULL,
	"reason" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"dispatch_deadline" timestamp with time zone,
	"claim_token" text,
	"lease_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "storage_deletions_storage_key_unique" UNIQUE("storage_key"),
	CONSTRAINT "storage_deletions_guard_check" CHECK ("storage_deletions"."state" not in ('writing', 'uncertain') or "storage_deletions"."dispatch_deadline" is not null)
);
--> statement-breakpoint
ALTER TABLE "recording_sessions" ADD COLUMN "screenshot_manifest_digest" text;--> statement-breakpoint
ALTER TABLE "recording_sessions" ADD COLUMN "screenshots_accepted" integer;--> statement-breakpoint
ALTER TABLE "recording_sessions" ADD COLUMN "screenshots_attached" integer;--> statement-breakpoint
ALTER TABLE "recording_sessions" ADD COLUMN "screenshots_dropped" integer;--> statement-breakpoint
ALTER TABLE "recording_screenshots" ADD CONSTRAINT "recording_screenshots_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recording_screenshots" ADD CONSTRAINT "recording_screenshots_recording_id_recordings_id_fk" FOREIGN KEY ("recording_id") REFERENCES "public"."recordings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recording_screenshots" ADD CONSTRAINT "recording_screenshots_session_id_recording_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."recording_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recording_screenshots_timeline_idx" ON "recording_screenshots" USING btree ("recording_id","offset_ms");--> statement-breakpoint
CREATE INDEX "recording_screenshots_owner_reservation_idx" ON "recording_screenshots" USING btree ("user_id","state") WHERE "recording_screenshots"."state" <> 'attached';--> statement-breakpoint
CREATE INDEX "recording_screenshots_stale_upload_idx" ON "recording_screenshots" USING btree ("created_at") WHERE "recording_screenshots"."state" = 'uploading';--> statement-breakpoint
CREATE INDEX "storage_deletions_due_idx" ON "storage_deletions" USING btree ("next_attempt_at");--> statement-breakpoint
ALTER TABLE "recording_sessions" ADD CONSTRAINT "recording_sessions_screenshot_receipt_check" CHECK ((
                "recording_sessions"."screenshot_manifest_digest" is null
                and "recording_sessions"."screenshots_accepted" is null
                and "recording_sessions"."screenshots_attached" is null
                and "recording_sessions"."screenshots_dropped" is null
            ) or (
                "recording_sessions"."screenshot_manifest_digest" is not null
                and "recording_sessions"."screenshots_accepted" is not null
                and "recording_sessions"."screenshots_accepted" >= 0
                and (
                    ("recording_sessions"."screenshots_attached" is null and "recording_sessions"."screenshots_dropped" is null)
                    or (
                        "recording_sessions"."screenshots_attached" is not null
                        and "recording_sessions"."screenshots_dropped" is not null
                        and "recording_sessions"."screenshots_attached" >= 0
                        and "recording_sessions"."screenshots_dropped" >= 0
                        and "recording_sessions"."screenshots_attached" + "recording_sessions"."screenshots_dropped" = "recording_sessions"."screenshots_accepted"
                    )
                )
            ));
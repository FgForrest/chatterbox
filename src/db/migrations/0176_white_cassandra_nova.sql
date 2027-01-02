CREATE TABLE "recording_change_proposals" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"client_id" text,
	"title" text NOT NULL,
	"changes" jsonb NOT NULL,
	"outcomes" jsonb,
	"recording_ids" text[] NOT NULL,
	"open_changes" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "recording_change_proposals_open_check" CHECK ("recording_change_proposals"."open_changes" >= 0)
);
--> statement-breakpoint
ALTER TABLE "recording_change_proposals" ADD CONSTRAINT "recording_change_proposals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recording_change_proposals_user_open_idx" ON "recording_change_proposals" USING btree ("user_id","open_changes","created_at");
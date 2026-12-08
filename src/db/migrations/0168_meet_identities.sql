CREATE TABLE "meet_person_unlinks" (
	"user_id" text NOT NULL,
	"person_id" text NOT NULL,
	"google_id_hash" varchar(64) NOT NULL,
	"google_user_id" text NOT NULL,
	"action_id" text NOT NULL,
	"unlinked_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "meet_person_unlinks_user_id_person_id_google_id_hash_pk" PRIMARY KEY("user_id","person_id","google_id_hash"),
	CONSTRAINT "meet_person_unlinks_action_id_unique" UNIQUE("action_id")
);
--> statement-breakpoint
CREATE TABLE "meet_roster_members" (
	"user_id" text NOT NULL,
	"snapshot_id" text NOT NULL,
	"google_id_hash" varchar(64) NOT NULL,
	"google_user_id" text NOT NULL,
	CONSTRAINT "meet_roster_members_snapshot_id_user_id_google_id_hash_pk" PRIMARY KEY("snapshot_id","user_id","google_id_hash")
);
--> statement-breakpoint
CREATE TABLE "meet_roster_snapshots" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"recording_id" text NOT NULL,
	"recording_owner_id" text NOT NULL,
	"generation" integer NOT NULL,
	"audio_md5" varchar(32) NOT NULL,
	"recording_start" timestamp NOT NULL,
	"recording_end" timestamp NOT NULL,
	"conference_name" text NOT NULL,
	"conference_hash" varchar(64) NOT NULL,
	"conference_end" timestamp NOT NULL,
	"pruned" boolean DEFAULT false NOT NULL,
	"state" varchar(12) NOT NULL,
	CONSTRAINT "meet_roster_scope_recording_unique" UNIQUE("user_id","recording_id")
);
--> statement-breakpoint
CREATE TABLE "meet_speaker_evidence" (
	"user_id" text NOT NULL,
	"snapshot_id" text NOT NULL,
	"transcription_id" text NOT NULL,
	"transcript_revision" integer NOT NULL,
	"label" varchar(64) NOT NULL,
	"person_id" text NOT NULL,
	"recorder" boolean NOT NULL,
	CONSTRAINT "meet_speaker_evidence_user_id_transcription_id_label_pk" PRIMARY KEY("user_id","transcription_id","label")
);
--> statement-breakpoint
ALTER TABLE "recordings" ADD COLUMN "meet_roster_generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "recordings" ADD COLUMN "meet_roster_event" varchar(64);--> statement-breakpoint
ALTER TABLE "transcript_speakers" ADD COLUMN "meet_confirmation_revision" integer;--> statement-breakpoint
ALTER TABLE "transcript_speakers" ADD COLUMN "meet_confirmation_generation" integer;--> statement-breakpoint
ALTER TABLE "transcript_speakers" ADD COLUMN "meet_recorder" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "meet_person_unlinks" ADD CONSTRAINT "meet_person_unlinks_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meet_roster_members" ADD CONSTRAINT "meet_roster_members_snapshot_id_meet_roster_snapshots_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "public"."meet_roster_snapshots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meet_roster_snapshots" ADD CONSTRAINT "meet_roster_snapshots_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meet_roster_snapshots" ADD CONSTRAINT "meet_roster_snapshots_recording_id_recordings_id_fk" FOREIGN KEY ("recording_id") REFERENCES "public"."recordings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meet_speaker_evidence" ADD CONSTRAINT "meet_speaker_evidence_snapshot_id_meet_roster_snapshots_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "public"."meet_roster_snapshots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meet_speaker_evidence" ADD CONSTRAINT "meet_speaker_evidence_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meet_speaker_evidence" ADD CONSTRAINT "meet_evidence_speaker_fk" FOREIGN KEY ("transcription_id","label") REFERENCES "public"."transcript_speakers"("transcription_id","label") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "meet_member_reverse_idx" ON "meet_roster_members" USING btree ("user_id","google_id_hash","snapshot_id");--> statement-breakpoint
CREATE INDEX "meet_roster_conference_idx" ON "meet_roster_snapshots" USING btree ("user_id","conference_hash");--> statement-breakpoint
CREATE INDEX "meet_roster_time_idx" ON "meet_roster_snapshots" USING btree ("user_id","conference_end");--> statement-breakpoint
CREATE INDEX "meet_roster_recording_idx" ON "meet_roster_snapshots" USING btree ("recording_id","recording_owner_id");--> statement-breakpoint
CREATE INDEX "meet_evidence_person_idx" ON "meet_speaker_evidence" USING btree ("user_id","person_id","snapshot_id");--> statement-breakpoint
CREATE INDEX "meet_evidence_snapshot_idx" ON "meet_speaker_evidence" USING btree ("snapshot_id","user_id");--> statement-breakpoint
CREATE INDEX "meet_evidence_transcript_idx" ON "meet_speaker_evidence" USING btree ("transcription_id","label");
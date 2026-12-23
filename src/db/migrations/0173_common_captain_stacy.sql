CREATE TABLE "almanac_change_proposals" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"author_user_id" text,
	"client_id" text,
	"title" text NOT NULL,
	"changes" jsonb NOT NULL,
	"outcomes" jsonb,
	"open_changes" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "almanac_change_proposals_open_check" CHECK ("almanac_change_proposals"."open_changes" >= 0)
);
--> statement-breakpoint
ALTER TABLE "almanac_change_proposals" ADD CONSTRAINT "almanac_change_proposals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "almanac_change_proposals" ADD CONSTRAINT "almanac_change_proposals_author_user_id_users_id_fk" FOREIGN KEY ("author_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "almanac_change_proposals_scope_open_idx" ON "almanac_change_proposals" USING btree ("user_id","open_changes","created_at");--> statement-breakpoint
CREATE INDEX "almanac_change_proposals_author_user_id_idx" ON "almanac_change_proposals" USING btree ("author_user_id") WHERE "almanac_change_proposals"."author_user_id" is not null;
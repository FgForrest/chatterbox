ALTER TABLE "agenda_suggestions" DROP CONSTRAINT "agenda_suggestions_kind_check";--> statement-breakpoint
ALTER TABLE "agenda_tasks" DROP CONSTRAINT "agenda_tasks_origin_check";--> statement-breakpoint
ALTER TABLE "agenda_points" ADD COLUMN "group_key" varchar(16);--> statement-breakpoint
ALTER TABLE "agenda_suggestions" ADD COLUMN "payload" jsonb;--> statement-breakpoint
ALTER TABLE "agenda_tasks" ADD COLUMN "block_point_id" text;--> statement-breakpoint
ALTER TABLE "agenda_tasks" ADD COLUMN "block_position" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agenda_tasks" ADD CONSTRAINT "agenda_tasks_block_point_id_agenda_points_id_fk" FOREIGN KEY ("block_point_id") REFERENCES "public"."agenda_points"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agenda_tasks_block_point_idx" ON "agenda_tasks" USING btree ("block_point_id");--> statement-breakpoint
ALTER TABLE "agenda_points" ADD CONSTRAINT "agenda_points_group_check" CHECK ("agenda_points"."group_key" in ('delivered', 'discuss'));--> statement-breakpoint
ALTER TABLE "agenda_suggestions" ADD CONSTRAINT "agenda_suggestions_kind_check" CHECK ("agenda_suggestions"."kind" in ('carry_over', 'ai', 'block'));--> statement-breakpoint
ALTER TABLE "agenda_tasks" ADD CONSTRAINT "agenda_tasks_origin_check" CHECK ("agenda_tasks"."origin" in ('last_meeting', 'older', 'draft'));
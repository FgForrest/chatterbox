CREATE TABLE "learn_seen_names" (
	"user_id" text NOT NULL,
	"name_hash" varchar(64) NOT NULL,
	"word_form_hashes" varchar(64)[] NOT NULL,
	"name" text NOT NULL,
	"kind" varchar(16) NOT NULL,
	"type_key" varchar(64) NOT NULL,
	"first_item_id" text NOT NULL,
	"first_view" varchar(8) NOT NULL,
	"first_seen_at" timestamp NOT NULL,
	"last_item_id" text NOT NULL,
	"last_view" varchar(8) NOT NULL,
	"last_seen_at" timestamp NOT NULL,
	"seen_count" integer NOT NULL,
	"item_sources" jsonb NOT NULL,
	CONSTRAINT "learn_seen_names_user_id_name_hash_kind_type_key_pk" PRIMARY KEY("user_id","name_hash","kind","type_key"),
	CONSTRAINT "learn_seen_names_kind_type_check" CHECK (("learn_seen_names"."kind" = 'person' and "learn_seen_names"."type_key" = '') or ("learn_seen_names"."kind" = 'entity' and "learn_seen_names"."type_key" <> '')),
	CONSTRAINT "learn_seen_names_source_check" CHECK (jsonb_typeof("learn_seen_names"."item_sources") = 'object'
                and "learn_seen_names"."first_view" in ('private', 'org')
                and "learn_seen_names"."last_view" in ('private', 'org')
                and coalesce(("learn_seen_names"."item_sources" -> "learn_seen_names"."first_item_id") ? "learn_seen_names"."first_view", false)
                and coalesce(("learn_seen_names"."item_sources" -> "learn_seen_names"."last_item_id") ? "learn_seen_names"."last_view", false)
                and "learn_seen_names"."first_seen_at" <= "learn_seen_names"."last_seen_at"
                and "learn_seen_names"."seen_count" > 0)
);
--> statement-breakpoint
ALTER TABLE "learn_seen_names" ADD CONSTRAINT "learn_seen_names_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "learn_seen_names_word_forms_idx" ON "learn_seen_names" USING gin ("word_form_hashes");--> statement-breakpoint
CREATE INDEX "learn_seen_names_item_sources_idx" ON "learn_seen_names" USING gin ("item_sources");
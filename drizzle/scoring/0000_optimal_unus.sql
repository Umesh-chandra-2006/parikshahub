CREATE TABLE "inbox" (
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_event_id_pk" PRIMARY KEY("consumer","event_id")
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"event_id" uuid NOT NULL,
	"type" text NOT NULL,
	"envelope" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "outbox_event_id_unique" UNIQUE("event_id")
);
--> statement-breakpoint
CREATE TABLE "keys" (
	"shift" smallint NOT NULL,
	"version" integer NOT NULL,
	"kind" text NOT NULL,
	"items" jsonb NOT NULL,
	"reason" text NOT NULL,
	"published_by" text NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	CONSTRAINT "keys_shift_version_pk" PRIMARY KEY("shift","version")
);
--> statement-breakpoint
CREATE TABLE "marks" (
	"norm_version" integer NOT NULL,
	"candidate_id" uuid NOT NULL,
	"application_no" text NOT NULL,
	"sheet_id" uuid NOT NULL,
	"shift" smallint NOT NULL,
	"key_version" integer NOT NULL,
	"raw_q" integer NOT NULL,
	"wrong" smallint NOT NULL,
	"dob" date NOT NULL,
	"normalised_c" integer NOT NULL,
	"rank" integer,
	CONSTRAINT "marks_norm_version_candidate_id_pk" PRIMARY KEY("norm_version","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "normalisations" (
	"version" serial PRIMARY KEY NOT NULL,
	"key_versions" jsonb NOT NULL,
	"input_hash" text NOT NULL,
	"method" text NOT NULL,
	"sheets" integer NOT NULL,
	"shift_stats" jsonb NOT NULL,
	"overall_mean" double precision NOT NULL,
	"overall_sd" double precision NOT NULL,
	"merit_hash" text NOT NULL,
	"computed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "normalisations_input_hash_unique" UNIQUE("input_hash")
);
--> statement-breakpoint
CREATE TABLE "profiles" (
	"candidate_id" uuid PRIMARY KEY NOT NULL,
	"application_no" text NOT NULL,
	"dob" date NOT NULL
);
--> statement-breakpoint
CREATE TABLE "publications" (
	"revision" integer PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"norm_version" integer NOT NULL,
	"merit_hash" text NOT NULL,
	"announce_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "publication_norm_kind_once" UNIQUE("kind","norm_version"),
	CONSTRAINT "publication_reason_given" CHECK (length("publications"."reason") > 0)
);
--> statement-breakpoint
CREATE TABLE "scores" (
	"sheet_id" uuid NOT NULL,
	"key_version" integer NOT NULL,
	"shift" smallint NOT NULL,
	"candidate_id" uuid NOT NULL,
	"raw_q" integer NOT NULL,
	"correct" smallint NOT NULL,
	"wrong" smallint NOT NULL,
	"blank" smallint NOT NULL,
	"dropped" smallint NOT NULL,
	"outcomes" text NOT NULL,
	"image_key" text NOT NULL,
	"sha256" text NOT NULL,
	"computed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "scores_sheet_id_key_version_pk" PRIMARY KEY("sheet_id","key_version")
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"sheet_id" uuid PRIMARY KEY NOT NULL,
	"candidate_id" uuid NOT NULL,
	"shift" smallint NOT NULL,
	"image_key" text NOT NULL,
	"sha256" text NOT NULL,
	"answers" text
);
--> statement-breakpoint
CREATE INDEX "outbox_unpublished" ON "outbox" USING btree ("id") WHERE published_at is null;--> statement-breakpoint
CREATE INDEX "scores_shift_key" ON "scores" USING btree ("shift","key_version");--> statement-breakpoint
CREATE INDEX "scoring_sheets_shift" ON "sheets" USING btree ("shift","sheet_id");
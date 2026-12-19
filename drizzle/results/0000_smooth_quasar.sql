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
CREATE TABLE "cards" (
	"card_id" uuid PRIMARY KEY NOT NULL,
	"candidate_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"issued" boolean DEFAULT false NOT NULL,
	"superseded" boolean DEFAULT false NOT NULL,
	"superseded_reason" text,
	"application_no" text,
	"centre_id" integer,
	"centre_code" text,
	"district" text,
	"shift" smallint,
	"seat_no" integer,
	"qr_token_sha256" text
);
--> statement-breakpoint
CREATE TABLE "keys" (
	"shift" smallint NOT NULL,
	"version" integer NOT NULL,
	"kind" text NOT NULL,
	"items" jsonb NOT NULL,
	CONSTRAINT "keys_shift_version_pk" PRIMARY KEY("shift","version")
);
--> statement-breakpoint
CREATE TABLE "mark_batches" (
	"norm_version" integer NOT NULL,
	"batch" integer NOT NULL,
	"batches" integer NOT NULL,
	CONSTRAINT "mark_batches_norm_version_batch_pk" PRIMARY KEY("norm_version","batch")
);
--> statement-breakpoint
CREATE TABLE "marks" (
	"norm_version" integer NOT NULL,
	"candidate_id" uuid NOT NULL,
	"application_no" text NOT NULL,
	"sheet_id" uuid NOT NULL,
	"shift" smallint NOT NULL,
	"key_version" integer NOT NULL,
	"image_sha256" text NOT NULL,
	"raw_q" integer NOT NULL,
	"correct" smallint NOT NULL,
	"wrong" smallint NOT NULL,
	"blank" smallint NOT NULL,
	"dropped" smallint NOT NULL,
	"normalised_c" integer NOT NULL,
	"rank" integer NOT NULL,
	"answers" text NOT NULL,
	"outcomes" text NOT NULL,
	CONSTRAINT "marks_norm_version_candidate_id_pk" PRIMARY KEY("norm_version","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "normalisations" (
	"version" integer PRIMARY KEY NOT NULL,
	"sheets" integer NOT NULL,
	"mark_batches" integer NOT NULL,
	"merit_hash" text NOT NULL,
	"overall_mean" double precision NOT NULL,
	"overall_sd" double precision NOT NULL,
	"shift_stats" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "publications" (
	"revision" integer PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"norm_version" integer NOT NULL,
	"merit_hash" text NOT NULL,
	"announce_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "outbox_unpublished" ON "outbox" USING btree ("id") WHERE published_at is null;--> statement-breakpoint
CREATE INDEX "results_cards_candidate" ON "cards" USING btree ("candidate_id");--> statement-breakpoint
CREATE INDEX "results_cards_token" ON "cards" USING btree ("qr_token_sha256");
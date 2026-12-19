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
	"id" uuid PRIMARY KEY NOT NULL,
	"candidate_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"priority" text NOT NULL,
	"reason" text NOT NULL,
	"run_id" uuid NOT NULL,
	"centre_id" integer NOT NULL,
	"centre_code" text NOT NULL,
	"district" text NOT NULL,
	"shift" smallint NOT NULL,
	"seat_no" integer NOT NULL,
	"photo_version" integer,
	"pdf_key" text,
	"pdf_sha256" text,
	"qr_token" text NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"generated_at" timestamp with time zone,
	"superseded_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "card_version_once" UNIQUE("candidate_id","version")
);
--> statement-breakpoint
CREATE TABLE "releases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"requested_by" text NOT NULL,
	"cards" integer NOT NULL,
	"jobs" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seats" (
	"candidate_id" uuid PRIMARY KEY NOT NULL,
	"application_no" text NOT NULL,
	"run_id" uuid NOT NULL,
	"published_seq" bigint NOT NULL,
	"centre_id" integer NOT NULL,
	"centre_code" text NOT NULL,
	"district" text NOT NULL,
	"shift" smallint NOT NULL,
	"seat_no" integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX "outbox_unpublished" ON "outbox" USING btree ("id") WHERE published_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "one_current_card" ON "cards" USING btree ("candidate_id") WHERE status in ('pending', 'generated');--> statement-breakpoint
CREATE INDEX "cards_pending" ON "cards" USING btree ("requested_at") WHERE status = 'pending';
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
CREATE TABLE "batches" (
	"hub_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"shift" smallint NOT NULL,
	"centre_id" integer NOT NULL,
	"expected" integer NOT NULL,
	"received" integer DEFAULT 0 NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "batches_hub_id_batch_id_pk" PRIMARY KEY("hub_id","batch_id")
);
--> statement-breakpoint
CREATE TABLE "conflicts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"sheet_id" uuid NOT NULL,
	"sha256" text NOT NULL,
	"image_key" text NOT NULL,
	"hub_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"status" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	CONSTRAINT "conflict_once" UNIQUE("sheet_id","sha256")
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"candidate_id" uuid NOT NULL,
	"shift" smallint NOT NULL,
	"sha256" text NOT NULL,
	"image_key" text NOT NULL,
	"status" text NOT NULL,
	"answers" text,
	"problem" text,
	"hub_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"read_at" timestamp with time zone,
	CONSTRAINT "one_sheet_per_candidate_shift" UNIQUE("candidate_id","shift")
);
--> statement-breakpoint
CREATE TABLE "uploads" (
	"hub_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"seq" integer NOT NULL,
	"candidate_id" uuid NOT NULL,
	"shift" smallint NOT NULL,
	"sha256" text NOT NULL,
	"bytes" integer NOT NULL,
	"sheet_id" uuid NOT NULL,
	"outcome" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	CONSTRAINT "uploads_hub_id_batch_id_seq_pk" PRIMARY KEY("hub_id","batch_id","seq")
);
--> statement-breakpoint
CREATE INDEX "outbox_unpublished" ON "outbox" USING btree ("id") WHERE published_at is null;--> statement-breakpoint
CREATE INDEX "sheets_unread" ON "sheets" USING btree ("received_at") WHERE status = 'received';
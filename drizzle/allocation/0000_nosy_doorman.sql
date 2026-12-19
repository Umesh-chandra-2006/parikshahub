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
CREATE TABLE "assignments" (
	"run_id" uuid NOT NULL,
	"candidate_id" uuid NOT NULL,
	"centre_id" integer NOT NULL,
	"shift" smallint NOT NULL,
	"seat_no" integer NOT NULL,
	"fallback" boolean NOT NULL,
	CONSTRAINT "assignments_run_id_candidate_id_pk" PRIMARY KEY("run_id","candidate_id"),
	CONSTRAINT "one_candidate_per_seat" UNIQUE("run_id","centre_id","shift","seat_no"),
	CONSTRAINT "seat_positive" CHECK ("assignments"."seat_no" >= 1)
);
--> statement-breakpoint
CREATE TABLE "candidates" (
	"candidate_id" uuid PRIMARY KEY NOT NULL,
	"application_no" text,
	"applied_at" timestamp with time zone,
	"pref1" smallint,
	"pref2" smallint,
	"pref3" smallint,
	"needs_ground" boolean DEFAULT false NOT NULL,
	"needs_scribe" boolean DEFAULT false NOT NULL,
	"has_application" boolean DEFAULT false NOT NULL,
	"fee_settled" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "centres" (
	"id" integer PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"district" smallint NOT NULL,
	"capacity" integer NOT NULL,
	"ground_capacity" integer NOT NULL,
	"scribe" boolean NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	CONSTRAINT "centres_code_unique" UNIQUE("code"),
	CONSTRAINT "centre_capacity_sane" CHECK ("centres"."capacity" > 0 and "centres"."ground_capacity" between 0 and "centres"."capacity")
);
--> statement-breakpoint
CREATE TABLE "districts" (
	"id" smallint PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"x" real NOT NULL,
	"y" real NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"mode" text NOT NULL,
	"status" text NOT NULL,
	"compare_to" uuid,
	"requested_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"input_hash" text,
	"output_hash" text,
	"eligible" integer,
	"placed" integer,
	"unplaced" integer,
	"fallback" integer,
	"written" integer DEFAULT 0 NOT NULL,
	"matches" boolean,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "slots" (
	"run_id" uuid NOT NULL,
	"centre_id" integer NOT NULL,
	"shift" smallint NOT NULL,
	"capacity" integer NOT NULL,
	"ground_capacity" integer NOT NULL,
	"used" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "slots_run_id_centre_id_shift_pk" PRIMARY KEY("run_id","centre_id","shift"),
	CONSTRAINT "slot_not_overfilled" CHECK ("slots"."used" between 0 and "slots"."capacity")
);
--> statement-breakpoint
CREATE INDEX "outbox_unpublished" ON "outbox" USING btree ("id") WHERE published_at is null;--> statement-breakpoint
CREATE INDEX "candidates_eligible_order" ON "candidates" USING btree ("applied_at","application_no") WHERE has_application and fee_settled;--> statement-breakpoint
CREATE UNIQUE INDEX "one_published_run" ON "runs" USING btree ("status") WHERE status = 'published';
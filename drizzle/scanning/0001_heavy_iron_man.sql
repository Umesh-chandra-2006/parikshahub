CREATE TABLE "attendance" (
	"candidate_id" uuid NOT NULL,
	"shift" smallint NOT NULL,
	"seq" integer NOT NULL,
	"status" text NOT NULL,
	"centre_id" integer NOT NULL,
	"hub_id" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	CONSTRAINT "attendance_candidate_id_shift_seq_pk" PRIMARY KEY("candidate_id","shift","seq")
);
--> statement-breakpoint
CREATE INDEX "attendance_centre" ON "attendance" USING btree ("centre_id","shift");
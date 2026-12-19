CREATE TABLE "moves" (
	"move_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"candidate_id" uuid NOT NULL,
	"from_centre_id" integer NOT NULL,
	"to_centre_id" integer NOT NULL,
	"shift" smallint NOT NULL,
	"from_seat" integer NOT NULL,
	"to_seat" integer NOT NULL,
	"reason" text NOT NULL,
	"moved_at" timestamp with time zone NOT NULL,
	CONSTRAINT "moves_move_id_candidate_id_pk" PRIMARY KEY("move_id","candidate_id")
);

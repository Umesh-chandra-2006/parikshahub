CREATE TABLE "attendance" (
	"candidate_id" uuid NOT NULL,
	"shift" smallint NOT NULL,
	"seq" integer NOT NULL,
	"status" text NOT NULL,
	"centre_id" integer NOT NULL,
	CONSTRAINT "attendance_candidate_id_shift_pk" PRIMARY KEY("candidate_id","shift")
);

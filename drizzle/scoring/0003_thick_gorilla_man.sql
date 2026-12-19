CREATE TABLE "posts" (
	"department_id" text PRIMARY KEY NOT NULL,
	"posts" integer NOT NULL,
	"fill_order" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "selections" (
	"revision" integer NOT NULL,
	"department_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"application_no" text NOT NULL,
	"rank" integer NOT NULL,
	CONSTRAINT "selections_revision_candidate_id_pk" PRIMARY KEY("revision","candidate_id")
);
--> statement-breakpoint
ALTER TABLE "normalisations" DROP CONSTRAINT "normalisations_input_hash_unique";--> statement-breakpoint
ALTER TABLE "normalisations" ADD COLUMN "corrects" integer;--> statement-breakpoint
ALTER TABLE "normalisations" ADD COLUMN "correction_reason" text;--> statement-breakpoint
ALTER TABLE "normalisations" ADD CONSTRAINT "normalisation_inputs_once" UNIQUE NULLS NOT DISTINCT("input_hash","corrects");
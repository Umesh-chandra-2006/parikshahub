CREATE TABLE "selection_rounds" (
	"revision" integer NOT NULL,
	"department_id" text NOT NULL,
	"norm_version" integer NOT NULL,
	"announce_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"selected" integer NOT NULL,
	CONSTRAINT "selection_rounds_revision_department_id_pk" PRIMARY KEY("revision","department_id")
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
CREATE INDEX "selections_candidate" ON "selections" USING btree ("candidate_id");
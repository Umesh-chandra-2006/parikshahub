CREATE TABLE "objection_decisions" (
	"id" serial PRIMARY KEY NOT NULL,
	"shift" smallint NOT NULL,
	"question" smallint NOT NULL,
	"upheld" boolean NOT NULL,
	"reason" text NOT NULL,
	"decided_by" text NOT NULL,
	"decided_at" timestamp with time zone NOT NULL,
	"objections" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "objections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"group_id" uuid NOT NULL,
	"candidate_id" uuid NOT NULL,
	"shift" smallint NOT NULL,
	"question" smallint NOT NULL,
	"key_version" integer NOT NULL,
	"status" text NOT NULL,
	"filed_at" timestamp with time zone NOT NULL,
	"decision_id" integer,
	CONSTRAINT "one_objection_per_question" UNIQUE("candidate_id","shift","question")
);
--> statement-breakpoint
CREATE INDEX "objections_question" ON "objections" USING btree ("shift","question","status");--> statement-breakpoint
CREATE INDEX "objections_group" ON "objections" USING btree ("group_id");
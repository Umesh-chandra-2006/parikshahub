CREATE TABLE "objection_fees" (
	"group_id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"amount_paise" integer NOT NULL,
	"objection_ids" jsonb NOT NULL,
	"status" text NOT NULL,
	"payment_id" text,
	"paid_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "refunds" (
	"objection_id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"amount_paise" integer NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"gateway_refund_id" text,
	"requested_at" timestamp with time zone NOT NULL,
	"done_at" timestamp with time zone
);

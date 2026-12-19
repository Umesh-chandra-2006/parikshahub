ALTER TABLE "sheets" ADD COLUMN "review_claimed_by" text;--> statement-breakpoint
ALTER TABLE "sheets" ADD COLUMN "review_claimed_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sheets" ADD COLUMN "reviewed_by" text;--> statement-breakpoint
ALTER TABLE "sheets" ADD COLUMN "reviewed_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "sheets_review" ON "sheets" USING btree ("received_at") WHERE status = 'needs_review';
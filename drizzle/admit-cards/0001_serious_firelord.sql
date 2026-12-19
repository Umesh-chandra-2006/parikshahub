ALTER TABLE "cards" ADD COLUMN "queue_seq" bigserial NOT NULL;--> statement-breakpoint
CREATE INDEX "cards_queue" ON "cards" USING btree ("priority","queue_seq") WHERE status = 'pending';
CREATE SEQUENCE "public"."queue_outbox_ordering_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
ALTER TABLE "queue_outbox" ADD COLUMN "orderingKey" varchar(128);--> statement-breakpoint
ALTER TABLE "queue_outbox" ADD COLUMN "orderingSequence" bigint;--> statement-breakpoint
ALTER TABLE "queue_outbox" ADD COLUMN "orderingSubject" text;--> statement-breakpoint
CREATE INDEX "IDX_QUEUE_OUTBOX_ORDERING_KEY" ON "queue_outbox" USING btree ("orderingKey","orderingSequence") WHERE "queue_outbox"."orderingKey" is not null;
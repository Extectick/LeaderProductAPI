ALTER TABLE "FeedbackEventRecipient"
  ADD COLUMN "socketAt" TIMESTAMP(3),
  ADD COLUMN "deliveredAt" TIMESTAMP(3),
  ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "dueAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "sentTokenHashes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

CREATE INDEX "FeedbackEventRecipient_deliveredAt_dueAt_eventId_idx"
  ON "FeedbackEventRecipient" ("deliveredAt", "dueAt", "eventId");

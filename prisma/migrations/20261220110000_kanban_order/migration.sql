ALTER TABLE "FeedbackTicket"
  ADD COLUMN "kanbanPosition" INTEGER,
  ADD COLUMN "kanbanOrderId" UUID,
  ADD COLUMN "kanbanUpdatedAt" TIMESTAMP(3),
  ADD COLUMN "adminComment" TEXT;

ALTER TABLE "KanbanCardHistory"
  ADD COLUMN "previousOrderId" UUID,
  ADD COLUMN "tracksPosition" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "previousBeforeId" INTEGER,
  ADD COLUMN "nextBeforeId" INTEGER;

-- Preserve the board order visible at deployment without changing chat timestamps.
WITH ranked AS (
  SELECT id, row_number() OVER (PARTITION BY status ORDER BY "updatedAt" DESC, id DESC) AS position
  FROM "FeedbackTicket" WHERE "kanbanTrashedAt" IS NULL
)
UPDATE "FeedbackTicket" t SET "kanbanPosition" = ranked.position
FROM ranked WHERE t.id = ranked.id;

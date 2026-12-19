ALTER TABLE "FeedbackTicket" ADD COLUMN "kanbanTrashedAt" TIMESTAMP(3), ADD COLUMN "kanbanHistoryEpoch" UUID;

CREATE TABLE "KanbanCardHistory" (
    "id" UUID NOT NULL,
    "ticketId" INTEGER NOT NULL,
    "actorId" INTEGER NOT NULL,
    "epoch" UUID NOT NULL,
    "previousTrashed" BOOLEAN NOT NULL,
    "nextTrashed" BOOLEAN NOT NULL,
    "previousStatus" "FeedbackStatus" NOT NULL,
    "previousAssigneeId" INTEGER,
    "nextStatus" "FeedbackStatus" NOT NULL,
    "nextAssigneeId" INTEGER,
    "undone" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "KanbanCardHistory_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "KanbanCardHistory_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "FeedbackTicket"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "KanbanCardHistory_ticketId_idx" ON "KanbanCardHistory"("ticketId");

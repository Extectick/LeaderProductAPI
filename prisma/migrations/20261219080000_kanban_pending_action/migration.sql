CREATE TABLE "KanbanPendingAction" (
    "requestId" UUID PRIMARY KEY,
    "ticketId" INTEGER NOT NULL,
    "actorId" INTEGER NOT NULL,
    "action" TEXT NOT NULL CHECK ("action" IN ('delete', 'complete')),
    "version" TIMESTAMP(3) NOT NULL,
    "executeAt" TIMESTAMP(3) NOT NULL,
    "outcome" TEXT
);
CREATE INDEX "KanbanPendingAction_outcome_executeAt_idx" ON "KanbanPendingAction"("outcome", "executeAt");
CREATE INDEX "KanbanPendingAction_actorId_outcome_idx" ON "KanbanPendingAction"("actorId", "outcome");

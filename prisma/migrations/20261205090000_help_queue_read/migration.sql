CREATE TABLE "HelpQueueRead" (
    "userId" INTEGER NOT NULL,
    "ticketId" INTEGER NOT NULL,
    "lastReadSequence" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "HelpQueueRead_pkey" PRIMARY KEY ("userId", "ticketId"),
    CONSTRAINT "HelpQueueRead_lastReadSequence_check" CHECK ("lastReadSequence" >= 0),
    CONSTRAINT "HelpQueueRead_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "HelpQueueRead_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "HelpTicket"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "HelpQueueRead_ticketId_idx" ON "HelpQueueRead"("ticketId");

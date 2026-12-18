CREATE TABLE "KanbanTask" (
    "id" SERIAL NOT NULL,
    "requestId" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "columnKey" TEXT NOT NULL DEFAULT 'new',
    "assigneeId" INTEGER,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "KanbanTask_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "KanbanTask_assigneeId_fkey" FOREIGN KEY ("assigneeId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "KanbanTask_requestId_key" ON "KanbanTask"("requestId");

CREATE INDEX "KanbanTask_columnKey_createdAt_idx" ON "KanbanTask"("columnKey", "createdAt");

INSERT INTO "Service" ("key", "name", "kind", "route", "icon", "description", "defaultVisible", "defaultEnabled", "updatedAt")
VALUES ('kanban', 'Канбан', 'CLOUD', '/services/kanban', 'albums-outline', 'Общая доска задач команды.', false, false, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

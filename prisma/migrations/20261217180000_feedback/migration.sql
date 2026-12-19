-- CreateEnum
CREATE TYPE "FeedbackStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'NEEDS_INFO', 'PLANNED', 'CLOSED');

-- CreateEnum
CREATE TYPE "FeedbackAuthorRole" AS ENUM ('OWNER', 'IT', 'SYSTEM');

-- CreateEnum
CREATE TYPE "FeedbackEventType" AS ENUM ('CREATED', 'MESSAGE', 'CLAIMED', 'STATUS_CHANGED', 'CLOSED', 'REOPENED');

-- CreateEnum
CREATE TYPE "FeedbackCategory" AS ENUM ('BUG', 'SUGGESTION');

-- CreateTable
CREATE TABLE "FeedbackTicket" (
    "id" SERIAL NOT NULL,
    "ownerId" INTEGER NOT NULL,
    "assigneeId" INTEGER,
    "clientTicketId" TEXT NOT NULL,
    "category" "FeedbackCategory" NOT NULL,
    "subject" TEXT NOT NULL,
    "appVersion" TEXT,
    "otaVersion" TEXT,
    "platform" TEXT,
    "status" "FeedbackStatus" NOT NULL DEFAULT 'OPEN',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FeedbackTicket_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FeedbackMessage" (
    "id" SERIAL NOT NULL,
    "ticketId" INTEGER NOT NULL,
    "authorId" INTEGER NOT NULL,
    "authorRole" "FeedbackAuthorRole" NOT NULL,
    "clientMessageId" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FeedbackMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FeedbackAttachment" (
    "id" TEXT NOT NULL,
    "ownerId" INTEGER NOT NULL,
    "messageId" INTEGER,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "bytes" BYTEA NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FeedbackAttachment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FeedbackEvent" (
    "id" SERIAL NOT NULL,
    "ticketId" INTEGER NOT NULL,
    "actorId" INTEGER NOT NULL,
    "type" "FeedbackEventType" NOT NULL,
    "messageId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FeedbackEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FeedbackRead" (
    "ticketId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "lastMessageId" INTEGER NOT NULL,

    CONSTRAINT "FeedbackRead_pkey" PRIMARY KEY ("ticketId","userId")
);

-- CreateTable
CREATE TABLE "FeedbackEventRecipient" (
    "id" SERIAL NOT NULL,
    "eventId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,

    CONSTRAINT "FeedbackEventRecipient_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FeedbackTicket_ownerId_updatedAt_id_idx" ON "FeedbackTicket"("ownerId", "updatedAt", "id");
CREATE INDEX "FeedbackTicket_updatedAt_id_idx" ON "FeedbackTicket"("updatedAt", "id");

-- CreateIndex
CREATE INDEX "FeedbackTicket_assigneeId_idx" ON "FeedbackTicket"("assigneeId");

-- CreateIndex
CREATE UNIQUE INDEX "FeedbackTicket_ownerId_clientTicketId_key" ON "FeedbackTicket"("ownerId", "clientTicketId");

-- CreateIndex
CREATE INDEX "FeedbackMessage_ticketId_id_idx" ON "FeedbackMessage"("ticketId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "FeedbackMessage_ticketId_authorId_clientMessageId_key" ON "FeedbackMessage"("ticketId", "authorId", "clientMessageId");

-- CreateIndex
CREATE INDEX "FeedbackAttachment_ownerId_messageId_idx" ON "FeedbackAttachment"("ownerId", "messageId");

-- CreateIndex
CREATE INDEX "FeedbackAttachment_messageId_position_idx" ON "FeedbackAttachment"("messageId", "position");

-- CreateIndex
CREATE INDEX "FeedbackEvent_ticketId_id_idx" ON "FeedbackEvent"("ticketId", "id");

-- CreateIndex
CREATE INDEX "FeedbackEventRecipient_userId_eventId_idx" ON "FeedbackEventRecipient"("userId", "eventId");

-- CreateIndex
CREATE UNIQUE INDEX "FeedbackEventRecipient_eventId_userId_key" ON "FeedbackEventRecipient"("eventId", "userId");

-- AddForeignKey
ALTER TABLE "FeedbackTicket" ADD CONSTRAINT "FeedbackTicket_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeedbackTicket" ADD CONSTRAINT "FeedbackTicket_assigneeId_fkey" FOREIGN KEY ("assigneeId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeedbackMessage" ADD CONSTRAINT "FeedbackMessage_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "FeedbackTicket"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeedbackMessage" ADD CONSTRAINT "FeedbackMessage_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeedbackAttachment" ADD CONSTRAINT "FeedbackAttachment_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeedbackAttachment" ADD CONSTRAINT "FeedbackAttachment_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "FeedbackMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeedbackEvent" ADD CONSTRAINT "FeedbackEvent_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "FeedbackTicket"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeedbackEvent" ADD CONSTRAINT "FeedbackEvent_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeedbackEvent" ADD CONSTRAINT "FeedbackEvent_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "FeedbackMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeedbackRead" ADD CONSTRAINT "FeedbackRead_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "FeedbackTicket"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeedbackRead" ADD CONSTRAINT "FeedbackRead_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeedbackEventRecipient" ADD CONSTRAINT "FeedbackEventRecipient_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "FeedbackEvent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeedbackEventRecipient" ADD CONSTRAINT "FeedbackEventRecipient_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

INSERT INTO "Permission" ("name", "displayName", "description", "groupId")
VALUES ('manage_feedback', 'Управление обратной связью', 'Очередь обратной связи и обработка обращений.',
        (SELECT "id" FROM "PermissionGroup" WHERE "key" = 'admin'))
ON CONFLICT ("name") DO NOTHING;

INSERT INTO "RolePermissions" ("roleId", "permissionId")
SELECT r.id, feedback.id
FROM "Role" r
CROSS JOIN "Permission" feedback
WHERE feedback.name = 'manage_feedback'
  AND (r.name IN ('admin', 'administrator') OR EXISTS (
    SELECT 1 FROM "RolePermissions" rp JOIN "Permission" p ON p.id = rp."permissionId"
    WHERE rp."roleId" = r.id AND p.name = 'manage_help'
  ))
ON CONFLICT DO NOTHING;

INSERT INTO "Service" ("key","name","kind","route","icon","description","gradientStart","gradientEnd","isActive","defaultVisible","defaultEnabled","createdAt","updatedAt")
VALUES ('feedback','Пожелания и ошибки','CLOUD','/services/feedback','chatbubbles-outline',
        'Сообщите об ошибке или предложите улучшение.','#4338CA','#6366F1',true,true,true,NOW(),NOW())
ON CONFLICT ("key") DO NOTHING;

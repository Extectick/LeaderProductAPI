import type { FeedbackStatus, Prisma } from '@prisma/client';

/** Call while holding the shared board-order transaction lock. */
export async function columnCardIds(db: Prisma.TransactionClient, status: FeedbackStatus) {
  const rows = await db.$queryRaw<{ id: number }[]>`
    SELECT t.id FROM "FeedbackTicket" t
    WHERE t.status = ${status}::"FeedbackStatus" AND t."kanbanTrashedAt" IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM "KanbanHiddenTicket" h
        WHERE h."ticketId" = t.id AND h."ticketUpdatedAt" = t."updatedAt"
      )
    ORDER BY t."kanbanPosition" ASC NULLS FIRST, t.id DESC
  `;
  return rows.map(row => row.id);
}

export function nextCardId(ids: number[], id: number) {
  const index = ids.indexOf(id);
  return index < 0 ? null : ids[index + 1] ?? null;
}

export async function setColumnOrder(db: Prisma.TransactionClient, ids: number[]) {
  await db.$executeRaw`
    UPDATE "FeedbackTicket" t SET "kanbanPosition" = x.position::integer
    FROM unnest(${ids}::int[]) WITH ORDINALITY AS x(id, position)
    WHERE t.id = x.id AND t."kanbanPosition" IS DISTINCT FROM x.position::integer
  `;
}

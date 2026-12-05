import { Prisma } from '@prisma/client';

type QueueReader = { userId: number; canManage: boolean };
type ReadTicket = {
  id: number;
  ownerId: number;
  members: ReadonlyArray<{ userId: number; lastReadSequence: number }>;
};

/** Callers supply only tickets already authorized for this reader. */
export async function helpQueueReadPositions(db: Prisma.TransactionClient, actor: QueueReader, tickets: readonly ReadTicket[]) {
  const ids = actor.canManage ? tickets.filter(ticket => ticket.ownerId !== actor.userId).map(ticket => ticket.id) : [];
  if (!ids.length) return new Map<number, number>();
  const rows = await db.$queryRaw<{ ticketId: number; lastReadSequence: number }[]>(Prisma.sql`
    SELECT "ticketId","lastReadSequence" FROM "HelpQueueRead"
    WHERE "userId"=${actor.userId} AND "ticketId" IN (${Prisma.join(ids)})`);
  return new Map(rows.map(row => [row.ticketId, row.lastReadSequence]));
}

export function effectiveHelpReadSequence(ticket: ReadTicket, userId: number, queuePositions: ReadonlyMap<number, number>) {
  return Math.max(ticket.members.find(member => member.userId === userId)?.lastReadSequence ?? 0,
    queuePositions.get(ticket.id) ?? 0);
}

/** Private previews never modify the shared HelpMember receipt. */
export async function saveHelpQueueReadSequence(db: Prisma.TransactionClient, ticketId: number, userId: number, sequence: number) {
  if (sequence === 0) return;
  await db.$executeRaw`
    INSERT INTO "HelpQueueRead" ("userId","ticketId","lastReadSequence") VALUES (${userId},${ticketId},${sequence})
    ON CONFLICT ("userId","ticketId") DO UPDATE SET "lastReadSequence" = EXCLUDED."lastReadSequence"
    WHERE "HelpQueueRead"."lastReadSequence" < EXCLUDED."lastReadSequence"`;
}

import prisma from '../../prisma/client';
import { resolveServiceAccessForUser } from '../../services/serviceAccess';
import {
  applyFeedbackChange, canChangeBoardTicket, feedbackActor, FeedbackError, transaction, visibleTicket,
} from '../feedback/feedback.service';
import { notifyKanbanChanged } from './socket';

type Action = 'delete' | 'complete';
type Pending = { requestId: string; ticketId: number; actorId: number; action: Action; version: Date; outcome: string | null; remainingMs: number };

const unavailable = () => new FeedbackError(409, 'KANBAN_ACTION_CONFLICT', 'Действие уже завершено или обращение изменилось');
const forbidden = () => new FeedbackError(403, 'FEEDBACK_FORBIDDEN', 'Нет доступа к действию');
const remaining = 'GREATEST(0, CEIL(EXTRACT(EPOCH FROM ("executeAt" - clock_timestamp())) * 1000))::integer';

export async function listKanbanPending(actorId: number) {
  return prisma.$queryRawUnsafe<Pick<Pending, 'requestId' | 'ticketId' | 'action' | 'remainingMs'>[]>(
    `SELECT "requestId", "ticketId", "action", ${remaining} AS "remainingMs" FROM "KanbanPendingAction"
    WHERE "actorId" = $1 AND "outcome" IS NULL AND "executeAt" > clock_timestamp()
    AND EXISTS (SELECT 1 FROM "FeedbackTicket" t WHERE t.id = "ticketId" AND t."updatedAt" = "version")
    ORDER BY "executeAt"`, actorId,
  );
}

export async function scheduleKanbanAction(actor: Awaited<ReturnType<typeof feedbackActor>>, ticketId: number, input: {
  requestId: string; action: Action; updatedAt: Date;
}) {
  const result = await transaction(181936, ticketId, async db => {
    const [prior] = await db.$queryRawUnsafe<Pending[]>(
      `SELECT *, ${remaining} AS "remainingMs" FROM "KanbanPendingAction" WHERE "requestId" = $1::uuid`, input.requestId,
    );
    if (prior) {
      if (prior.actorId !== actor.userId || prior.ticketId !== ticketId || prior.action !== input.action ||
          prior.version.getTime() !== input.updatedAt.getTime() || prior.outcome) throw unavailable();
      return { requestId: prior.requestId, remainingMs: prior.remainingMs };
    }
    const ticket = await visibleTicket(db, actor, ticketId);
    if (!canChangeBoardTicket(actor, ticket)) throw forbidden();
    if (ticket.updatedAt.getTime() !== input.updatedAt.getTime() ||
        (input.action === 'complete' && ticket.status === 'CLOSED')) throw unavailable();
    const [active] = await db.$queryRaw<{ requestId: string }[]>`
      SELECT "requestId" FROM "KanbanPendingAction" WHERE "ticketId" = ${ticketId} AND "outcome" IS NULL LIMIT 1`;
    if (active) throw unavailable();
    const [created] = await db.$queryRawUnsafe<{ requestId: string; remainingMs: number }[]>(
      `INSERT INTO "KanbanPendingAction" ("requestId", "ticketId", "actorId", "action", "version", "executeAt")
       VALUES ($1::uuid, $2, $3, $4, $5, clock_timestamp() + interval '10 seconds')
       ON CONFLICT ("requestId") DO NOTHING RETURNING "requestId", ${remaining} AS "remainingMs"`,
      input.requestId, ticketId, actor.userId, input.action, input.updatedAt,
    );
    if (!created) throw unavailable();
    return created;
  });
  return { ok: true, ...result };
}

export async function undoKanbanAction(actorId: number, requestId: string) {
  const [row] = await prisma.$queryRaw<{ outcome: string }[]>`
    UPDATE "KanbanPendingAction" SET "outcome" = 'undone'
    WHERE "requestId" = ${requestId}::uuid AND "actorId" = ${actorId}
    AND ("outcome" = 'undone' OR ("outcome" IS NULL AND "executeAt" > clock_timestamp()))
    RETURNING "outcome"`;
  if (!row) throw unavailable();
  notifyKanbanChanged();
}

export async function processPendingKanbanActions() {
  const due = await prisma.$queryRaw<Pick<Pending, 'ticketId' | 'actorId' | 'requestId'>[]>`
    SELECT "requestId", "ticketId", "actorId" FROM "KanbanPendingAction"
    WHERE "outcome" IS NULL AND ("executeAt" <= clock_timestamp() OR NOT EXISTS (
      SELECT 1 FROM "FeedbackTicket" t WHERE t.id = "ticketId" AND t."updatedAt" = "version"
    )) ORDER BY "executeAt" LIMIT 25`;
  for (const item of due) {
    await transaction(181936, item.ticketId, async db => {
      const [row] = await db.$queryRaw<(Pending & { due: boolean })[]>`
        SELECT *, "executeAt" <= clock_timestamp() AS due FROM "KanbanPendingAction" WHERE "requestId" = ${item.requestId}::uuid AND "outcome" IS NULL FOR UPDATE`;
      if (!row) return;
      const ticket = await db.feedbackTicket.findUnique({ where: { id: row.ticketId } });
      const current = ticket && ticket.updatedAt.getTime() === row.version.getTime();
      if (current && !row.due) return;
      const access = await resolveServiceAccessForUser(item.actorId, 'kanban');
      const actor = access?.visible && access.enabled ? await feedbackActor(item.actorId).catch(error => {
        if (error instanceof FeedbackError) return null;
        throw error;
      }) : null;
      const allowed = actor && current && canChangeBoardTicket(actor, ticket)
        && (row.action !== 'complete' || ticket.status !== 'CLOSED');
      if (allowed) {
        if (row.action === 'delete') await db.feedbackTicket.delete({ where: { id: row.ticketId } });
        else await applyFeedbackChange(db, actor, row.ticketId, { type: 'board', status: 'CLOSED', updatedAt: row.version });
      }
      await db.$executeRaw`UPDATE "KanbanPendingAction" SET "outcome" = ${allowed ? 'applied' : 'cancelled'}
        WHERE "requestId" = ${row.requestId}::uuid`;
    });
  }
}

let timer: NodeJS.Timeout | undefined;

export function startPendingKanbanActions() {
  if (timer || process.env.NODE_ENV !== 'development' || process.env.FEEDBACK_ENABLED !== 'true') return;
  const run = () => {
    void processPendingKanbanActions().catch(error => {
      console.warn('[kanban] pending action processing failed', { code: error?.code });
    }).finally(() => { timer = setTimeout(run, 1000).unref(); });
  };
  timer = setTimeout(run, 1000).unref();
}

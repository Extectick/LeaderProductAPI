import prisma from '../../prisma/client';
import { resolveServiceAccessForUser } from '../../services/serviceAccess';
import {
  boardVersion, canChangeBoardTicket, feedbackActor, FeedbackError, transaction, visibleTicket,
} from '../feedback/feedback.service';
import { notifyKanbanChanged } from './socket';
import { moveKanbanCard, trashKanbanCard, type Mutation } from './workspace';

type Action = 'delete' | 'complete';
type Mode = 'untilNextAction';
type Pending = { requestId: string; ticketId: number; actorId: number; action: Action; version: Date; outcome: string | null; remainingMs: number | null; mode: Mode | null };

const unavailable = () => new FeedbackError(409, 'KANBAN_ACTION_CONFLICT', 'Действие уже завершено или обращение изменилось');
const forbidden = () => new FeedbackError(403, 'FEEDBACK_FORBIDDEN', 'Нет доступа к действию');
// Infinite execution time marks actions that require explicit confirmation.
const indefinite = `"executeAt" = 'infinity'::timestamp`;
const remaining = `CASE WHEN ${indefinite} THEN NULL ELSE LEAST(10000, GREATEST(0, CEIL(EXTRACT(EPOCH FROM ("executeAt" - clock_timestamp())) * 1000)))::integer END`;
const timing = `${remaining} AS "remainingMs", CASE WHEN ${indefinite} THEN 'untilNextAction' END AS "mode"`;

export async function listKanbanPending(actorId: number, includeIndefinite = false) {
  return prisma.$queryRawUnsafe<Pick<Pending, 'requestId' | 'ticketId' | 'action' | 'remainingMs' | 'mode'>[]>(
    `SELECT "requestId", "ticketId", "action", ${timing} FROM "KanbanPendingAction"
    WHERE "actorId" = $1 AND "outcome" IS NULL AND ($2 OR NOT (${indefinite}))
    AND EXISTS (SELECT 1 FROM "FeedbackTicket" t WHERE t.id = "ticketId" AND GREATEST(t."updatedAt", t."kanbanUpdatedAt") = "version")
    ORDER BY "executeAt", "requestId"`, actorId, includeIndefinite,
  );
}

export async function scheduleKanbanAction(actor: Awaited<ReturnType<typeof feedbackActor>>, ticketId: number, input: {
  requestId: string; action: Action; updatedAt: Date; mode?: Mode;
}) {
  const result = await transaction(181936, ticketId, async db => {
    const [prior] = await db.$queryRawUnsafe<Pending[]>(
      `SELECT "requestId", "ticketId", "actorId", "action", "version", "outcome", ${timing} FROM "KanbanPendingAction" WHERE "requestId" = $1::uuid`, input.requestId,
    );
    if (prior) {
      if (prior.actorId !== actor.userId || prior.ticketId !== ticketId || prior.action !== input.action ||
          prior.mode !== (input.mode ?? null) || prior.version.getTime() !== input.updatedAt.getTime() || prior.outcome) throw unavailable();
      return { requestId: prior.requestId, remainingMs: prior.remainingMs, mode: prior.mode };
    }
    const ticket = await visibleTicket(db, actor, ticketId);
    if (!canChangeBoardTicket(actor, ticket)) throw forbidden();
    if (boardVersion(ticket).getTime() !== input.updatedAt.getTime() ||
        (input.action === 'complete' && ticket.status === 'CLOSED')) throw unavailable();
    const [active] = await db.$queryRaw<{ requestId: string }[]>`
      SELECT "requestId" FROM "KanbanPendingAction" WHERE "ticketId" = ${ticketId} AND "outcome" IS NULL
      AND ("executeAt" <> 'infinity'::timestamp OR "actorId" = ${actor.userId})
      AND "version" = ${boardVersion(ticket)} LIMIT 1`;
    if (active) throw unavailable();
    const [created] = await db.$queryRawUnsafe<Pick<Pending, 'requestId' | 'remainingMs' | 'mode'>[]>(
      `INSERT INTO "KanbanPendingAction" ("requestId", "ticketId", "actorId", "action", "version", "executeAt")
       VALUES ($1::uuid, $2, $3, $4, $5, CASE WHEN $6 THEN 'infinity'::timestamp ELSE clock_timestamp() + interval '10 seconds' END)
       ON CONFLICT ("requestId") DO NOTHING RETURNING "requestId", ${timing}`,
      input.requestId, ticketId, actor.userId, input.action, input.updatedAt, input.mode !== undefined,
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
      SELECT 1 FROM "FeedbackTicket" t WHERE t.id = "ticketId" AND GREATEST(t."updatedAt", t."kanbanUpdatedAt") = "version"
    )) ORDER BY "executeAt" LIMIT 25`;
  for (const item of due) await settleKanbanAction(item);
}

export async function commitKanbanAction(actorId: number, requestId: string) {
  const [item] = await prisma.$queryRaw<Pick<Pending, 'ticketId' | 'actorId' | 'requestId'>[]>`
    SELECT "ticketId", "actorId", "requestId" FROM "KanbanPendingAction"
    WHERE "requestId" = ${requestId}::uuid AND "actorId" = ${actorId}
      AND "executeAt" = 'infinity'::timestamp`;
  const result = item && await settleKanbanAction(item, true);
  if (result?.outcome !== 'applied') throw unavailable();
  return result.change;
}

async function settleKanbanAction(item: Pick<Pending, 'ticketId' | 'actorId' | 'requestId'>, explicit = false) {
  return transaction(181936, item.ticketId, async db => {
    const [row] = await db.$queryRaw<(Pick<Pending, 'action' | 'version' | 'outcome'> & { due: boolean })[]>`
      SELECT "action", "version", "outcome", "executeAt" <= clock_timestamp() AS due
      FROM "KanbanPendingAction" WHERE "requestId" = ${item.requestId}::uuid FOR UPDATE`;
    if (!row || row.outcome) return { outcome: row?.outcome };
    const ticket = await db.feedbackTicket.findUnique({ where: { id: item.ticketId } });
    const current = ticket && !ticket.kanbanTrashedAt && boardVersion(ticket).getTime() === row.version.getTime();
    if (current && !row.due && !explicit) return;
    const access = current && await resolveServiceAccessForUser(item.actorId, 'kanban');
    const actor = access && access.visible && access.enabled ? await feedbackActor(item.actorId).catch(error => {
      if (error instanceof FeedbackError) return null;
      throw error;
    }) : null;
    const allowed = actor && current && canChangeBoardTicket(actor, ticket)
      && (row.action !== 'complete' || ticket.status !== 'CLOSED');
    let change: Mutation | undefined;
    if (allowed) {
      if (row.action === 'delete') change = await trashKanbanCard(db, actor, item.ticketId, true, row.version);
      else change = await moveKanbanCard(db, actor, item.ticketId, 'CLOSED', row.version);
    }
    const outcome = allowed ? 'applied' : 'cancelled';
    await db.$executeRaw`UPDATE "KanbanPendingAction" SET "outcome" = ${outcome}
      WHERE "requestId" = ${item.requestId}::uuid`;
    return { outcome, change };
  });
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

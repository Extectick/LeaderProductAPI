import { randomUUID } from 'node:crypto';
import type { FeedbackStatus, FeedbackTicket, Prisma } from '@prisma/client';
import prisma from '../../prisma/client';
import {
  applyFeedbackChange, canChangeBoardTicket, canUseKanban, displayName, feedbackActor, FeedbackError, nameSelect,
  transaction, updateCardState, visibleTicket,
} from '../feedback/feedback.service';

type Actor = Awaited<ReturnType<typeof feedbackActor>>;
type State = Pick<FeedbackTicket, 'status' | 'assigneeId'> & { trashed: boolean };
export type Mutation = State & { updatedAt: Date; previousStatus?: FeedbackStatus; historyId?: string; subject?: string };

export const changed = () => new FeedbackError(409, 'FEEDBACK_CONFLICT', 'Обращение уже изменилось. Попробуйте ещё раз');
const forbidden = () => new FeedbackError(403, 'FEEDBACK_FORBIDDEN', 'Нет доступа к действию');
const sameState = (a: State, b: State) => a.assigneeId === b.assigneeId && a.status === b.status && a.trashed === b.trashed;
const state = (ticket: FeedbackTicket): State => ({
  status: ticket.status, assigneeId: ticket.assigneeId, trashed: ticket.kanbanTrashedAt !== null,
});

export async function listKanbanAssignees() {
  const grants = await prisma.serviceUserAccess.findMany({
    where: { service: { key: 'kanban' }, visible: true, enabled: true },
    select: { user: { select: { id: true, ...nameSelect, avatarUrl: true } } },
  });
  const withAccess = await Promise.all(grants.map(async ({ user }) => (await canUseKanban(user.id)) ? user : null));
  return withAccess.flatMap(user => user ? [{ id: user.id, name: displayName(user), avatarUrl: user.avatarUrl }] : [])
    .sort((a, b) => a.name.localeCompare(b.name, 'ru') || a.id - b.id);
}

async function checkAssignee(id: number | null) {
  if (id !== null && !await canUseKanban(id)) {
    throw new FeedbackError(409, 'KANBAN_ASSIGNEE_UNAVAILABLE', 'Исполнитель не имеет доступа к доске');
  }
}

export async function cardMutationDto(change: Mutation) {
  const assignee = change.assigneeId === null ? null : await prisma.user.findUnique({
    where: { id: change.assigneeId }, select: nameSelect,
  });
  return { ...change, assigneeName: assignee ? displayName(assignee) : null };
}

async function recordHistory(db: Prisma.TransactionClient, actor: Actor, before: FeedbackTicket, after: Mutation, id: string = randomUUID()) {
  const subjectChanged = after.subject !== undefined && after.subject !== before.subject;
  if (sameState(state(before), after) && !subjectChanged) return after;
  const prior = before.kanbanHistoryEpoch && await db.kanbanCardHistory.findFirst({
    where: { ticketId: before.id, epoch: before.kanbanHistoryEpoch, actorId: actor.userId },
    select: { epoch: true },
  });
  const epoch = prior ? prior.epoch : randomUUID();
  await db.feedbackTicket.update({
    where: { id: before.id }, data: { kanbanHistoryEpoch: epoch, updatedAt: after.updatedAt },
  });
  await db.kanbanCardHistory.create({
    data: {
      id, ticketId: before.id, actorId: actor.userId, epoch,
      previousTrashed: before.kanbanTrashedAt !== null, nextTrashed: after.trashed,
      previousStatus: before.status, previousAssigneeId: before.assigneeId,
      nextStatus: after.status, nextAssigneeId: after.assigneeId,
      previousSubject: subjectChanged ? before.subject : null,
      nextSubject: subjectChanged ? after.subject : null,
    },
  });
  return { ...after, historyId: id };
}

export async function moveKanbanCard(
  db: Prisma.TransactionClient, actor: Actor, id: number, status: FeedbackStatus, updatedAt: Date, historyId?: string,
) {
  const before = await visibleTicket(db, actor, id);
  const after = await applyFeedbackChange(db, actor, id, { type: 'board', status, updatedAt });
  if (!after) throw changed();
  return recordHistory(db, actor, before, { ...after, trashed: false }, historyId);
}

export async function assignKanbanCard(actor: Actor, id: number, assigneeId: number | null, updatedAt: Date) {
  return transaction(181936, id, async db => {
    const ticket = await visibleTicket(db, actor, id);
    if (ticket.updatedAt.getTime() !== updatedAt.getTime()) throw changed();
    if (!canChangeBoardTicket(actor, ticket)) throw forbidden();
    if (ticket.assigneeId === assigneeId) {
      return { assigneeId, status: ticket.status, updatedAt: ticket.updatedAt, trashed: false };
    }
    await checkAssignee(assigneeId);
    const status = ticket.status === 'CLOSED' ? 'CLOSED' : assigneeId === null ? 'OPEN'
      : ticket.status === 'OPEN' ? 'IN_PROGRESS' : ticket.status;
    const change = await updateCardState(db, actor, ticket, { status, assigneeId });
    return recordHistory(db, actor, ticket, { ...change, trashed: false });
  });
}

async function updateSubject(db: Prisma.TransactionClient, ticket: FeedbackTicket, subject: string) {
  const updated = await db.feedbackTicket.update({
    where: { id: ticket.id },
    data: { subject, updatedAt: new Date(Math.max(Date.now(), ticket.updatedAt.getTime() + 1)) },
  });
  return { ...state(updated), subject: updated.subject, updatedAt: updated.updatedAt };
}

export async function renameKanbanCard(actor: Actor, id: number, subject: string, updatedAt: Date) {
  return transaction(181936, id, async db => {
    const ticket = await visibleTicket(db, actor, id);
    if (!canChangeBoardTicket(actor, ticket)) throw forbidden();
    if (ticket.updatedAt.getTime() !== updatedAt.getTime()) throw changed();
    if (ticket.subject === subject) return { ...state(ticket), subject, updatedAt: ticket.updatedAt };
    return recordHistory(db, actor, ticket, await updateSubject(db, ticket, subject));
  });
}

async function updateTrashState(db: Prisma.TransactionClient, ticket: FeedbackTicket, trashed: boolean) {
  const updated = await db.feedbackTicket.update({
    where: { id: ticket.id },
    data: {
      kanbanTrashedAt: trashed ? new Date() : null,
      updatedAt: new Date(Math.max(Date.now(), ticket.updatedAt.getTime() + 1)),
    },
  });
  return { ...state(updated), updatedAt: updated.updatedAt };
}

export async function trashKanbanCard(
  db: Prisma.TransactionClient, actor: Actor, id: number, trashed: boolean, updatedAt: Date, historyId?: string,
) {
  const ticket = await visibleTicket(db, actor, id, true);
  if (ticket.updatedAt.getTime() !== updatedAt.getTime()) throw changed();
  if (!canChangeBoardTicket(actor, ticket)) throw forbidden();
  if (trashed === state(ticket).trashed) return { ...state(ticket), updatedAt: ticket.updatedAt };
  return recordHistory(db, actor, ticket, await updateTrashState(db, ticket, trashed), historyId);
}

export async function replayKanbanHistory(actor: Actor, id: string, direction: 'undo' | 'redo', updatedAt: Date) {
  const reference = await prisma.kanbanCardHistory.findFirst({
    where: { id, actorId: actor.userId }, select: { ticketId: true },
  });
  if (!reference) throw changed();
  return transaction(181936, reference.ticketId, async db => {
    const entry = await db.kanbanCardHistory.findUnique({ where: { id } });
    if (!entry || entry.undone !== (direction === 'redo')) throw changed();
    const ticket = await visibleTicket(db, actor, reference.ticketId, true);
    if (ticket.updatedAt.getTime() !== updatedAt.getTime() || ticket.kanbanHistoryEpoch !== entry.epoch) throw changed();
    const previous = { status: entry.previousStatus, assigneeId: entry.previousAssigneeId, trashed: entry.previousTrashed };
    const next = { status: entry.nextStatus, assigneeId: entry.nextAssigneeId, trashed: entry.nextTrashed };
    const [expected, desired] = direction === 'undo' ? [next, previous] : [previous, next];
    const [expectedSubject, desiredSubject] = direction === 'undo'
      ? [entry.nextSubject, entry.previousSubject] : [entry.previousSubject, entry.nextSubject];
    if (!sameState(state(ticket), expected) || (expectedSubject !== null && ticket.subject !== expectedSubject)) throw changed();
    if (desiredSubject !== null && !canChangeBoardTicket(actor, ticket)) throw forbidden();
    if (direction === 'redo' && !canChangeBoardTicket(actor, ticket)) throw forbidden();
    if (desired.assigneeId !== ticket.assigneeId) await checkAssignee(desired.assigneeId);
    let change: Mutation;
    if (desiredSubject !== null) change = await updateSubject(db, ticket, desiredSubject);
    else if (desired.trashed !== expected.trashed) change = await updateTrashState(db, ticket, desired.trashed);
    else change = { ...await updateCardState(db, actor, ticket, desired), trashed: desired.trashed };
    await db.feedbackTicket.update({
      where: { id: ticket.id }, data: { kanbanHistoryEpoch: entry.epoch, updatedAt: change.updatedAt },
    });
    await db.kanbanCardHistory.update({ where: { id }, data: { undone: direction === 'undo' } });
    return { subject: ticket.subject, ...change };
  });
}

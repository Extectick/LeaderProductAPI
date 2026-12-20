import { randomUUID } from 'node:crypto';
import { FeedbackCategory, FeedbackEventType, FeedbackStatus, FeedbackTicket, Prisma } from '@prisma/client';
import prisma from '../../prisma/client';
import { explainServiceAccessForUser, resolveServiceAccessForUser } from '../../services/serviceAccess';

import { authorizedUsers } from './feedback.permissions';
import { notifyKanbanChanged } from '../kanban/socket';

type Tx = Prisma.TransactionClient;
type Actor = { userId: number; canManage: boolean; isAdmin: boolean };
type MessageInput = { clientMessageId: string; text: string; attachmentIds: string[] };
type CreateInput = MessageInput & {
  clientTicketId: string;
  category: FeedbackCategory;
  subject: string;
  appVersion?: string;
  otaVersion?: string;
  platform?: string;
};

export class FeedbackError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export const feedbackNotFound = () => new FeedbackError(404, 'FEEDBACK_NOT_FOUND', 'Обращение или вложение не найдено');
const conflict = (message: string) => new FeedbackError(409, 'FEEDBACK_CONFLICT', message);
const forbidden = () => new FeedbackError(403, 'FEEDBACK_FORBIDDEN', 'Нет доступа к обратной связи');

export async function feedbackActor(userId: number): Promise<Actor> {
  const [actor] = await authorizedUsers(prisma, userId, false);
  if (!actor) throw forbidden();
  const access = await explainServiceAccessForUser(userId, { serviceKey: "feedback" });
  if (!access?.access.visible || !access.access.enabled) throw forbidden();
  return { ...actor, isAdmin: access.access.isAdmin };
}

export function canReadFeedbackTicket(actor: Actor, ticket: Pick<FeedbackTicket, 'ownerId'>) {
  return actor.userId === ticket.ownerId || actor.canManage;
}

export async function canUseKanban(userId: number) {
  const access = await resolveServiceAccessForUser(userId, 'kanban');
  return access?.visible === true && access.enabled;
}

export function boardVersion(ticket: Pick<FeedbackTicket, 'updatedAt' | 'kanbanUpdatedAt'>) {
  return ticket.kanbanUpdatedAt && ticket.kanbanUpdatedAt > ticket.updatedAt ? ticket.kanbanUpdatedAt : ticket.updatedAt;
}

export function nextBoardVersion(ticket: Parameters<typeof boardVersion>[0]) {
  return new Date(Math.max(Date.now(), boardVersion(ticket).getTime() + 1));
}

export async function visibleTicket(db: Tx, actor: Actor, id: number, includeTrash = false) {
  const ticket = await db.feedbackTicket.findUnique({ where: { id } });
  if (!ticket || (!includeTrash && ticket.kanbanTrashedAt) || !canReadFeedbackTicket(actor, ticket)) throw feedbackNotFound();
  return ticket;
}

export async function transaction<T>(namespace: number, id: number, work: (db: Tx) => Promise<T>) {
  const result = await prisma.$transaction(async db => {
    // Column order and membership share a lock acquired before any per-ticket lock.
    if (namespace === 181932 || namespace === 181936) {
      await db.$executeRaw`SELECT pg_advisory_xact_lock(181937, 0)`;
    }
    await db.$executeRaw`SELECT pg_advisory_xact_lock(${namespace}::int, ${id}::int)`;
    return work(db);
  });
  if (namespace === 181932 || namespace === 181936) notifyKanbanChanged();
  return result;
}

async function emit(db: Tx, ticket: FeedbackTicket, actor: Actor, type: FeedbackEventType, messageId?: number) {
  const ownerAction = actor.userId === ticket.ownerId;
  const recipientId = ownerAction ? ticket.assigneeId : ticket.ownerId;
  // An unassigned follow-up updates the queue without paging every IT employee again.
  const users = recipientId === null && type !== 'CREATED'
    ? []
    : await authorizedUsers(db, recipientId, ownerAction);
  const recipients = users.filter(user => user.userId !== actor.userId);
  await db.$executeRaw`SELECT pg_advisory_xact_lock(181935, 0)`;
  await db.feedbackEvent.create({
    data: {
      ticketId: ticket.id, actorId: actor.userId, type, messageId,
      recipients: recipients.length ? { createMany: { data: recipients.map(({ userId }) => ({ userId })) } } : undefined,
    },
  });
}

async function insertMessage(db: Tx, ticket: FeedbackTicket, actor: Actor, input: MessageInput) {
  const message = await db.feedbackMessage.create({
    data: {
      ticketId: ticket.id, authorId: actor.userId, clientMessageId: input.clientMessageId,
      authorRole: ticket.ownerId === actor.userId ? 'OWNER' : 'IT', text: input.text,
    },
  });
  if (input.attachmentIds.length) {
    await db.$executeRaw`SELECT pg_advisory_xact_lock(181934, ${actor.userId}::int)`;
  }
  for (const [position, id] of input.attachmentIds.entries()) {
    const { count } = await db.feedbackAttachment.updateMany({
      where: { id, ownerId: actor.userId, messageId: null },
      data: { messageId: message.id, position },
    });
    if (count !== 1) throw feedbackNotFound();
  }
  return message;
}

export async function createFeedbackTicket(actor: Actor, input: CreateInput) {
  return transaction(181932, actor.userId, async db => {
    const { clientTicketId, category, subject, appVersion, otaVersion, platform } = input;
    const existing = await db.feedbackTicket.findUnique({
      where: { ownerId_clientTicketId: { ownerId: actor.userId, clientTicketId } },
    });
    if (existing) return existing.id;
    const ticket = await db.feedbackTicket.create({
      data: { ownerId: actor.userId, clientTicketId, category, subject, appVersion, otaVersion, platform },
    });
    const message = await insertMessage(db, ticket, actor, input);
    await emit(db, ticket, actor, 'CREATED', message.id);
    return ticket.id;
  });
}

function requireAssigned(actor: Actor, ticket: FeedbackTicket) {
  if (!actor.canManage || ticket.assigneeId !== actor.userId) throw forbidden();
}

const statusLabels: Record<FeedbackStatus, string> = {
  OPEN: 'Новое', IN_PROGRESS: 'В работе', NEEDS_INFO: 'Нужно уточнение',
  PLANNED: 'Запланировано', CLOSED: 'Закрыто',
};

function insertTimeline(db: Tx, id: number, actor: Actor, text: string) {
  return db.feedbackMessage.create({
    data: { ticketId: id, authorId: actor.userId, authorRole: 'SYSTEM', clientMessageId: `system:${randomUUID()}`, text },
  });
}

export async function sendFeedbackMessage(actor: Actor, id: number, input: MessageInput) {
  await transaction(181936, id, async db => {
    const ticket = await visibleTicket(db, actor, id);
    const owner = actor.userId === ticket.ownerId;
    if (!owner) requireAssigned(actor, ticket);
    const existing = await db.feedbackMessage.findUnique({
      where: { ticketId_authorId_clientMessageId: { ticketId: id, authorId: actor.userId, clientMessageId: input.clientMessageId } },
    });
    if (existing) return;
    if (ticket.status === 'CLOSED') throw conflict('Откройте обращение, чтобы ответить');
    const message = await insertMessage(db, ticket, actor, input);
    const status = owner && ticket.status === 'NEEDS_INFO' ? 'IN_PROGRESS' : ticket.status;
    await db.feedbackTicket.update({ where: { id }, data: { status, kanbanPosition: status !== ticket.status ? null : undefined, kanbanHistoryEpoch: null, updatedAt: nextBoardVersion(ticket) } });
    if (status !== ticket.status) await insertTimeline(db, id, actor, `Статус: ${statusLabels[status]}`);
    await emit(db, ticket, actor, 'MESSAGE', message.id);
  });
}

export async function createKanbanChat(actor: Actor, input: { requestId: string; subject: string; text: string }) {
  return createFeedbackTicket(actor, { ...input, category: 'SUGGESTION', clientTicketId: 'system:kanban:' + input.requestId,
    clientMessageId: input.requestId, attachmentIds: [] });
}

type Action = { type: 'board'; status: FeedbackStatus; updatedAt: Date } | { type: 'claim' | 'reopen' } | { type: 'status'; status: Exclude<FeedbackStatus, 'OPEN'> };

export async function changeFeedbackTicket(actor: Actor, id: number, action: Action) {
  return transaction(181936, id, db => applyFeedbackChange(db, actor, id, action));
}

export async function applyFeedbackChange(db: Tx, actor: Actor, id: number, action: Action) {
  const ticket = await visibleTicket(db, actor, id);
  let assigneeId = ticket.assigneeId;
  let status: FeedbackStatus;
  let event: FeedbackEventType;
  if (action.type === 'claim') {
    if (!actor.canManage || ticket.ownerId === actor.userId) throw forbidden();
    if (assigneeId === actor.userId) return;
    if (assigneeId !== null || ticket.status !== 'OPEN') throw conflict('Обращение недоступно для назначения');
    assigneeId = actor.userId;
    status = 'IN_PROGRESS';
    event = 'CLAIMED';
  } else if (action.type === 'reopen') {
    if (ticket.ownerId !== actor.userId) requireAssigned(actor, ticket);
    if (ticket.status !== 'CLOSED') return;
    status = assigneeId === null ? 'OPEN' : 'IN_PROGRESS';
    event = 'REOPENED';
  } else if (action.type === 'board') {
    if (boardVersion(ticket).getTime() !== action.updatedAt.getTime()) {
      throw conflict('Обращение уже изменилось. Попробуйте ещё раз');
    }
    if (!canChangeBoardTicket(actor, ticket)) throw forbidden();
    if (action.status === ticket.status) return { updatedAt: boardVersion(ticket), previousStatus: ticket.status, status: ticket.status, assigneeId };
    status = action.status;
    if (ticket.ownerId === actor.userId) {
      if (status === 'OPEN') assigneeId = null;
      else if (status !== 'CLOSED' && assigneeId === null) assigneeId = actor.userId;
    } else {
      const reopenStatus = assigneeId === null ? 'OPEN' : 'IN_PROGRESS';
      if (ticket.status === 'CLOSED' && status !== reopenStatus) throw conflict('Недопустимый статус при открытии обращения');
      assigneeId = status === 'OPEN' ? null : actor.userId;
    }
    event = ticket.status === 'CLOSED' ? 'REOPENED'
      : status === 'CLOSED' ? 'CLOSED' : 'STATUS_CHANGED';
  } else if (action.type === 'status') {
    if (ticket.ownerId !== actor.userId || action.status !== 'CLOSED') requireAssigned(actor, ticket);
    if (ticket.status === action.status) return;
    if (ticket.status === 'CLOSED') throw conflict('Сначала откройте обращение');
    status = action.status;
    event = status === 'CLOSED' ? 'CLOSED' : 'STATUS_CHANGED';
  } else {
    throw conflict('Недопустимое действие');
  }
  const text = event === 'CLAIMED' ? 'Специалист взял обращение в работу'
    : event === 'REOPENED' && action.type !== 'board' ? 'Обращение открыто повторно' : `Статус: ${statusLabels[status]}`;
  return updateCardState(db, actor, ticket, { status, assigneeId }, text, event);
}

type CardState = Pick<FeedbackTicket, 'status' | 'assigneeId'>;

export async function updateCardState(
  db: Tx, actor: Actor, ticket: Awaited<ReturnType<typeof visibleTicket>>,
  { status, assigneeId }: CardState, text?: string, event?: FeedbackEventType,
) {
  const updated = await db.feedbackTicket.update({
    where: { id: ticket.id },
    data: { status, assigneeId, kanbanPosition: status !== ticket.status ? null : undefined, kanbanHistoryEpoch: null, updatedAt: nextBoardVersion(ticket) },
  });
  const message = await insertTimeline(db, ticket.id, actor, text ?? (
    status === ticket.status ? 'Исполнитель изменён' : `Статус: ${statusLabels[status]}`
  ));
  await emit(db, updated, actor, event ??
    (status === 'CLOSED' ? 'CLOSED' : ticket.status === 'CLOSED' ? 'REOPENED' : 'STATUS_CHANGED'), message.id);
  return { updatedAt: updated.updatedAt, previousStatus: ticket.status, status, assigneeId };
}

export const nameSelect = { firstName: true, lastName: true } as const;
export function displayName(user: { firstName: string | null; lastName: string | null }) {
  return [user.firstName, user.lastName].filter(Boolean).join(' ') || 'Сотрудник';
}
export const attachmentSelect = { id: true, mimeType: true, size: true } as const;
export const feedbackVoiceExtensions = new Map([
  ['audio/mp4', 'm4a'],
  ['audio/webm', 'webm'],
  ['audio/ogg', 'ogg'],
]);
export function attachmentDto(file: { id: string; mimeType: string; size: number }) {
  const extension = feedbackVoiceExtensions.get(file.mimeType);
  return {
    ...file,
    kind: extension ? 'AUDIO' : 'IMAGE',
    name: extension ? `Голосовое сообщение.${extension}` : 'Скриншот',
    url: `/feedback/attachments/${file.id}`,
  };
}

const messageSelect = {
  id: true, authorId: true, text: true, createdAt: true,
  authorRole: true, ticketId: true, author: { select: nameSelect },
  attachments: { select: attachmentSelect, orderBy: { position: 'asc' } },
} satisfies Prisma.FeedbackMessageSelect;

function messageDto({ author, attachments, ...message }: Prisma.FeedbackMessageGetPayload<{ select: typeof messageSelect }>) {
  return { ...message, authorName: displayName(author), attachments: attachments.map(attachmentDto) };
}

const ticketInclude = {
  assignee: { select: nameSelect },
  messages: { orderBy: { id: 'desc' }, take: 1, select: messageSelect },
} as const;

type ListedTicket = Prisma.FeedbackTicketGetPayload<{ include: typeof ticketInclude }>;

async function unreadByTicket(userId: number, ids: number[]) {
  if (!ids.length) return new Map<number, number>();
  const unread = await prisma.$queryRaw<{ ticketId: number; count: number }[]>`
    SELECT m."ticketId", COUNT(*)::int AS count FROM "FeedbackMessage" m
    LEFT JOIN "FeedbackRead" r ON r."ticketId" = m."ticketId" AND r."userId" = ${userId}
    WHERE m."ticketId" = ANY(${ids}::int[])
      AND m."authorId" <> ${userId} AND m.id > COALESCE(r."lastMessageId", 0)
    GROUP BY m."ticketId"
  `;
  return new Map(unread.map(row => [row.ticketId, row.count]));
}

async function ticketDtos(actor: Actor, tickets: ListedTicket[]) {
  const counts = await unreadByTicket(actor.userId, tickets.map(ticket => ticket.id));
  return tickets.map(({ clientTicketId, assignee, messages, kanbanTrashedAt, kanbanHistoryEpoch, kanbanPosition, kanbanOrderId, kanbanUpdatedAt, adminComment, ...ticket }) => {
    const unreadCount = counts.get(ticket.id) ?? 0;
    return {
      ...ticket, assigneeName: assignee ? displayName(assignee) : null,
      lastMessage: messages.length ? messageDto(messages[0]) : null,
      unreadCount, unread: unreadCount > 0,
    };
  });
}

export function canChangeBoardTicket(actor: Actor, ticket: Pick<FeedbackTicket, 'ownerId' | 'assigneeId'>) {
  return actor.canManage && (ticket.ownerId === actor.userId || ticket.assigneeId === null || ticket.assigneeId === actor.userId);
}

export async function listFeedbackBoard(actor: Actor, trash = false) {
  if (!actor.canManage) throw forbidden();
  const tickets = await prisma.feedbackTicket.findMany({
    where: { kanbanTrashedAt: trash ? { not: null } : null },
    orderBy: trash ? [{ updatedAt: 'desc' }, { id: 'desc' }]
      : [{ kanbanPosition: { sort: 'asc', nulls: 'first' } }, { id: 'desc' }],
    select: {
      id: true, subject: true, category: true, status: true, ownerId: true, assigneeId: true, createdAt: true, updatedAt: true,
      adminComment: actor.isAdmin, kanbanUpdatedAt: true,
      owner: { select: { ...nameSelect, avatarUrl: true } }, assignee: { select: { ...nameSelect, avatarUrl: true } },
      messages: { where: { authorRole: { not: 'SYSTEM' } }, orderBy: { id: 'desc' }, take: 1,
        select: { text: true, createdAt: true } },
    },
  });
  const hidden = trash ? [] : await prisma.$queryRaw<{ ticketId: number; ticketUpdatedAt: Date }[]>`
    SELECT h."ticketId", h."ticketUpdatedAt" FROM "KanbanHiddenTicket" h
    JOIN "FeedbackTicket" t ON t.id = h."ticketId" AND t."updatedAt" = h."ticketUpdatedAt"
  `;
  const hiddenVersions = new Map(hidden.map(row => [row.ticketId, row.ticketUpdatedAt.getTime()]));
  const visible = tickets.filter(ticket => hiddenVersions.get(ticket.id) !== ticket.updatedAt.getTime());
  const ids = visible.map(ticket => ticket.id);
  const [counts, lastMessages] = await Promise.all([
    unreadByTicket(actor.userId, ids),
    trash || !ids.length ? [] : prisma.feedbackTicket.findMany({
      where: { id: { in: ids }, kanbanTrashedAt: null },
      select: { id: true, messages: ticketInclude.messages },
    }),
  ]);
  const lastMessageByTicket = new Map(lastMessages.map(({ id, messages }) => [id, messages.length ? messageDto(messages[0]) : null]));
  return visible.map(({ owner, assignee, messages, kanbanUpdatedAt, ...ticket }) => ({
    ...ticket, updatedAt: boardVersion({ ...ticket, kanbanUpdatedAt }), chatUpdatedAt: ticket.updatedAt,
    ownerName: displayName(owner), assigneeName: assignee ? displayName(assignee) : null,
    ownerAvatarUrl: owner.avatarUrl, assigneeAvatarUrl: assignee?.avatarUrl ?? null, canEditComment: !trash && actor.isAdmin,
    trashed: trash, canRestore: trash && canChangeBoardTicket(actor, ticket), lastMessageText: messages[0]?.text.slice(0, 200) ?? null,
    lastMessageAt: messages[0]?.createdAt ?? null,
    unreadCount: counts.get(ticket.id) ?? 0, canDelete: canChangeBoardTicket(actor, ticket),
    canAssign: canChangeBoardTicket(actor, ticket), canRename: !trash && canChangeBoardTicket(actor, ticket),
    lastMessage: lastMessageByTicket.get(ticket.id) ?? null,
  }));
}

type Page = { limit: number; beforeId?: number };

export async function listFeedbackTickets(actor: Actor, page: Page & {
  scope: 'mine' | 'queue'; cursor?: { updatedAt: Date; id: number }; statuses?: FeedbackStatus[];
}) {
  if (page.scope === 'queue' && !actor.canManage) throw forbidden();
  const ownerId = page.scope === 'mine' ? actor.userId : undefined;
  const cursor = page.cursor ?? (page.beforeId === undefined ? null :
    await prisma.feedbackTicket.findFirst({
      where: { id: page.beforeId, ownerId, kanbanTrashedAt: null },
      select: { id: true, updatedAt: true },
    }));
  if (page.beforeId !== undefined && !cursor) throw feedbackNotFound();
  const rows = await prisma.feedbackTicket.findMany({
    where: {
      ownerId, kanbanTrashedAt: null,
      status: page.statuses ? { in: page.statuses } : undefined,
      OR: cursor ? [
        { updatedAt: { lt: cursor.updatedAt } },
        { updatedAt: cursor.updatedAt, id: { lt: cursor.id } },
      ] : undefined,
    },
    include: ticketInclude, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], take: page.limit + 1,
  });
  const tickets = await ticketDtos(actor, rows.slice(0, page.limit));
  const last = rows.length > page.limit ? tickets[tickets.length - 1] : null;
  return {
    tickets, canManage: actor.canManage, nextBeforeId: last?.id ?? null,
    nextCursor: last ? `${last.updatedAt.toISOString()}_${last.id}` : null,
  };
}

export async function feedbackDetail(actor: Actor, id: number, page: Page = { limit: 50 }) {
  const row = await prisma.feedbackTicket.findUnique({ where: { id }, include: ticketInclude });
  if (!row || row.kanbanTrashedAt || !canReadFeedbackTicket(actor, row)) throw feedbackNotFound();
  const [ticket] = await ticketDtos(actor, [row]);
  const rows = await prisma.feedbackMessage.findMany({
    where: { ticketId: id, id: page.beforeId === undefined ? undefined : { lt: page.beforeId } },
    orderBy: { id: 'desc' }, take: page.limit + 1,
    select: messageSelect,
  });
  const original = await prisma.feedbackMessage.findFirst({
    where: { ticketId: id, authorId: row.ownerId, authorRole: 'OWNER' },
    orderBy: { id: 'asc' },
    select: { text: true },
  });
  const messages = rows.slice(0, page.limit).reverse().map(messageDto);
  return { ticket: { ...ticket, description: original?.text.trim() ? original.text : ticket.subject }, messages, canManage: actor.canManage, nextBeforeId: rows.length > page.limit ? messages[0].id : null };
}

export async function markFeedbackRead(actor: Actor, id: number, lastMessageId: number) {
  await visibleTicket(prisma, actor, id);
  const message = await prisma.feedbackMessage.findFirst({ where: { id: lastMessageId, ticketId: id }, select: { id: true } });
  if (!message) throw feedbackNotFound();
  await prisma.$executeRaw`
    INSERT INTO "FeedbackRead" ("ticketId", "userId", "lastMessageId")
    VALUES (${id}, ${actor.userId}, ${lastMessageId})
    ON CONFLICT ("ticketId", "userId") DO UPDATE
    SET "lastMessageId" = GREATEST("FeedbackRead"."lastMessageId", EXCLUDED."lastMessageId")
  `;
}

export async function storeFeedbackAttachments(actor: Actor, files: { mimeType: string; bytes: Buffer }[]) {
  return transaction(181934, actor.userId, async db => {
    const pending = { ownerId: actor.userId, messageId: null };
    await db.feedbackAttachment.deleteMany({
      where: { ...pending, createdAt: { lt: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) } },
    });
    if (await db.feedbackAttachment.count({ where: pending }) + files.length > 20) {
      throw new FeedbackError(429, 'FEEDBACK_UPLOAD_LIMIT', 'Слишком много неотправленных вложений');
    }
    return db.feedbackAttachment.createManyAndReturn({
      data: files.map(file => ({ mimeType: file.mimeType, bytes: new Uint8Array(file.bytes), size: file.bytes.length, ownerId: actor.userId })),
      select: attachmentSelect,
    });
  });
}

export async function readFeedbackAttachment(actor: Actor, id: string) {
  const file = await prisma.feedbackAttachment.findFirst({
    where: {
      id,
      OR: [
        { ownerId: actor.userId, messageId: null },
        { message: { ticket: { kanbanTrashedAt: null, ownerId: actor.canManage ? undefined : actor.userId } } },
      ],
    },
    select: { bytes: true, mimeType: true, size: true },
  });
  if (!file) throw feedbackNotFound();
  return file;
}

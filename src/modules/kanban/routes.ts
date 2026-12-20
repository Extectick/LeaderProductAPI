import { commitKanbanAction, listKanbanPending, scheduleKanbanAction, undoKanbanAction } from './pending';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { FeedbackStatus } from '@prisma/client';
import { z } from 'zod';
import { authenticateToken, type AuthRequest } from '../../middleware/auth';
import { checkUserStatus } from '../../middleware/checkUserStatus';
import { authorizeServiceAccess } from '../../middleware/serviceAccess';
import { createKanbanChat, feedbackActor, FeedbackError, listFeedbackBoard, transaction } from '../feedback/feedback.service';

import { assignKanbanCard, cardMutationDto, editKanbanComment, listKanbanAssignees, moveKanbanCard, renameKanbanCard, replayKanbanHistory, trashKanbanCard } from './workspace';

const ticketId = z.coerce.number().int().positive().max(2_147_483_647);
const beforeCard = z.number().int().positive().max(2_147_483_647);
const move = z.strictObject({
  status: z.nativeEnum(FeedbackStatus), updatedAt: z.iso.datetime(), beforeId: beforeCard.nullable().optional(),
});

export const kanbanRouter = Router();

kanbanRouter.use(authenticateToken, checkUserStatus, authorizeServiceAccess('kanban'), (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

async function boardActor(req: Request) {
  const userId = (req as AuthRequest).user?.userId;
  if (userId === undefined) throw new FeedbackError(401, 'UNAUTHORIZED', 'Требуется авторизация');
  const actor = await feedbackActor(userId);
  if (!actor.canManage) throw new FeedbackError(403, 'FEEDBACK_FORBIDDEN', 'Нет доступа к доске');
  return actor;
}

kanbanRouter.get('/board', async (req, res) => {
  const actor = await boardActor(req);
  res.json({ tickets: await listFeedbackBoard(actor), userId: actor.userId, pending: await listKanbanPending(actor.userId, req.query.mode === 'untilNextAction') });
});

const schedule = z.discriminatedUnion('action', [
  z.object({ action: z.literal('delete'), updatedAt: z.iso.datetime(), requestId: z.uuid(), mode: z.literal('untilNextAction').optional(), confirm: z.literal('DELETE_FEEDBACK') }).strict(),
  z.object({ action: z.literal('complete'), updatedAt: z.iso.datetime(), requestId: z.uuid(), mode: z.literal('untilNextAction').optional() }).strict(),
]);

kanbanRouter.post('/tickets/:id/pending', async (req, res) => {
  const actor = await boardActor(req);
  const id = ticketId.parse(req.params.id);
  const input = schedule.parse(req.body);
  res.json(await scheduleKanbanAction(actor, id, { ...input, updatedAt: new Date(input.updatedAt) }));
});

kanbanRouter.post('/pending/:requestId/undo', async (req, res) => {
  const actor = await boardActor(req);
  await undoKanbanAction(actor.userId, z.uuid().parse(req.params.requestId));
  res.json({ ok: true });
});

kanbanRouter.post('/pending/:requestId/commit', async (req, res) => {
  const actor = await boardActor(req);
  const change = await commitKanbanAction(actor.userId, z.uuid().parse(req.params.requestId));
  res.json({ ok: true, ...(change && await cardMutationDto(change)) });
});

kanbanRouter.patch('/tickets/:id', async (req, res) => {
  const id = ticketId.parse(req.params.id);
  const { status, updatedAt, beforeId } = move.parse(req.body);
  const actor = await boardActor(req);
  const change = await transaction(181936, id, db => moveKanbanCard(db, actor, id, status, new Date(updatedAt), beforeId));
  res.json({ ok: true, ...await cardMutationDto(change) });
});

const createChat = z.strictObject({
  subject: z.string().trim().min(1).max(200), text: z.string().trim().min(1).max(20000), requestId: z.uuid(),
});

kanbanRouter.post('/tickets', async (req, res) => {
  const actor = await boardActor(req);
  const id = await createKanbanChat(actor, createChat.parse(req.body));
  res.json({ ok: true, ticketId: id });
});

kanbanRouter.get('/assignees', async (req, res) => {
  await boardActor(req);
  res.json({ assignees: await listKanbanAssignees() });
});

kanbanRouter.patch('/tickets/:id/assignee', async (req, res) => {
  const actor = await boardActor(req);
  const { assigneeId, updatedAt } = z.strictObject({
    assigneeId: z.number().int().positive().max(2_147_483_647).nullable(), updatedAt: z.iso.datetime(),
  }).parse(req.body);
  const change = await assignKanbanCard(actor, ticketId.parse(req.params.id), assigneeId, new Date(updatedAt));
  res.json({ ok: true, ...await cardMutationDto(change) });
});

kanbanRouter.patch('/tickets/:id/comment', async (req, res) => {
  const actor = await boardActor(req);
  const { comment, updatedAt } = z.strictObject({
    comment: z.string().trim().max(20000).nullable(), updatedAt: z.iso.datetime(),
  }).parse(req.body);
  const change = await editKanbanComment(actor, ticketId.parse(req.params.id), comment || null, new Date(updatedAt));
  res.json({ ok: true, ...await cardMutationDto(change) });
});

kanbanRouter.patch('/tickets/:id/subject', async (req, res) => {
  const actor = await boardActor(req);
  const { subject, updatedAt } = z.strictObject({
    subject: createChat.shape.subject, updatedAt: z.iso.datetime(),
  }).parse(req.body);
  const change = await renameKanbanCard(actor, ticketId.parse(req.params.id), subject, new Date(updatedAt));
  res.json({ ok: true, ...await cardMutationDto(change) });
});

kanbanRouter.post('/history/:historyId/:direction', async (req, res) => {
  const actor = await boardActor(req);
  const id = z.uuid().parse(req.params.historyId);
  const direction = z.enum(['undo', 'redo']).parse(req.params.direction);
  const { updatedAt } = z.strictObject({ updatedAt: z.iso.datetime() }).parse(req.body);
  const change = await replayKanbanHistory(actor, id, direction, new Date(updatedAt));
  res.json({ ok: true, ...await cardMutationDto(change) });
});

kanbanRouter.get('/trash', async (req, res) => {
  res.json({ tickets: await listFeedbackBoard(await boardActor(req), true) });
});

const trashInput = z.strictObject({ updatedAt: z.iso.datetime() });
const permanentDelete = trashInput.extend({ confirm: z.literal('DELETE_FEEDBACK') });

function changeTrash(trashed: boolean, schema = trashInput) {
  return async (req: Request, res: Response) => {
    const actor = await boardActor(req);
    const id = ticketId.parse(req.params.id);
    const { updatedAt } = schema.parse(req.body);
    const change = await transaction(181936, id, db => trashKanbanCard(db, actor, id, trashed, new Date(updatedAt)));
    res.json({ ok: true, ...await cardMutationDto(change) });
  };
}

kanbanRouter.post('/tickets/:id/trash', changeTrash(true));
kanbanRouter.post('/tickets/:id/restore', changeTrash(false));
// Preserve confirmation for old clients using the permanent-delete route.
kanbanRouter.delete('/tickets/:id/permanent', changeTrash(true, permanentDelete));
kanbanRouter.delete('/tickets/:id', (_req, res) => {
  res.status(409).json({ code: 'KANBAN_UPDATE_REQUIRED', message: 'Обновите приложение, чтобы переместить обращение в корзину' });
});

kanbanRouter.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (error instanceof FeedbackError) {
    return res.status(error.status).json({ code: error.code, message: error.message });
  }
  if (error instanceof z.ZodError) {
    return res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Проверьте данные обращения' });
  }
  next(error);
});

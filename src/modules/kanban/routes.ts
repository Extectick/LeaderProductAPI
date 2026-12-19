import { commitKanbanAction, listKanbanPending, scheduleKanbanAction, undoKanbanAction } from './pending';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { FeedbackStatus } from '@prisma/client';
import { z } from 'zod';
import { authenticateToken, type AuthRequest } from '../../middleware/auth';
import { checkUserStatus } from '../../middleware/checkUserStatus';
import { authorizeServiceAccess } from '../../middleware/serviceAccess';
import { changeFeedbackTicket, feedbackActor, FeedbackError, deleteFeedbackFromKanban, listFeedbackBoard } from '../feedback/feedback.service';

const ticketId = z.coerce.number().int().positive().max(2_147_483_647);
const move = z.object({ status: z.nativeEnum(FeedbackStatus), updatedAt: z.iso.datetime() }).strict();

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
  await commitKanbanAction(actor.userId, z.uuid().parse(req.params.requestId));
  res.json({ ok: true });
});

kanbanRouter.patch('/tickets/:id', async (req, res) => {
  const id = ticketId.parse(req.params.id);
  const { status, updatedAt } = move.parse(req.body);
  const change = await changeFeedbackTicket(await boardActor(req), id, { type: 'board', status, updatedAt: new Date(updatedAt) });
  res.json({ ok: true, ...change });
});

kanbanRouter.delete('/tickets/:id', (_req, res) => {
  res.status(409).json({ code: 'KANBAN_UPDATE_REQUIRED', message: 'Обновите приложение, чтобы удалить обращение' });
});

const permanentDelete = z.object({
  updatedAt: z.iso.datetime(), confirm: z.literal('DELETE_FEEDBACK'),
}).strict();

kanbanRouter.delete('/tickets/:id/permanent', async (req, res) => {
  const id = ticketId.parse(req.params.id);
  const { updatedAt } = permanentDelete.parse(req.body);
  await deleteFeedbackFromKanban(await boardActor(req), id, new Date(updatedAt));
  res.json({ ok: true });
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

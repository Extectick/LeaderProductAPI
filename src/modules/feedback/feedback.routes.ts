import express, { NextFunction, Request, Response } from 'express';
import { FeedbackStatus } from '@prisma/client';
import multer from 'multer';
import sharp from 'sharp';
import { z } from 'zod';
import { authenticateToken, AuthRequest } from '../../middleware/auth';
import { detectHelpFile } from '../help/help.policy';
import * as service from './feedback.service';

const router = express.Router();
const idSchema = z.coerce.number().int().min(1).max(2147483647);
const pageSchema = z.object({ beforeId: idSchema.optional(), limit: idSchema.max(100).default(50) });
const clientId = z.string().min(8).max(100).refine(id => !id.startsWith('system:'));
const cursorSchema = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z_[1-9]\d{0,9}$/).transform(encoded => {
  const [date, id] = encoded.split('_');
  return { updatedAt: new Date(z.iso.datetime().parse(date)), id: idSchema.parse(id) };
});
const messageShape = {
  clientMessageId: clientId,
  text: z.string().trim().max(20000).default(''),
  attachmentIds: z.array(z.uuid()).max(4).default([]).refine(ids => new Set(ids).size === ids.length),
};
const hasContent = (value: { text: string; attachmentIds: string[] }) => Boolean(value.text || value.attachmentIds.length);
const messageSchema = z.strictObject(messageShape).refine(hasContent);
const createSchema = z.strictObject({
  ...messageShape,
  clientTicketId: clientId,
  category: z.enum(['BUG', 'SUGGESTION']),
  subject: z.string().trim().min(1).max(200).optional(),
  clientContext: z.object({
    v: z.literal(1),
    app: z.object({
      version: z.string().max(100).optional(),
      updateId: z.string().max(100).optional(),
      platform: z.string().max(100).optional(),
    }),
  }).optional(),
  appVersion: z.string().max(100).optional(),
  otaVersion: z.string().max(100).optional(),
  platform: z.string().max(100).optional(),
}).refine(hasContent);
const statusSchema = z.strictObject({ status: z.enum(['IN_PROGRESS', 'NEEDS_INFO', 'PLANNED', 'CLOSED']) });
const listStatusesSchema = z.string().max(64)
  .transform(value => value.split(',').map(status => status.trim()))
  .pipe(z.array(z.enum(FeedbackStatus)).min(1).max(Object.keys(FeedbackStatus).length));
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 4, fields: 0, parts: 5 },
}).array('files', 4);
const activeUploads = new Set<number>();
const imageMime = new Map([['png', 'image/png'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp']]);

const route = (fn: (req: Request, res: Response, actor: Awaited<ReturnType<typeof service.feedbackActor>>) => Promise<unknown>) =>
  async (req: Request, res: Response) => fn(req, res, await service.feedbackActor((req as AuthRequest).user!.userId));
const ticketId = (req: Request) => idSchema.parse(req.params.id);

router.use((req, res, next) => {
  if (process.env.FEEDBACK_ENABLED === 'true') return next();
  return res.status(404).json({ code: 'FEEDBACK_DISABLED', message: 'Обратная связь недоступна' });
});
router.use(authenticateToken);

router.get('/tickets', route(async (req, res, actor) => {
  const query = pageSchema.extend({
    scope: z.enum(['mine', 'queue']).default('mine'),
    cursor: cursorSchema.optional(),
    statuses: listStatusesSchema.optional(),
  }).parse(req.query);
  return res.json(await service.listFeedbackTickets(actor, query));
}));
router.post('/tickets', route(async (req, res, actor) => {
  const { clientContext, subject, ...input } = createSchema.parse(req.body);
  const id = await service.createFeedbackTicket(actor, {
    ...input,
    subject: subject ?? (input.text.replace(/\s+/g, ' ').slice(0, 100) ||
      (input.category === 'BUG' ? 'Сообщение об ошибке' : 'Предложение')),
    appVersion: input.appVersion ?? clientContext?.app.version,
    otaVersion: input.otaVersion ?? clientContext?.app.updateId,
    platform: input.platform ?? clientContext?.app.platform,
  });
  return res.json(await service.feedbackDetail(actor, id));
}));
router.get('/tickets/:id', route(async (req, res, actor) =>
  res.json(await service.feedbackDetail(actor, ticketId(req), pageSchema.parse(req.query)))));
router.post('/tickets/:id/messages', route(async (req, res, actor) => {
  const id = ticketId(req);
  await service.sendFeedbackMessage(actor, id, messageSchema.parse(req.body));
  return res.json(await service.feedbackDetail(actor, id));
}));
router.post('/tickets/:id/claim', route(async (req, res, actor) => {
  const id = ticketId(req);
  await service.changeFeedbackTicket(actor, id, { type: 'claim' });
  return res.json(await service.feedbackDetail(actor, id));
}));
const changeStatus = route(async (req, res, actor) => {
  const id = ticketId(req);
  await service.changeFeedbackTicket(actor, id, { type: 'status', ...statusSchema.parse(req.body) });
  return res.json(await service.feedbackDetail(actor, id));
});
router.post('/tickets/:id/status', changeStatus);
router.patch('/tickets/:id/status', changeStatus);
router.post('/tickets/:id/reopen', route(async (req, res, actor) => {
  const id = ticketId(req);
  await service.changeFeedbackTicket(actor, id, { type: 'reopen' });
  return res.json(await service.feedbackDetail(actor, id));
}));
router.post('/tickets/:id/read', route(async (req, res, actor) => {
  const { lastMessageId } = z.strictObject({ lastMessageId: idSchema }).parse(req.body);
  await service.markFeedbackRead(actor, ticketId(req), lastMessageId);
  return res.sendStatus(204);
}));

router.post('/attachments', route(async (req, res, actor) => {
  if (activeUploads.has(actor.userId) || activeUploads.size >= 4) {
    throw new service.FeedbackError(429, 'FEEDBACK_UPLOAD_BUSY', 'Повторите загрузку чуть позже');
  }
  activeUploads.add(actor.userId);
  try {
    await new Promise<void>((resolve, reject) => upload(req, res, error => error ? reject(error) : resolve()));
    const files = req.files as Express.Multer.File[] | undefined;
    if (!files?.length) throw new service.FeedbackError(400, 'FEEDBACK_INVALID_INPUT', 'Добавьте вложение');
    const validatedFiles = [];
    for (const file of files) {
      const detected = detectHelpFile(file.buffer);
      const voice = detected?.kind === 'AUDIO' && (
        (detected.mimeType === 'audio/mp4' && file.buffer.includes('soun') && !file.buffer.includes('vide')) ||
        (detected.mimeType === 'audio/webm' && !file.buffer.includes('V_AV1')) ||
        (detected.mimeType === 'audio/ogg' && (file.buffer.includes('OpusHead') || file.buffer.includes('\x01vorbis')) &&
          !file.buffer.includes('theora'))
      );
      if (voice) {
        validatedFiles.push({ bytes: file.buffer, mimeType: detected.mimeType });
        continue;
      }
      const meta = await sharp(file.buffer, { limitInputPixels: 20_000_000 }).metadata().catch(() => null);
      const mimeType = meta && imageMime.get(meta.format);
      if (!mimeType || (meta.pages ?? 1) !== 1) {
        throw new service.FeedbackError(415, 'FEEDBACK_INVALID_ATTACHMENT', 'Поддерживаются скриншоты PNG, JPEG, WebP и голосовые сообщения M4A, WebM, Ogg');
      }
      validatedFiles.push({ bytes: file.buffer, mimeType });
    }
    const attachments = await service.storeFeedbackAttachments(actor, validatedFiles);
    return res.json({ attachments: attachments.map(service.attachmentDto) });
  } finally {
    activeUploads.delete(actor.userId);
  }
}));

router.get('/attachments/:id', route(async (req, res, actor) => {
  const file = await service.readFeedbackAttachment(actor, z.uuid().parse(req.params.id));
  res.set({
    'Content-Type': file.mimeType,
    'Content-Length': String(file.size),
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  return res.end(Buffer.from(file.bytes));
}));

router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (error instanceof service.FeedbackError) return res.status(error.status).json({ code: error.code, message: error.message });
  if (error instanceof z.ZodError) return res.status(400).json({ code: 'FEEDBACK_INVALID_INPUT', message: 'Проверьте данные обращения' });
  if (error instanceof multer.MulterError) return res.status(413).json({ code: 'FEEDBACK_UPLOAD_LIMIT', message: 'Не более четырёх вложений размером до 5 МиБ каждое' });
  return next(error);
});

export default router;

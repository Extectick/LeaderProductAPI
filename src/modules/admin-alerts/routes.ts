import { Router } from 'express';
import { z } from 'zod';
import { authenticateToken, type AuthRequest } from '../../middleware/auth';
import { getAdminAlerts, isAlertAdministrator, setAdminAlertPreference } from './engine';

export const adminAlertsRouter = Router();

const scope = z.enum(['all', 'onec_unavailable', 'order_export_stalled']);
const preference = z.discriminatedUnion('mode', [
  z.object({ scope, mode: z.literal('enabled') }).strict(),
  z.object({ scope, mode: z.literal('disabled') }).strict(),
  z.object({ scope, mode: z.literal('snoozed'), minutes: z.number().int().min(1).max(43_200) }).strict(),
]);

adminAlertsRouter.use(authenticateToken, (_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
});

adminAlertsRouter.get('/access', async (req: AuthRequest, res) => {
  res.json({ allowed: await isAlertAdministrator(req.user!.userId) });
});

adminAlertsRouter.use(async (req: AuthRequest, res, next) => {
  if (!req.user || !await isAlertAdministrator(req.user.userId)) {
    return res.status(403).json({ message: 'Доступно только администраторам' });
  }
  next();
});

adminAlertsRouter.get('/', async (req: AuthRequest, res) => {
  res.json(await getAdminAlerts(req.user!.userId));
});

adminAlertsRouter.patch('/preferences', async (req: AuthRequest, res) => {
  const result = preference.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ message: 'Проверьте режим уведомлений и длительность паузы' });
  }
  const input = result.data;
  const userId = req.user!.userId;
  const snapshot = await setAdminAlertPreference(userId, input.scope, input.mode, input.mode === 'snoozed' ? input.minutes : undefined);
  res.json(snapshot);
});

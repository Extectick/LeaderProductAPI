import express from 'express';
import request from 'supertest';
import { adminAlertsRouter } from '../src/modules/admin-alerts/routes';
import { getAdminAlerts, isAlertAdministrator, setAdminAlertPreference } from '../src/modules/admin-alerts/engine';

jest.mock('../src/middleware/auth', () => ({
  authenticateToken: (req: any, res: any, next: any) => {
    if (!req.headers.authorization) return res.sendStatus(401);
    req.user = { userId: 17, role: 'admin' };
    next();
  },
}));
jest.mock('../src/modules/admin-alerts/engine', () => ({
  isAlertAdministrator: jest.fn(), getAdminAlerts: jest.fn(), setAdminAlertPreference: jest.fn(),
}));

const app = express().use(express.json()).use('/api/admin/alerts', adminAlertsRouter);
const path = '/api/admin/alerts';
const read = () => request(app).get(path).set('Authorization', 'Bearer test');
const update = (body: object) => request(app).patch(path + '/preferences').set('Authorization', 'Bearer test').send(body);

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(isAlertAdministrator).mockResolvedValue(true);
  const snapshot = { signalStatus: { onec_unavailable:'ok', order_export_stalled:'ok' }, incidents: [], preferences: [], rules: [] as unknown as Awaited<ReturnType<typeof getAdminAlerts>>['rules'], checkedAt: null };
  jest.mocked(getAdminAlerts).mockResolvedValue(snapshot);
  jest.mocked(setAdminAlertPreference).mockResolvedValue(snapshot);
});

test('requires authentication and a current administrative profile for reads and changes', async () => {
  await request(app).get(path).expect(401);
  jest.mocked(isAlertAdministrator).mockResolvedValue(false);
  await request(app).get(path + '/access').set('Authorization', 'Bearer test').expect(200, { allowed: false });
  await read().expect(403);
  await update({ scope: 'all', mode: 'disabled' }).expect(403);
  expect(getAdminAlerts).not.toHaveBeenCalled();
  expect(setAdminAlertPreference).not.toHaveBeenCalled();
});

test('returns a private snapshot, changes only the requesting administrator and refreshes it', async () => {
  await read().expect('Cache-Control', /no-store/).expect(200);
  await update({ scope: 'order_export_stalled', mode: 'snoozed', minutes: 60 }).expect(200);
  expect(setAdminAlertPreference).toHaveBeenCalledWith(17, 'order_export_stalled', 'snoozed', 60);
  expect(getAdminAlerts).toHaveBeenCalledTimes(1);
});

test.each([
  { scope: 'all', mode: 'snoozed' }, { scope: 'all', mode: 'snoozed', minutes: 0 },
  { scope: 'all', mode: 'snoozed', minutes: 1.5 }, { scope: 'all', mode: 'snoozed', minutes: 43201 },
  { scope: 'all', mode: 'disabled', userId: 99 }, { scope: 'all', mode: 'enabled', minutes: 60 },
  { scope: 'unknown', mode: 'enabled' },
])('rejects invalid or cross-user settings', async body => {
  await update(body).expect(400);
  expect(setAdminAlertPreference).not.toHaveBeenCalled();
});

/** Disposable local PostgreSQL with real SQL/lease behavior and an isolated 1C HTTP transport. */
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';

const url = new URL(process.env.ADMIN_ALERT_TEST_DATABASE_URL || 'invalid://missing');
if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.pathname.endsWith('_test') || url.search) {
  throw new Error('Use a disposable local ADMIN_ALERT_TEST_DATABASE_URL ending in _test.');
}
const socket = process.env.ADMIN_ALERT_TEST_LOCAL_SOCKET;
if (socket && !/^\/tmp\/lp-admin-alert-signal-test\.[A-Za-z0-9]+$/.test(socket)) throw new Error('Invalid local test socket');
const schema = 'signals_' + randomBytes(8).toString('hex');
const sql = new Pool({ host: socket || url.hostname, user: url.username || undefined, password: url.password || undefined,
  port: Number(url.port) || 5432, database: url.pathname.slice(1), options: '-c search_path=' + schema });
jest.doMock('../src/prisma/client', () => ({ pool: sql }));
const { collectAdminAlertSignals }: typeof import('../src/modules/admin-alerts/signals') = require('../src/modules/admin-alerts/signals');
const { getOnecLpAppUsers }: typeof import('../src/modules/onec/onec.lpApp.client') = require('../src/modules/onec/onec.lpApp.client');
const fetchMock = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
const originalFetch = global.fetch;
const pingOk = () => Response.json({ status: 'success' });
let initialized = false;
beforeAll(async () => {
  await sql.query('CREATE SCHEMA ' + schema);
  initialized = true;
  await sql.query(`CREATE TABLE "User" (id integer PRIMARY KEY);
    CREATE TABLE "ClientOrderSubmission" ("userId" integer, "clientOrderId" text, state text, "acceptedAt" timestamp);
    CREATE TABLE "Order" (id text, guid text, "createdByUserId" int, "clientOrderId" text, source text, status text,
      "syncState" text,"queuedAt" timestamp,"submitRequestedAt" timestamp,"cancelRequestedAt" timestamp,
      "createdAt" timestamp,"updatedAt" timestamp);`);
  await sql.query(readFileSync('prisma/migrations/20261129120000_admin_operational_alerts/migration.sql', 'utf8'));
  global.fetch = fetchMock;
  process.env.ONEC_LP_APP_BASE_URL = 'https://fixture.invalid/test/hs/lp-app';
  process.env.ONEC_LP_APP_API_KEY = 'fixture-api-key';
});
beforeEach(async () => {
  fetchMock.mockReset().mockImplementation(async () => pingOk());
  await sql.query('TRUNCATE "AdminAlertOnecObservation", "ClientOrderSubmission", "Order"');
});
afterAll(async () => {
  global.fetch = originalFetch;
  try { if (initialized) await sql.query('DROP SCHEMA ' + schema + ' CASCADE'); }
  finally { await sql.end(); }
});

test('one bounded authenticated ping for concurrent quiet replicas, with stale evidence rechecked and HTML rejected', async () => {
  const results = await Promise.all(Array.from({length: 6}, () => collectAdminAlertSignals()));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(results.every(r => r.onec_unavailable.status === 'ok')).toBe(true);
  expect((await collectAdminAlertSignals()).onec_unavailable.status).toBe('ok');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await sql.query('UPDATE "AdminAlertOnecObservation" SET "observedAt"=now()-interval \'31 minutes\', "probeAfter"=now()');
  fetchMock.mockResolvedValueOnce(new Response('<html>login</html>'));
  expect((await collectAdminAlertSignals()).onec_unavailable.status).toBe('problem');
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test('an authentication rejection inhibits additional probes, normal authenticated traffic records recovery', async () => {
  fetchMock.mockResolvedValueOnce(new Response('internal fixture server message', {status:401}));
  const { onec_unavailable } = await collectAdminAlertSignals();
  expect(onec_unavailable).toMatchObject({status:'problem', detail:expect.stringContaining('авторизац')});
  expect(onec_unavailable.detail).not.toContain('fixture');
  const [row] = (await sql.query('SELECT "probeAfter"-"observedAt" AS wait FROM "AdminAlertOnecObservation"')).rows;
  expect(row.wait.minutes).toBe(30);
  for (let i = 0; i < 3; i++) expect((await collectAdminAlertSignals()).onec_unavailable.status).toBe('problem');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await getOnecLpAppUsers();
  // The passive observer is deliberately off the HTTP response path.
  for (let i = 0; i < 20; i++) {
    if ((await collectAdminAlertSignals()).onec_unavailable.status === 'ok') break;
  }
  expect((await collectAdminAlertSignals()).onec_unavailable.status).toBe('ok');
  expect(fetchMock).toHaveBeenCalledTimes(2);
  fetchMock.mockResolvedValueOnce(new Response(null,{status:403}));
  await expect(getOnecLpAppUsers()).rejects.toHaveProperty('upstreamStatus',403);
  expect((await collectAdminAlertSignals()).onec_unavailable.status).toBe('ok');
});

test('counts overdue accepted/processing/retrying documents and pending ACKs once and excludes terminal or new work', async () => {
  await sql.query(`INSERT INTO "ClientOrderSubmission" SELECT 9,id,state,(now() AT TIME ZONE 'UTC') - age FROM (VALUES
    ('shared','PROCESSING',interval '31 minutes'), ('retry','RETRY',interval '14 minutes'),
    ('queue-after-inbox','QUEUED',interval '2 days'), ('rejected','REJECTED',interval '2 hours'),
    ('business','NEEDS_REVIEW',interval '14 minutes'), ('fresh','ACCEPTED',interval '1 minute')) s(id,state,age);
    INSERT INTO "Order"(id,guid,"createdByUserId","clientOrderId",source,status,"syncState","queuedAt","cancelRequestedAt","updatedAt")
      SELECT id,id,9,id,source,status,state,now() AT TIME ZONE 'UTC' - interval '40 minutes',
        (now() AT TIME ZONE 'UTC') - cancel_age,now() AT TIME ZONE 'UTC' FROM (VALUES
      ('shared','MANAGER_APP','QUEUED','QUEUED',null::interval), ('draft','MANAGER_APP','DRAFT','DRAFT',null),
      ('done','MANAGER_APP','SENT_TO_1C','SYNCED',null), ('stock','MANAGER_APP','QUEUED','ERROR',null),
      ('market','MARKETPLACE_CLIENT','QUEUED','QUEUED',null), ('cancel','MANAGER_APP','CANCELLED','CANCEL_REQUESTED',interval '11 minutes'),
      ('fresh-cancel','MANAGER_APP','CANCELLED','CANCEL_REQUESTED',interval '1 minute')) t(id,source,status,state,cancel_age)`);
  expect((await collectAdminAlertSignals()).order_export_stalled).toEqual({
    status:'problem', detail:'Заказов в очереди дольше 10 мин: 3. Максимальное ожидание — 40 мин.' });
  await sql.query('TRUNCATE "ClientOrderSubmission","Order"');
  expect((await collectAdminAlertSignals()).order_export_stalled.status).toBe('ok');
});

test('failed reads do not clear an incident or fall back to uncontrolled HTTP calls', async () => {
  await sql.query('ALTER TABLE "Order" RENAME TO unavailable_order; ALTER TABLE "AdminAlertOnecObservation" RENAME TO unavailable_sample');
  try {
    const result = await collectAdminAlertSignals();
    expect(result.onec_unavailable.status).toBe('unknown');
    expect(result.order_export_stalled.status).toBe('unknown');
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    await sql.query('ALTER TABLE unavailable_order RENAME TO "Order"; ALTER TABLE unavailable_sample RENAME TO "AdminAlertOnecObservation"');
  }
});

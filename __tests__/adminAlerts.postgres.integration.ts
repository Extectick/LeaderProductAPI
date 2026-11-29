/** Run against a disposable local PostgreSQL using ADMIN_ALERT_TEST_DATABASE_URL.
 * The fixture creates its own schema, uses the actual migration and replaces only the push transport. */
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { AlertStatus } from '../src/modules/admin-alerts/rules';

const url = new URL(process.env.ADMIN_ALERT_TEST_DATABASE_URL || 'invalid://missing');
if (!['127.0.0.1','localhost','[::1]'].includes(url.hostname) || !url.pathname.endsWith('_test')) {
  throw new Error('A disposable local ADMIN_ALERT_TEST_DATABASE_URL ending in _test is required');
}
const schema = 'alerts_' + randomBytes(8).toString('hex');
const sql = new Pool({connectionString:url.toString(), options:'-c search_path='+schema});
const push = jest.fn().mockResolvedValue({ok:true});
jest.doMock('../src/prisma/client', () => ({pool:sql}));
jest.doMock('../src/services/pushService', () => ({sendPushToUser:push}));
const engine: typeof import('../src/modules/admin-alerts/engine') = require('../src/modules/admin-alerts/engine');

let initialized = false;
beforeAll(async () => {
  await sql.query('CREATE SCHEMA '+schema);
  initialized = true;
  await sql.query(`CREATE TABLE "Role" (id integer PRIMARY KEY,name text,"parentRoleId" integer);
    CREATE TABLE "User" (id integer PRIMARY KEY,"roleId" integer,"isActive" boolean DEFAULT true,
     "deletedAt" timestamptz,"currentProfileType" text DEFAULT 'EMPLOYEE',"profileStatus" text DEFAULT 'ACTIVE');
    CREATE TABLE "EmployeeProfile" ("userId" integer PRIMARY KEY,status text);
    CREATE TABLE "DeviceToken" ("userId" integer);
    CREATE TABLE "UserNotificationSettings" ("userId" integer PRIMARY KEY,"inAppNotificationsEnabled" boolean);
    INSERT INTO "Role" VALUES (1,'admin',NULL),(2,'manager',NULL),(3,'it',1);
    INSERT INTO "User"(id,"roleId") VALUES (11,1),(12,3),(13,2),(14,1),(15,1),(16,1),(17,1);
    INSERT INTO "EmployeeProfile" SELECT id,'ACTIVE' FROM "User";
    INSERT INTO "DeviceToken" SELECT id FROM "User";
    UPDATE "EmployeeProfile" SET status='BLOCKED' WHERE "userId"=14;
    UPDATE "User" SET "profileStatus"='BLOCKED' WHERE id=15;
    UPDATE "User" SET "currentProfileType"='CLIENT' WHERE id=16;
    INSERT INTO "UserNotificationSettings" VALUES (17,false);`);
  await sql.query(readFileSync('prisma/migrations/20261129120000_admin_operational_alerts/migration.sql','utf8'));
});
afterAll(async () => {
  try { if (initialized) await sql.query('DROP SCHEMA '+schema+' CASCADE'); }
  finally { await sql.end(); }
});

test('cycles with concurrent workers, live permissions, root correlation, delivery retry and per-user scopes', async () => {
  // All timestamps are near real database time. Advancing the source clock avoids sleeping for debounce/grace.
  const base = Date.now() - 60_000;
  const check = (offset:number, onec:AlertStatus, orders:AlertStatus) => engine.evaluateAdminAlerts({
    observedAt:new Date(base + offset),onec_unavailable:{status:onec,detail:'Связь с 1С'},
    order_export_stalled:{status:orders,detail:'Есть ожидающие отправки заказы'},
  });
  const collect = () => engine.getAdminAlerts(11);
  const drain = () => Promise.all([engine.deliverAdminAlertPushes(),engine.deliverAdminAlertPushes()]);
  expect(await Promise.all([11,12,13,14,15,16,17].map(engine.isAlertAdministrator))).toEqual([true,true,false,false,false,false,true]);
  await engine.setAdminAlertPreference(12,'onec_unavailable','disabled');
  await check(0,'problem','problem');
  expect((await collect()).incidents).toHaveLength(0);
  await Promise.all([check(35_000,'problem','problem'),check(35_000,'problem','problem')]);
  await drain();
  expect(push.mock.calls.map(c=>c[0])).toEqual([11]);
  expect((await collect()).incidents.map(i=>i.trigger)).toEqual(['onec_unavailable']);
  await check(60_000,'problem','problem');
  await drain();
  expect(push).toHaveBeenCalledTimes(1);
  await engine.setAdminAlertPreference(12,'all','snoozed',60);
  await engine.setAdminAlertPreference(12,'onec_unavailable','enabled');
  await drain();
  expect(push).toHaveBeenCalledTimes(1);

  await check(90_000,'ok','problem');
  await check(350_000,'ok','problem');
  expect((await collect()).incidents.filter(i=>i.status==='open')).toHaveLength(0);
  await check(395_000,'ok','problem');
  const queue = (await collect()).incidents[0];
  expect(queue).toMatchObject({trigger:'order_export_stalled',status:'open'});
  // A role revocation after enqueue is effective before the next push attempt.
  await sql.query('UPDATE "User" SET "isActive"=false WHERE id=11');
  await drain();
  expect(push).toHaveBeenCalledTimes(1);
  await sql.query('UPDATE "User" SET "isActive"=true WHERE id=11');
  await check(400_000,'unknown','problem');
  expect((await collect()).incidents[0].suppressedBy).toBe('onec_unavailable');
  await drain();
  expect(push).toHaveBeenCalledTimes(1);
  await check(410_000,'ok','problem');
  push.mockResolvedValueOnce({ok:false});
  await drain();
  expect(push).toHaveBeenCalledTimes(2);
  await drain();
  expect(push).toHaveBeenCalledTimes(2);
  await sql.query('UPDATE "AdminAlertDelivery" SET "availableAt"=now() WHERE "incidentId"=$1 AND "userId"=11',[queue.id]);
  await drain();
  expect(push).toHaveBeenCalledTimes(3);
  expect(push.mock.calls[1]).toEqual(push.mock.calls[2]);
  expect(push.mock.calls[2][1]).toMatchObject({data:{type:'ADMIN_ALERT',recipientUserId:11,incidentId:queue.id}});

  // Expiry immediately exposes an active incident, without replaying the previous resolved root alert.
  await sql.query('UPDATE "AdminAlertPreference" SET "mutedUntil"=now()-interval \'1 second\' WHERE "userId"=12');
  await drain();
  expect(push).toHaveBeenCalledTimes(4);
  expect(push.mock.calls[3]).toMatchObject([12,{data:{trigger:'order_export_stalled'}}]);
  await check(420_000,'ok','ok');
  await check(418_000,'problem','problem');
  expect((await collect()).incidents.filter(i=>i.status==='open')).toHaveLength(0);
  await drain();
  expect(push).toHaveBeenCalledTimes(4);
});

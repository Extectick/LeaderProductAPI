import { randomUUID } from 'node:crypto';
import { PoolClient } from 'pg';
import { pool } from '../../prisma/client';
import { sendPushToUser } from '../../services/pushService';
import { alertRules, AlertMode, AlertScope, AlertTrigger, AdminAlertSample, evaluateSignals, MonitorState } from './rules';

export type { AlertMode, AlertScope, AlertTrigger, AdminAlertSample } from './rules';
export { alertRules } from './rules';

const scopes: AlertScope[] = ['all', ...alertRules.map(rule => rule.trigger)];
// Walk down from the admin roles, including users whose primary role inherits administrator access.
const eligibleAdmins = `WITH RECURSIVE admin_roles AS (
    SELECT id FROM "Role" WHERE lower(name) IN ('admin','administrator')
    UNION SELECT r.id FROM "Role" r JOIN admin_roles parent ON r."parentRoleId" = parent.id
  )
  SELECT u.id FROM "User" u JOIN admin_roles ar ON ar.id = u."roleId"
  JOIN "EmployeeProfile" e ON e."userId" = u.id AND e.status = 'ACTIVE'
  WHERE u."isActive" AND u."deletedAt" IS NULL AND u."profileStatus" <> 'BLOCKED'
    AND (u."currentProfileType" IS NULL OR u."currentProfileType" = 'EMPLOYEE')`;

export async function isAlertAdministrator(userId: number) {
  const result = await pool.query(`SELECT 1 FROM (${eligibleAdmins}) a WHERE a.id=$1`, [userId]);
  return !!result.rowCount;
}

async function syncIncident(db: PoolClient, trigger: AlertTrigger, action: 'open' | 'resolve' | 'hold',
    detail: string, observedAt: Date, suppressed: boolean) {
  const suppressedBy = suppressed ? 'onec_unavailable' : null;
  if (action === 'open') {
    await db.query(`INSERT INTO "AdminAlertIncident" (trigger,detail,"openedAt","suppressedBy") VALUES ($1,$2,$3,$4)
      ON CONFLICT (trigger) WHERE "resolvedAt" IS NULL DO UPDATE
      SET detail=EXCLUDED.detail,"suppressedBy"=EXCLUDED."suppressedBy"`, [trigger,detail.slice(0,500),observedAt,suppressedBy]);
  } else if (action === 'resolve') {
    await db.query(`UPDATE "AdminAlertIncident" SET "resolvedAt"=$2 WHERE trigger=$1 AND "resolvedAt" IS NULL`, [trigger, observedAt]);
  } else {
    await db.query(`UPDATE "AdminAlertIncident" SET "suppressedBy"=$2
      WHERE trigger=$1 AND "resolvedAt" IS NULL AND "suppressedBy" IS DISTINCT FROM $2`, [trigger,suppressedBy]);
  }
}

export async function evaluateAdminAlerts(sample: AdminAlertSample) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const previous = (await db.query<MonitorState>('SELECT * FROM "AdminAlertMonitor" WHERE id=1 FOR UPDATE')).rows[0];
    if (!previous) throw new Error('Admin alert monitor is not initialized');
    const open = await db.query(`SELECT 1 FROM "AdminAlertIncident" WHERE trigger='onec_unavailable' AND "resolvedAt" IS NULL`);
    const plan = evaluateSignals(previous, sample, !!open.rowCount);
    if (plan) {
      const root = sample.onec_unavailable;
      const queue = sample.order_export_stalled;
      await db.query(`UPDATE "AdminAlertMonitor" SET "checkedAt"=$1,"failureSince"=$2,"queueGraceUntil"=$3,"onecStatus"=$4,"queueStatus"=$5 WHERE id=1`,
        [sample.observedAt, plan.failureSince, plan.queueGraceUntil, root.status, queue.status]);
      await syncIncident(db, 'onec_unavailable', root.status === 'ok' ? 'resolve' : plan.rootConfirmed ? 'open' : 'hold',
        root.detail, sample.observedAt, false);
      // When a root outage is active, never create a new secondary alert. Retain an existing one for reevaluation.
      const queueAction = queue.status === 'ok' ? 'resolve' : queue.status === 'problem' && !plan.queueSuppressed ? 'open' : 'hold';
      await syncIncident(db, 'order_export_stalled', queueAction, queue.detail, sample.observedAt, plan.queueSuppressed);
      // A recipient can resume during an ongoing incident; closed episodes never generate delayed pushes.
      await db.query(`INSERT INTO "AdminAlertDelivery" ("incidentId","userId")
        SELECT i.id,a.id FROM "AdminAlertIncident" i CROSS JOIN (${eligibleAdmins}) a
        WHERE i."resolvedAt" IS NULL AND i."suppressedBy" IS NULL
        AND EXISTS (SELECT 1 FROM "DeviceToken" t WHERE t."userId"=a.id)
        ON CONFLICT DO NOTHING`);
      await db.query(`DELETE FROM "AdminAlertIncident" WHERE "resolvedAt" < now() - interval '90 days'`);
    }
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export async function getAdminAlerts(userId: number) {
  const [incidents, preferences, monitor] = await Promise.all([
    pool.query(`SELECT id,trigger,CASE WHEN "resolvedAt" IS NULL THEN 'open' ELSE 'resolved' END AS status,
      "openedAt","resolvedAt",detail,"suppressedBy" FROM "AdminAlertIncident"
      ORDER BY ("resolvedAt" IS NULL) DESC,"openedAt" DESC,id DESC LIMIT 50`),
    pool.query(`SELECT scope,mode,"mutedUntil" FROM "AdminAlertPreference" WHERE "userId"=$1 AND ("mutedUntil" IS NULL OR "mutedUntil">now())`, [userId]),
    pool.query('SELECT "checkedAt","onecStatus","queueStatus" FROM "AdminAlertMonitor" WHERE id=1'),
  ]);
  return {
    checkedAt: monitor.rows[0]?.checkedAt ?? null,
    signalStatus: { onec_unavailable: monitor.rows[0]?.onecStatus ?? 'unknown', order_export_stalled: monitor.rows[0]?.queueStatus ?? 'unknown' },
    incidents: incidents.rows,
    preferences: scopes.map(scope => preferences.rows.find(p => p.scope === scope) ?? {scope,mode:'enabled',mutedUntil:null}),
    rules: alertRules,
  };
}

export async function setAdminAlertPreference(userId: number, scope: AlertScope, mode: AlertMode, minutes?: number) {
  if (!scopes.includes(scope) || !['enabled','disabled','snoozed'].includes(mode) ||
     (mode === 'snoozed' && (!Number.isSafeInteger(minutes) || minutes! < 1 || minutes! > 43_200))) {
    throw Object.assign(new Error('Недопустимая настройка уведомлений'), {status:400});
  }
  if (mode === 'enabled') {
    await pool.query('DELETE FROM "AdminAlertPreference" WHERE "userId"=$1 AND scope=$2', [userId,scope]);
  } else {
    await pool.query(`INSERT INTO "AdminAlertPreference" ("userId",scope,mode,"mutedUntil")
      VALUES ($1,$2,$3,now() + $4::int * interval '1 minute')
      ON CONFLICT ("userId",scope) DO UPDATE SET mode=EXCLUDED.mode,"mutedUntil"=EXCLUDED."mutedUntil"`,
      [userId,scope,mode,mode === 'snoozed' ? minutes : null]);
  }
  return getAdminAlerts(userId);
}

type Delivery = {incidentId:number;userId:number;trigger:AlertTrigger;detail:string};
// Re-evaluate permissions, personal mutes, root suppression and data freshness at dispatch, not just at enqueue time.
const deliverable = `
  FROM "AdminAlertDelivery" d
  JOIN "AdminAlertIncident" i ON i.id = d."incidentId"
  JOIN (${eligibleAdmins}) a ON a.id = d."userId"
  JOIN "AdminAlertMonitor" m ON m.id=1
  LEFT JOIN "UserNotificationSettings" settings ON settings."userId"=d."userId"
  WHERE d."sentAt" IS NULL AND i."resolvedAt" IS NULL AND i."suppressedBy" IS NULL
    AND m."checkedAt" > now() - interval '5 minutes'
    AND ((i.trigger='onec_unavailable' AND m."onecStatus"='problem') OR
      (i.trigger='order_export_stalled' AND m."onecStatus"='ok' AND m."queueStatus"='problem'))
    AND coalesce(settings."inAppNotificationsEnabled",true)
    AND NOT EXISTS (SELECT 1 FROM "AdminAlertPreference" p WHERE p."userId"=d."userId" AND p.scope IN ('all',i.trigger)
      AND (p.mode='disabled' OR p."mutedUntil">now()))`;

export async function deliverAdminAlertPushes() {
  for (let n = 0; n < 25; n++) {
    const lease = randomUUID();
    const claim = await pool.query<Delivery>(`WITH next AS (
      SELECT d."incidentId",d."userId",i.trigger,i.detail ${deliverable} AND d."availableAt"<=now()
      ORDER BY d."availableAt",i.id,d."userId" LIMIT 1 FOR UPDATE OF d SKIP LOCKED
    ) UPDATE "AdminAlertDelivery" d SET "leaseId"=$1,"availableAt"=now()+interval '5 minutes',attempts=attempts+1
    FROM next WHERE d."incidentId"=next."incidentId" AND d."userId"=next."userId" RETURNING next.*`, [lease]);
    const row = claim.rows[0];
    if (!row) break;
    const title = alertRules.find(rule => rule.trigger === row.trigger)!.title;
    // Expo delivery is at least once across a network failure; a stable Android tag coalesces uncertain retries.
    const tag = 'admin-alert-' + row.incidentId;
    const result = await sendPushToUser(row.userId, {
      title, body:row.detail, channelId:'admin-alerts', collapseId:tag, tag,
      data:{type:'ADMIN_ALERT',recipientUserId:row.userId,incidentId:row.incidentId,trigger:row.trigger}, ttl:300,
    });
    await pool.query(`UPDATE "AdminAlertDelivery" SET "sentAt"=CASE WHEN $4 THEN now() ELSE NULL END,"leaseId"=NULL,
      "availableAt"=now() + least(3600,60*(1<<least(6,attempts-1))) * interval '1 second'
      WHERE "incidentId"=$1 AND "userId"=$2 AND "leaseId"=$3`, [row.incidentId,row.userId,lease,result.ok]);
  }
}

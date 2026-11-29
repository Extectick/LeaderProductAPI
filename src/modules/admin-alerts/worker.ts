import { pool } from '../../prisma/client';
import { deliverAdminAlertPushes, evaluateAdminAlerts } from './engine';
import { collectAdminAlertSignals } from './signals';

const intervalMs = 60_000;
let timer: NodeJS.Timeout | undefined;
let running = false;
let generation = 0;

// One sampler across API replicas. A concurrent replica observing a pending probe
// has no new evidence and must not reset another replica's failure confirmation.
async function sampleIfDue(current: number) {
  const client = await pool.connect();
  const lockName = 'admin-operational-alert-sampler';
  let locked = false;
  let discard = false;
  try {
    locked = (await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [lockName])).rows[0].locked;
    if (!locked) return;
    const { rows } = await client.query(`SELECT "checkedAt" IS NULL OR "checkedAt" <= now() - interval '55 seconds' AS due
      FROM "AdminAlertMonitor" WHERE id=1`);
    if (!rows[0]?.due || generation !== current) return;
    const observation = await collectAdminAlertSignals();
    if (generation === current) await evaluateAdminAlerts(observation);
  } finally {
    if (locked) {
      try { await client.query('SELECT pg_advisory_unlock(hashtext($1))', [lockName]); }
      catch { discard = true; }
    }
    client.release(discard);
  }
}

export function startAdminAlertMonitor() {
  if (running) return;
  running = true;
  const current = ++generation;
  const check = async () => {
    try {
      await sampleIfDue(current);
      if (generation !== current) return;
      await deliverAdminAlertPushes();
    } catch (error) {
      // Downstream errors can include private service URLs or provider payloads.
      console.warn('[admin-alerts] monitor cycle failed', { type: error instanceof Error ? error.name : 'unknown' });
    } finally {
      if (generation === current) timer = setTimeout(check, intervalMs).unref();
    }
  };
  timer = setTimeout(check, 5_000).unref();
}

export function stopAdminAlertMonitor() {
  running = false;
  generation++;
  clearTimeout(timer);
  timer = undefined;
}

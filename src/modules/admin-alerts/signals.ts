import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pool } from '../../prisma/client';
import { OnecLpAppConfigError, OnecLpAppHttpError, pingOnecLpApp } from '../onec/onec.lpApp.client';
import { setOnecResponseObserver, type OnecOutcome } from './onecObservations';

const minute = 60_000;
const authQuietMs = 30 * minute;
const pendingMinutes = 10;
const ok = (detail: string) => ({ status: 'ok' as const, detail });
const problem = (detail: string) => ({ status: 'problem' as const, detail });
const unknown = (detail: string) => ({ status: 'unknown' as const, detail });

type Observation = { outcome: OnecOutcome | null; observedAt: Date | null };
type LocalSample = { target: string; outcome: OnecOutcome; at: number };
let published: LocalSample | undefined;

function targetKey() {
  return createHash('sha256')
    .update((process.env.ONEC_LP_APP_BASE_URL ?? '').trim().replace(/\/+$/, ''))
    .update('\0').update((process.env.ONEC_LP_APP_BASIC_USER ?? '').trim()).digest('hex');
}

function freshness(outcome: OnecOutcome) {
  return outcome === 'auth' ? authQuietMs : minute;
}

async function saveObservation(target: string, outcome: OnecOutcome, startedAt: number) {
  const completedAt = Date.now();
  // An older, slower HTTP operation must not overwrite a newer observation from this or another API.
  await pool.query(`INSERT INTO "AdminAlertOnecObservation" AS old (target,outcome,"observedAt","probeAfter")
    VALUES ($1,$2,$3,$4) ON CONFLICT (target) DO UPDATE SET outcome=EXCLUDED.outcome,
    "observedAt"=EXCLUDED."observedAt", "probeAfter"=EXCLUDED."probeAfter"
    WHERE old."observedAt" IS NULL OR old."observedAt" <= $5`,
    [target, outcome, new Date(completedAt), new Date(completedAt + freshness(outcome)), new Date(startedAt)]);
}

function observeTraffic(outcome: 'available' | 'auth', startedAt: number) {
  const at = Date.now();
  // Very old in-flight responses cannot be used as the current health check.
  if (at - startedAt >= minute) return;
  const target = targetKey();
  if (published?.target === target && (published.at > startedAt ||
      (published.outcome === outcome && startedAt - published.at < 30_000))) return;
  const sample = { outcome, at: startedAt, target };
  published = sample;
  void saveObservation(target, outcome, startedAt).catch(() => {
    // Do not retry on the hot HTTP path. The next monitoring tick can refresh this observation.
  });
}

async function readObservation(target: string) {
  const { rows } = await pool.query<Observation>(
    'SELECT outcome,"observedAt" FROM "AdminAlertOnecObservation" WHERE target=$1', [target]);
  const sample = rows[0];
  if (!sample?.outcome || !sample.observedAt) return null;
  const age = Date.now() - sample.observedAt.getTime();
  return age >= 0 && age < freshness(sample.outcome) ? sample.outcome : null;
}

async function sampleOnec() {
  const target = targetKey();
  const recent = await readObservation(target);
  if (recent) return recent;

  // Reserve the only probe before contacting 1C. Abandoned claims expire after the HTTP deadline.
  const configured = Number(process.env.ONEC_LP_APP_PING_TIMEOUT_MS);
  const pingTimeoutMs = Number.isFinite(configured) && configured > 0 ? configured : 5_000;
  const { rowCount } = await pool.query(`INSERT INTO "AdminAlertOnecObservation" AS old (target,"probeAfter")
    VALUES ($1,clock_timestamp()+$2::double precision * interval '1 millisecond')
    ON CONFLICT (target) DO UPDATE SET "probeAfter"=EXCLUDED."probeAfter"
    WHERE old."probeAfter" IS NULL OR old."probeAfter" <= clock_timestamp() RETURNING target`,
    [target, Math.max(15_000, pingTimeoutMs + 5_000)]);
  if (!rowCount) {
    // A simultaneous tick on another replica must see the same completed probe. Returning an
    // immediate unknown here could reset the incident debounce on every tick of a real outage.
    const deadline = Date.now() + Math.min(15_000, pingTimeoutMs + 1_000);
    let waitMs = 100;
    while (Date.now() < deadline) {
      const shared = await readObservation(target);
      if (shared) return shared;
      await delay(Math.min(waitMs, Math.max(0, deadline - Date.now())));
      waitMs = Math.min(waitMs * 2, 1_000);
    }
    return readObservation(target);
  }

  const startedAt = Date.now();
  let outcome: OnecOutcome;
  try {
    // Installed LP App extension returns {status: "success", ...}; 200 + HTML is not a valid ping.
    const reply = await pingOnecLpApp();
    outcome = reply?.status === 'success' ? 'available' : 'invalid_response';
  } catch (error) {
    if (error instanceof OnecLpAppConfigError) outcome = 'config';
    else if (error instanceof OnecLpAppHttpError && [401, 403].includes(error.upstreamStatus)) outcome = 'auth';
    else outcome = 'unavailable';
  }
  await saveObservation(target, outcome, startedAt);
  return readObservation(target);
}

function onecSignal(outcome: OnecOutcome | null) {
  switch (outcome) {
    case 'available': return ok('Сервис 1С отвечает.');
    case 'auth': return problem('Сервис 1С отклонил авторизацию интеграции. Проверьте служебную учётную запись и ключ публикации.');
    case 'config': return problem('Параметры подключения к сервису 1С не настроены.');
    case 'invalid_response': return problem('Публикация 1С вернула неожиданный ответ на проверку связи.');
    case 'unavailable': return problem('Проверка связи с сервисом 1С завершилась ошибкой.');
    default: return unknown('Актуальный результат проверки связи ещё не получен.');
  }
}

async function sampleQueue() {
  // Both hand-off stages can briefly contain the same order. Use the immutable intake identity
  // and the original queued timestamp; retrying updates updatedAt/sourceUpdatedAt every few minutes.
  const { rows } = await pool.query<{ overdue: number; age: number | null }>(`WITH pending AS (
    SELECT "userId", "clientOrderId", "acceptedAt" AS since
    FROM "ClientOrderSubmission" WHERE state IN ('ACCEPTED','PROCESSING','RETRY')
    UNION ALL
    SELECT "createdByUserId", COALESCE("clientOrderId", 'legacy-server:' || guid, 'order:' || id),
      CASE WHEN "syncState"='CANCEL_REQUESTED' THEN COALESCE("cancelRequestedAt","updatedAt")
           ELSE COALESCE("queuedAt","submitRequestedAt","createdAt") END
    FROM "Order" WHERE source='MANAGER_APP' AND
      ((status='QUEUED' AND "syncState"='QUEUED') OR (status='CANCELLED' AND "syncState"='CANCEL_REQUESTED'))
  ), late AS (
    SELECT "userId","clientOrderId",MIN(since) AS since FROM pending
    WHERE since <= (now() AT TIME ZONE 'UTC') - $1::int * interval '1 minute'
    GROUP BY "userId","clientOrderId"
  ) SELECT count(*)::int AS overdue,
    FLOOR(EXTRACT(EPOCH FROM ((now() AT TIME ZONE 'UTC')-MIN(since)))/60)::int AS age FROM late`,
    [pendingMinutes]);
  const { overdue, age } = rows[0];
  return overdue === 0 ? ok('Заказов с просроченной отправкой нет.')
    : problem(`Заказов в очереди дольше ${pendingMinutes} мин: ${overdue}. Максимальное ожидание — ${age} мин.`);
}

export async function collectAdminAlertSignals() {
  setOnecResponseObserver(observeTraffic);
  const [onec, queue] = await Promise.all([
    sampleOnec().then(onecSignal).catch(() => onecSignal(null)),
    sampleQueue().catch(() => unknown('Не удалось проверить очередь отправки заказов.')),
  ]);
  return { observedAt: new Date(), onec_unavailable: onec, order_export_stalled: queue };
}

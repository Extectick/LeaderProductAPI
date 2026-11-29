export const alertRules = [
  {
    trigger: 'onec_unavailable',
    title: '1С недоступна',
    description: 'Мониторинг фиксирует недоступность 1С повторно через 30 секунд или позже.',
  },
  {
    trigger: 'order_export_stalled',
    title: 'Остановилась отправка заказов',
    description: 'При доступной 1С заказы ожидают отправки 10 минут или дольше. После восстановления связи очереди даётся 5 минут.',
  },
] as const;

export type AlertTrigger = typeof alertRules[number]['trigger'];
export type AlertScope = AlertTrigger | 'all';
export type AlertMode = 'enabled' | 'disabled' | 'snoozed';
export type AlertStatus = 'problem' | 'ok' | 'unknown';
export type AlertSignal = { status: AlertStatus; detail: string };
export type AdminAlertSample = Record<AlertTrigger, AlertSignal> & { observedAt: Date };

export type MonitorState = {
  checkedAt: Date | null;
  failureSince: Date | null;
  queueGraceUntil: Date | null;
  onecStatus: AlertStatus;
  queueStatus: AlertStatus;
};

const MIN_CONFIRMATION_MS = 30_000;
const FRESH_SAMPLE_MS = 5 * 60_000;
const QUEUE_GRACE_MS = 5 * 60_000;

/** Unknown or stale observations can hold an existing incident, but cannot confirm a transition. */
export function evaluateSignals(previous: MonitorState, sample: AdminAlertSample, rootOpen: boolean) {
  const now = sample.observedAt.getTime();
  if (previous.checkedAt && now <= previous.checkedAt.getTime()) return null;
  const recent = previous.checkedAt && now - previous.checkedAt.getTime() <= FRESH_SAMPLE_MS;
  const root = sample.onec_unavailable.status;
  const failureSince = root === 'problem'
    ? (recent && previous.onecStatus === 'problem' && previous.failureSince) || sample.observedAt
    : null;
  const rootConfirmed = !!failureSince && now - failureSince.getTime() >= MIN_CONFIRMATION_MS;
  const recovered = root === 'ok' && (rootOpen || previous.onecStatus === 'problem');
  const queueGraceUntil = recovered ? new Date(now + QUEUE_GRACE_MS) : previous.queueGraceUntil;
  const queueSuppressed = root !== 'ok' || !!(queueGraceUntil && queueGraceUntil.getTime() > now);
  return { failureSince, rootConfirmed, queueGraceUntil, queueSuppressed };
}

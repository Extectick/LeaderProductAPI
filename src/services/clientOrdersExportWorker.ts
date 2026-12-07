import {
  OrderEventSource,
  OrderSource,
  OrderStatus,
  OrderSyncState,
  Prisma,
} from '@prisma/client';
import { randomUUID } from 'node:crypto';
import prisma, { pool } from '../prisma/client';
import { stableOrderJson } from '../modules/orders/orderIntegrity';
import { getRedis } from '../lib/redis';
import {
  buildQueuedOrderPayload,
  clientOrderDirectPushLockKey,
  queuedOrderSelect,
type QueuedOrderForExport,
} from '../modules/onec/onec.orderQueuePayload';
import {
  OnecLpAppConfigError,
  OnecLpAppHttpError,
  OnecLpAppNetworkError,
  postOnecLpAppClientOrder,
  putOnecLpAppClientOrder,
  pingOnecLpApp,
} from '../modules/onec/onec.lpApp.client';
import {
  ATOMIC_ORDER_WRITE_PROTOCOL, OnecOrderWriteUncertainError,
  reconcilePreviousOrderWrite, supportsAtomicOrderWrite,
} from '../modules/onec/onec.orderWriteSafety';
import { appendOrderEvent } from '../modules/orders/orderEvents';
import { getLiveClientOrder, getLiveProductsByGuids } from '../modules/clientOrders/clientOrders.onecLive';
import { additionalOrderStockRequired, quantitiesInBaseUnits, sameOrderStockScope } from '../modules/clientOrders/clientOrderAmendments';
import { cancellationDocumentMatches, cancellationDenialMessage, ClientOrderCancellationDenied, deniedCancellationState, readCancelFailurePolicy } from '../modules/clientOrders/clientOrderCancellation';

const LOCK_KEY = 'client-orders:export-worker:lock';
const DEFAULT_INTERVAL_MS = 10_000;
const DEFAULT_LOCK_TTL_MS = 30_000;
const DEFAULT_BATCH_SIZE = 5;
const DEFAULT_BACKOFF_BASE_MS = 10_000;
const DEFAULT_BACKOFF_MAX_MS = 300_000;

let timer: NodeJS.Timeout | null = null;
let wakeupTimer: NodeJS.Timeout | null = null;
let inMemoryLock = false;
let runInFlight = false;
let isStarted = false;
let directPushPausedUntil = 0;
let lastPauseLogAt = 0;

type ExportFailureContext = {
  requestId: string;
  transport: 'POST' | 'PUT_FALLBACK' | 'UNKNOWN';
  payload: unknown;
};

class ClientOrderExportFailure extends Error {
  constructor(
    public readonly cause: unknown,
    public readonly context: ExportFailureContext
  ) {
    super(errorMessage(cause));
    this.name = 'ClientOrderExportFailure';
  }
}

type ClientOrderExportItemError = {
  code: 'INSUFFICIENT_STOCK';
  lineGuid: string | null;
  productGuid: string;
  productName: string;
  requiredBase: number;
  requiredExtra?: number;
  acceptedInOrder?: number;
  available: number;
  message: string;
};

class ClientOrderExportValidationError extends Error {
  constructor(
    message: string,
    public readonly itemErrors: ClientOrderExportItemError[] = []
  ) {
    super(message);
    this.name = 'ClientOrderExportValidationError';
  }
}

function envInt(name: string, fallback: number, min = 1) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw >= min ? Math.trunc(raw) : fallback;
}

function getIntervalMs() {
  return envInt('CLIENT_ORDERS_EXPORT_WORKER_INTERVAL_MS', DEFAULT_INTERVAL_MS, 1000);
}

function getBatchSize() {
  return envInt('CLIENT_ORDERS_EXPORT_BATCH_SIZE', DEFAULT_BATCH_SIZE, 1);
}

function getBackoffMs(attempts: number) {
  if (attempts <= 0) return 0;
  const base = envInt('CLIENT_ORDERS_EXPORT_BACKOFF_BASE_MS', DEFAULT_BACKOFF_BASE_MS, 1000);
  const max = envInt('CLIENT_ORDERS_EXPORT_BACKOFF_MAX_MS', DEFAULT_BACKOFF_MAX_MS, base);
  return Math.min(max, base * 2 ** Math.max(0, attempts - 1));
}

function pauseDirectPush(ms: number, reason: string) {
  const until = Date.now() + ms;
  directPushPausedUntil = Math.max(directPushPausedUntil, until);
  const nowMs = Date.now();
  if (nowMs - lastPauseLogAt > 30_000) {
    lastPauseLogAt = nowMs;
    console.warn('[client-orders-export-worker] direct push paused', {
      pauseMs: ms,
      until: new Date(directPushPausedUntil).toISOString(),
      reason,
    });
  }
}

function pauseDirectPushIfNeeded(error: unknown) {
  if (error instanceof OnecLpAppHttpError && (error.upstreamStatus === 404 || error.upstreamStatus === 405)) {
    pauseDirectPush(
      envInt('CLIENT_ORDERS_EXPORT_UNSUPPORTED_PAUSE_MS', 300_000, 10_000),
      `1C endpoint does not support direct push yet: HTTP ${error.upstreamStatus}`
    );
    return true;
  }
  if (error instanceof OnecLpAppConfigError) {
    pauseDirectPush(
      envInt('CLIENT_ORDERS_EXPORT_CONFIG_ERROR_PAUSE_MS', 60_000, 10_000),
      error.message
    );
    return true;
  }
  return false;
}

function shouldAttempt(order: QueuedOrderForExport, nowMs: number) {
  const attempts = order.exportAttempts ?? 0;
  if (attempts <= 0) return true;
  const lastAttemptAt = order.sourceUpdatedAt ?? order.updatedAt ?? order.queuedAt ?? order.createdAt;
  return nowMs - lastAttemptAt.getTime() >= getBackoffMs(attempts);
}

async function acquireLock() {
  const lockId = randomUUID();
  const ttlMs = envInt('CLIENT_ORDERS_EXPORT_LOCK_TTL_MS', DEFAULT_LOCK_TTL_MS, 5000);

  try {
    const redis = getRedis();
    if (redis.isOpen) {
        const acquired = await redis.set(LOCK_KEY, lockId, { NX: true, PX: ttlMs });
        if (acquired !== 'OK') return null;
        const heartbeat = setInterval(() => {
          void redis.eval("if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('pexpire',KEYS[1],ARGV[2]) else return 0 end",
            { keys: [LOCK_KEY], arguments: [lockId, String(ttlMs)] }).catch(() => {});
        }, Math.max(1000, Math.floor(ttlMs / 3)));
        heartbeat.unref();
        return async () => {
          clearInterval(heartbeat);
          try {
            await redis.eval("if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end",
              { keys: [LOCK_KEY], arguments: [lockId] });
        } catch {
          // Lock cleanup is best-effort. TTL is the final guard.
        }
      };
    }
  } catch {
    // Redis is optional here; single-process fallback keeps local development working.
  }

  if (inMemoryLock) return null;
  inMemoryLock = true;
  return async () => {
    inMemoryLock = false;
  };
}

async function acquireOrderLock(orderGuid: string) {
  const lockId = randomUUID();
  const ttlMs = envInt('CLIENT_ORDERS_EXPORT_ORDER_LOCK_TTL_MS', 60_000, 5000);

  try {
    const redis = getRedis();
    if (!redis.isOpen) return async () => {};

    const key = clientOrderDirectPushLockKey(orderGuid);
    const acquired = await redis.set(key, lockId, { NX: true, PX: ttlMs });
    if (acquired !== 'OK') return null;

    return async () => {
      try {
        const current = await redis.get(key);
        if (current === lockId) await redis.del(key);
      } catch {
        // Order lock cleanup is best-effort. TTL is the final guard.
      }
    };
  } catch {
    return async () => {};
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function readString(source: Record<string, unknown> | null, keys: string[]) {
  if (!source) return null;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function readDate(source: Record<string, unknown> | null, keys: string[]) {
  const value = readString(source, keys);
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function readBoolean(source: Record<string, unknown> | null, keys: string[]) {
  if (!source) return null;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string' && value.trim()) {
      const normalized = value.trim().toLowerCase();
      if (['true', '1', 'yes', 'y', 'да', 'истина'].includes(normalized)) return true;
      if (['false', '0', 'no', 'n', 'нет', 'ложь'].includes(normalized)) return false;
    }
  }
  return null;
}

function extractSavedOrder(payload: unknown) {
  const root = asRecord(payload);
  const item = asRecord(root?.item) ?? root;
  return {
    number1c: readString(item, ['number1c', 'number', 'Номер']),
    date1c: readDate(item, ['date1c', 'date', 'Дата']),
    documentGuid: readString(item, ['documentGuid', 'guid', 'id', 'Ссылка']),
    currentState: readString(item, ['currentState', 'statusLabel', 'status', 'ТекущееСостояние']),
    isPostedIn1c: readBoolean(item, ['isPostedIn1c', 'isPosted', 'posted', 'Проведен']),
    postedAt1c: readDate(item, ['postedAt1c', 'postedAt']),
    last1cError: readString(item, ['last1cError', 'lastError']),
    lastExportError: readString(item, ['lastExportError']),
    saveResult: readString(item, ['saveResult']),
    vatTaxation: readString(item, ['vatTaxation']),
    vatCalculationSource: readString(item, ['vatCalculationSource']),
    priceIncludesVat: readBoolean(item, ['priceIncludesVat']),
  };
}

function extractSavedOrderItems(payload: unknown): unknown[] | null {
  const root = asRecord(payload);
  const item = asRecord(root?.item) ?? root;
  const directItems = item?.items;
  if (Array.isArray(directItems)) return directItems;

  const data = asRecord(root?.data);
  const dataItems = data?.items;
  if (Array.isArray(dataItems)) return dataItems;

  const order = asRecord(data?.order) ?? asRecord(root?.order);
  const orderItems = order?.items;
  if (Array.isArray(orderItems)) return orderItems;

  return null;
}

export function assertSavedOrderDidNotLoseItems(order: QueuedOrderForExport, payload: unknown) {
  const localItemsCount = Array.isArray(order.items) ? order.items.length : 0;
  const savedItems = extractSavedOrderItems(payload);
  if (isCancelExportOrder(order)) return;
  // 1C serializes base units (coefficient <= 1) as package=null.
  const normalizedPackage = (guid: unknown, quantity: number, quantityBase: number) =>
    quantity > 0 && quantityBase <= quantity ? null : guid ?? null;
  const expected = order.items.map((i) => ({
    lineGuid: i.lineGuid, product: i.product?.guid,
    package: normalizedPackage(i.package?.guid, Number(i.quantity), Number(i.quantityBase ?? i.quantity)),
    quantity: Number(i.quantity), quantityBase: Number(i.quantityBase ?? i.quantity), cancelled: Boolean(i.isCancelled),
  }));
  const actual = savedItems?.map((value) => {
    const i = asRecord(value);
    const quantity = Number(i?.quantity);
    const quantityBase = Number(i?.quantityBase ?? i?.quantity);
    return { lineGuid: i?.appLineGuid ?? i?.lineGuid ?? i?.id, product: asRecord(i?.product)?.guid,
      package: normalizedPackage(asRecord(i?.package)?.guid, quantity, quantityBase),
      quantity, quantityBase, cancelled: Boolean(i?.isCancelled) };
  });
  const sorted = (items: typeof expected) => [...items].sort((a, b) => String(a.lineGuid).localeCompare(String(b.lineGuid)));
  if (localItemsCount && (!actual || stableOrderJson(sorted(expected)) !== stableOrderJson(sorted(actual as typeof expected)))) {
    throw new ClientOrderExportValidationError('Состав заказа в ответе 1С отличается от отправленного. Автоматическая отправка остановлена; требуется проверка документа.');
  }
}

function errorMessage(error: unknown) {
  if (error instanceof OnecLpAppHttpError) {
    return `1С HTTP ${error.upstreamStatus}: ${error.message}`;
  }
  if (error instanceof OnecLpAppNetworkError || error instanceof OnecLpAppConfigError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function serializeDebugPayload(payload: unknown) {
  const maxChars = envInt('CLIENT_ORDERS_EXPORT_DEBUG_PAYLOAD_MAX_CHARS', 20_000, 1000);
  let json = '';
  try {
    json = JSON.stringify(payload);
  } catch {
    json = JSON.stringify({ serializationError: 'Failed to serialize export payload' });
  }
  const truncated = json.length > maxChars;
  return {
    json: truncated ? json.slice(0, maxChars) : json,
    bytes: Buffer.byteLength(json, 'utf8'),
    truncated,
    maxChars,
  };
}

function buildPayloadSummary(payload: unknown) {
  const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const items = Array.isArray(record.items) ? record.items : [];
  return {
    requestId: typeof record.requestId === 'string' ? record.requestId : null,
    guid: typeof record.guid === 'string' ? record.guid : null,
    appGuid: typeof record.appGuid === 'string' ? record.appGuid : null,
    revision: typeof record.revision === 'number' ? record.revision : null,
    itemsCount: items.length,
    totalAmount: record.totalAmount ?? null,
    organizationGuid:
      record.organization && typeof record.organization === 'object'
        ? (record.organization as Record<string, unknown>).guid ?? null
        : null,
    counterpartyGuid:
      record.counterparty && typeof record.counterparty === 'object'
        ? (record.counterparty as Record<string, unknown>).guid ?? null
        : null,
  };
}

function upstreamPayloadForDebug(error: unknown) {
  if (error instanceof OnecLpAppHttpError) {
    return error.payload;
  }
  return null;
}

function isCancelExportOrder(order: Pick<QueuedOrderForExport, 'status' | 'syncState'>) {
  return order.status === OrderStatus.CANCELLED || order.syncState === OrderSyncState.CANCEL_REQUESTED;
}

function validateOrderReadyForExport(order: QueuedOrderForExport) {
  if (isCancelExportOrder(order)) return;

  const errors: string[] = [];
  if (!order.organization?.guid) errors.push('организация');
  if (!order.counterparty?.guid) errors.push('контрагент');
  if (!order.agreement?.guid) errors.push('соглашение');
  if (!order.contract?.guid) errors.push('договор');
  if (!order.warehouse?.guid) errors.push('склад');
  if (!order.deliveryAddress?.guid) errors.push('адрес доставки');
  if (!order.deliveryDate) errors.push('дата отгрузки');

  const activeItems = order.items.filter((item) => !item.isCancelled);
  if (!activeItems.length) {
    errors.push('активные строки товаров');
  }

  activeItems.forEach((item, index) => {
    const linePrefix = `строка ${index + 1}`;
    if (!item.product?.guid) errors.push(`${linePrefix}: номенклатура`);
    if (item.quantity.lte(0)) errors.push(`${linePrefix}: количество должно быть больше 0`);
    if (item.basePrice === null || item.basePrice.lte(0)) errors.push(`${linePrefix}: цена должна быть больше 0`);
  });

  if (errors.length) {
    throw new ClientOrderExportValidationError(`Заказ не отправлен в 1С: заполните ${errors.join(', ')}.`);
  }
}

function formatStockNumber(value: number) {
  return Number.isInteger(value) ? String(value) : value.toLocaleString('ru-RU', { maximumFractionDigits: 3 });
}

async function acceptedStockBeforeExport(order: QueuedOrderForExport): Promise<Map<string, number>> {
  if (!order.guid || !order.isPostedIn1c) return new Map();
  const baseline = await prisma.orderEvent.findFirst({
    where: {
      orderId: order.id,
      OR: [
        { eventType: 'ORDER_ONEC_WRITE_BASE', revision: order.revision },
        { eventType: 'ONEC_ORDER_PUSH_OK', source: OrderEventSource.ONEC_ACK },
      ],
    },
    orderBy: { createdAt: 'desc' },
    select: { payload: true },
  });
  const proof = baseline?.payload as { documentGuid?: unknown; expectedOnecVersion?: unknown } | null;
  const documentGuid = typeof proof?.documentGuid === 'string' ? proof.documentGuid : null;
  const live = await getLiveClientOrder(documentGuid ?? order.guid, {
    appGuid: order.guid,
    managerGuid: order.createdByUser?.employeeProfile?.onecUserGuid ?? '',
  });
  if (live.appGuid?.toLowerCase() !== order.guid.toLowerCase()
    || (documentGuid && live.documentGuid.toLowerCase() !== documentGuid.toLowerCase())
    || (typeof proof?.expectedOnecVersion === 'string' && live.onecVersion !== proof.expectedOnecVersion)) {
    throw new ClientOrderExportValidationError('Заказ изменился в 1С. Сверьте его актуальную версию и повторите отправку сохранённых правок.');
  }
  if (live.readOnly || live.hasRealization) {
    throw new ClientOrderExportValidationError('Заказ в 1С доступен только для чтения. Последние правки сохранены в приложении.');
  }
  if (!live.isPostedIn1c || !sameOrderStockScope(live, order)) return new Map();
  return quantitiesInBaseUnits(live.items);
}

async function validateOrderStockBeforeExport(order: QueuedOrderForExport) {
  if (isCancelExportOrder(order)) return;
  if (process.env.CLIENT_ORDERS_EXPORT_STOCK_PREFLIGHT_DISABLED === '1') return;
  if (!order.warehouse?.guid) return;

  const activeItems = order.items.filter((item) => !item.isCancelled && item.product?.guid);
  if (!activeItems.length) return;

  const accepted = await acceptedStockBeforeExport(order);
  const proposed = quantitiesInBaseUnits(activeItems);
  const requiredByProduct = new Map<string, number>();
  for (const [productGuid, quantity] of proposed) {
    const required = additionalOrderStockRequired(quantity, accepted.get(productGuid) ?? 0);
    if (required > 0.000001) requiredByProduct.set(productGuid, required);
  }
  if (!requiredByProduct.size) return;

  const products = await getLiveProductsByGuids({
    productGuids: [...requiredByProduct.keys()],
    organizationGuid: order.organization?.guid ?? undefined,
    counterpartyGuid: order.counterparty?.guid ?? undefined,
    agreementGuid: order.agreement?.guid ?? undefined,
    warehouseGuid: order.warehouse.guid,
    managerGuid: order.createdByUser?.employeeProfile?.onecUserGuid ?? undefined,
  });
  const liveByGuid = new Map(products.map((product) => [product.guid.toLowerCase(), product]));
  const itemErrors: ClientOrderExportItemError[] = [];
  for (const [productGuid, requiredBase] of requiredByProduct) {
    const available = liveByGuid.get(productGuid)?.stock?.available;
    if (available == null || available + 0.000001 >= requiredBase) continue;

    const lines = activeItems.filter(line => line.product!.guid.toLowerCase() === productGuid);
    const previousQuantity = accepted.get(productGuid) ?? 0;
    const demand = previousQuantity > 0 ? 'нужно добавить' : 'требуется';
    const message = `Недостаточно остатка: ${demand} ${formatStockNumber(requiredBase)}, доступно ${formatStockNumber(available)}.`;
    for (const line of lines) {
      itemErrors.push({
        code: 'INSUFFICIENT_STOCK',
        lineGuid: line.lineGuid ?? null,
        productGuid,
        productName: line.product!.name,
        requiredBase,
        ...(order.isPostedIn1c ? { requiredExtra: requiredBase, acceptedInOrder: previousQuantity } : {}),
        available,
        message,
      });
    }
  }

  if (itemErrors.length) {
    const deficits = [...new Set(itemErrors.map(item => `${item.productName}. ${item.message}`))];
    throw new ClientOrderExportValidationError(
      `Заказ не отправлен в 1С: недостаточно доступного остатка на складе ${order.warehouse.name}. ${deficits.join(' ')}`,
      itemErrors
    );
  }
}

export async function markOrderExportSuccess(order: QueuedOrderForExport, payload: unknown, requestId: string, transport: string) {
  assertSavedOrderDidNotLoseItems(order, payload);
  const saved = extractSavedOrder(payload);
  const syncedAt = new Date();
  const isCancelExport = isCancelExportOrder(order);
  const savedPostingError = saved.last1cError ?? saved.lastExportError ?? null;
  const postingError = !isCancelExport && saved.isPostedIn1c !== true
    ? savedPostingError ?? 'Документ сохранен в 1С, но не проведен.'
    : null;

  await prisma.$transaction(async (tx) => {
    const current = await tx.order.findFirst({
      where: {
        id: order.id,
        revision: order.revision,
        status: isCancelExport ? OrderStatus.CANCELLED : OrderStatus.QUEUED,
        syncState: isCancelExport ? OrderSyncState.CANCEL_REQUESTED : OrderSyncState.QUEUED,
      },
      select: { revision: true },
    });
    if (!current) {
      await appendOrderEvent(tx, { orderId: order.id, revision: order.revision, source: OrderEventSource.ONEC_ACK,
        eventType: 'ONEC_ORDER_ACK_STALE', payload: { requestId, transport, exportedRevision: order.revision } });
      return;
    }

    const nextRevision = current.revision + 1;
    const applied = await tx.order.updateMany({
      where: { id: order.id, revision: order.revision, syncState: isCancelExport ? OrderSyncState.CANCEL_REQUESTED : OrderSyncState.QUEUED },
      data: {
        revision: nextRevision,
        status: isCancelExport ? OrderStatus.CANCELLED : OrderStatus.SENT_TO_1C,
        syncState: OrderSyncState.SYNCED,
        number1c: saved.number1c ?? undefined,
        date1c: saved.date1c ?? undefined,
        sentTo1cAt: syncedAt,
        cancelRequestedAt: isCancelExport ? null : undefined,
        lastStatusSyncAt: syncedAt,
        lastSyncedAt: syncedAt,
        sourceUpdatedAt: syncedAt,
        lastExportError: null,
        last1cError: postingError,
        isPostedIn1c: isCancelExport ? undefined : saved.isPostedIn1c ?? false,
        postedAt1c: isCancelExport
          ? undefined
          : saved.isPostedIn1c === true
            ? saved.postedAt1c ?? syncedAt
            : null,
        last1cSnapshot: asRecord(payload) ? (payload as Prisma.InputJsonValue) : undefined,
        exportAttempts: { increment: 1 },
      },
    });

    if (applied.count !== 1) return;

    await appendOrderEvent(tx, {
      orderId: order.id,
      revision: nextRevision,
      source: OrderEventSource.ONEC_ACK,
      eventType: isCancelExport
        ? 'ONEC_ORDER_CANCEL_PUSH_OK'
        : postingError
          ? 'ONEC_ORDER_PUSH_SAVED_NOT_POSTED'
          : 'ONEC_ORDER_PUSH_OK',
      payload: {
        requestId,
        transport,
        number1c: saved.number1c ?? null,
        date1c: saved.date1c?.toISOString() ?? null,
        documentGuid: saved.documentGuid ?? null,
        currentState: saved.currentState ?? null,
        isPostedIn1c: saved.isPostedIn1c ?? null,
        postedAt1c: saved.postedAt1c?.toISOString() ?? null,
        saveResult: saved.saveResult ?? null,
        postingError,
        vatTaxation: saved.vatTaxation ?? null,
        vatCalculationSource: saved.vatCalculationSource ?? null,
        priceIncludesVat: saved.priceIncludesVat ?? null,
      } as Prisma.InputJsonValue,
    });
  });
}

export async function markOrderExportFailure(order: QueuedOrderForExport, error: unknown, context?: ExportFailureContext) {
  const failedAt = new Date();
  const message = errorMessage(error).slice(0, 1000);
  const nextAttempts = (order.exportAttempts ?? 0) + 1;
  const debugPayload = context ? serializeDebugPayload(context.payload) : null;
  const isCancelExport = isCancelExportOrder(order);
  const denial = isCancelExport ? cancellationDenialMessage(error) : null;
  const cancelEvent = denial ? await prisma.orderEvent.findFirst({
    where: { orderId: order.id, revision: order.revision, eventType: 'CLIENT_ORDER_CANCELLED' },
    orderBy: { createdAt: 'desc' }, select: { payload: true },
  }) : null;
  const cancelPolicy = readCancelFailurePolicy(cancelEvent?.payload);
  // Prospective only: legacy pending cancellations have no policy marker.
  // Never backfill, replay or silently repair historical operations here.
  if (denial && cancelPolicy) {
    let live = error instanceof ClientOrderCancellationDenied ? error.live : null;
    if (!live) {
      try {
        live = await getLiveClientOrder(String(order.guid), {
          appGuid: order.guid, managerGuid: order.createdByUser?.employeeProfile?.onecUserGuid ?? '',
        });
        if (!cancellationDocumentMatches(live, String(order.guid))) live = null;
      } catch { /* Keep the pre-cancel state when readback is temporarily unavailable. */ }
    }
    await prisma.$transaction(async tx => {
      const applied = await tx.order.updateMany({ where: { id: order.id, revision: order.revision,
        status: OrderStatus.CANCELLED, syncState: OrderSyncState.CANCEL_REQUESTED }, data: {
        ...deniedCancellationState(cancelPolicy, live), revision: { increment: 1 },
        exportAttempts: nextAttempts, sourceUpdatedAt: failedAt,
      } });
      if (applied.count !== 1) return;
      await appendOrderEvent(tx, { orderId: order.id, revision: order.revision + 1,
        source: OrderEventSource.ONEC_ACK, eventType: 'ONEC_ORDER_CANCEL_DENIED',
        note: denial,
        payload: { requestId: context?.requestId ?? null, message: denial, willRetry: false,
          documentStatus1c: live?.documentStatus1c ?? null, isPostedIn1c: live?.isPostedIn1c ?? null,
          hasRealization: live?.hasRealization ?? null, stateVerified: !!live } });
    });
    return;
  }
  const isValidationError = error instanceof ClientOrderExportValidationError;
  const isWriteUncertain = error instanceof OnecOrderWriteUncertainError;
  const stopRetry = isValidationError || isWriteUncertain;

  await prisma.$transaction(async (tx) => {
    const current = await tx.order.findFirst({
      where: {
        id: order.id,
        revision: order.revision,
        status: isCancelExport ? OrderStatus.CANCELLED : OrderStatus.QUEUED,
        syncState: isCancelExport ? OrderSyncState.CANCEL_REQUESTED : OrderSyncState.QUEUED,
      },
      select: { revision: true },
    });
    if (!current) return;

    const applied = await tx.order.updateMany({
      where: { id: order.id, revision: order.revision, syncState: isCancelExport ? OrderSyncState.CANCEL_REQUESTED : OrderSyncState.QUEUED },
      data: {
        // Only this direct worker retries the same immutable operation.
        syncState: stopRetry
          ? OrderSyncState.ERROR
          : isCancelExport
            ? OrderSyncState.CANCEL_REQUESTED
            : OrderSyncState.QUEUED,
        exportAttempts: nextAttempts,
        lastExportError: message,
        last1cError: message,
        sourceUpdatedAt: failedAt,
      },
    });

    if (applied.count !== 1) return;

    await appendOrderEvent(tx, {
      orderId: order.id,
      revision: current.revision,
      source: OrderEventSource.SYSTEM,
      eventType: 'ONEC_ORDER_PUSH_ERROR',
      payload: {
        requestId: context?.requestId ?? null,
        transport: context?.transport ?? null,
        attempts: nextAttempts,
        willRetry: !stopRetry,
        nextRetryBackoffMs: stopRetry ? null : getBackoffMs(nextAttempts),
        code: isWriteUncertain ? error.code : null,
        error: message,
        validationError: isValidationError,
        itemErrors: isValidationError ? error.itemErrors : [],
        upstreamStatus: error instanceof OnecLpAppHttpError ? error.upstreamStatus : null,
        upstreamPayload: upstreamPayloadForDebug(error) as Prisma.InputJsonValue,
        requestSummary: context ? buildPayloadSummary(context.payload) : null,
        requestBodyBytes: debugPayload?.bytes ?? null,
        requestBodyTruncated: debugPayload?.truncated ?? null,
        requestBodyJson: debugPayload?.json ?? null,
      } as Prisma.InputJsonValue,
    });
  });
}

export async function loadExportCandidates() {
  const baseMs = envInt('CLIENT_ORDERS_EXPORT_BACKOFF_BASE_MS', DEFAULT_BACKOFF_BASE_MS, 1000);
  const maxMs = envInt('CLIENT_ORDERS_EXPORT_BACKOFF_MAX_MS', DEFAULT_BACKOFF_MAX_MS, baseMs);
  // Filter retry delays BEFORE LIMIT and before loading large item arrays. Round
  // robin across managers prevents a single offline backlog monopolizing a batch.
  const ids = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    WITH due AS (
      SELECT id, "queuedAt", "createdAt", ROW_NUMBER() OVER (
        PARTITION BY "createdByUserId" ORDER BY "queuedAt" ASC NULLS LAST, "createdAt", id
      ) AS turn FROM "Order"
      WHERE source = 'MANAGER_APP' AND guid IS NOT NULL
        AND ((status = 'QUEUED' AND "syncState" = 'QUEUED')
          OR (status = 'CANCELLED' AND "syncState" = 'CANCEL_REQUESTED'))
        AND ("exportAttempts" <= 0 OR COALESCE("sourceUpdatedAt", "updatedAt", "queuedAt", "createdAt")
          <= ${new Date()}::timestamptz - (LEAST(${maxMs}::double precision,
            ${baseMs}::double precision * POWER(2, LEAST(20, GREATEST(0, "exportAttempts" - 1)))) * INTERVAL '1 millisecond'))
    ) SELECT id FROM due ORDER BY turn, "queuedAt" ASC NULLS LAST, "createdAt", id LIMIT ${getBatchSize()}
  `);
  if (!ids.length) return [];
  const orders = await prisma.order.findMany({
    where: {
      id: { in: ids.map(row => row.id) },
      source: OrderSource.MANAGER_APP,
      OR: [
        { status: OrderStatus.QUEUED, syncState: OrderSyncState.QUEUED },
        { status: OrderStatus.CANCELLED, syncState: OrderSyncState.CANCEL_REQUESTED },
      ],
      guid: { not: null },
    },
    orderBy: [{ queuedAt: 'asc' }, { createdAt: 'asc' }],
    select: queuedOrderSelect,
  });
  const byId = new Map(orders.map(order => [order.id, order]));
  return ids.flatMap(({ id }) => byId.has(id) ? [byId.get(id)!] : []);
}

export async function exportOrder(order: QueuedOrderForExport) {
  // Session-level PostgreSQL lock survives Redis outages and slow 1C requests.
  // No SQL transaction is kept open while waiting for the network.
  const connection = await pool.connect();
  const lockKey = `order-integrity:${order.guid}`;
  let acquired = false;
  let releaseOrderLock: (() => Promise<void>) | null = null;
  let requestId: string = randomUUID();
  let payload: ReturnType<typeof buildQueuedOrderPayload> & { requestId: string; writeProtocol?: string } = { ...buildQueuedOrderPayload(order), requestId };
  let transport: ExportFailureContext['transport'] = 'POST';

  try {
    acquired = (await connection.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [lockKey])).rows[0].locked;
    if (!acquired) return;
    const fresh = await prisma.order.findFirst({ where: { id: order.id, revision: order.revision, syncState: order.syncState, status: order.status }, select: queuedOrderSelect });
    if (!fresh) return;
    order = fresh;
    releaseOrderLock = await acquireOrderLock(String(order.guid));
    if (!releaseOrderLock) return;
    const frozen = await prisma.orderEvent.findFirst({
      where: { orderId: order.id, revision: order.revision, eventType: 'ORDER_EXPORT_PACKET' },
      orderBy: { createdAt: 'asc' }, select: { payload: true },
    });
    // Look across revisions: editing/resubmitting must not bypass an uncertain
    // earlier create. Success ACKs close an operation; PUSH_ERROR does not.
    const previousOperation = await prisma.orderEvent.findFirst({
      where: { orderId: order.id, eventType: { in: [
        'ORDER_EXPORT_PACKET', 'ONEC_ORDER_PUSH_OK', 'ONEC_ORDER_PUSH_SAVED_NOT_POSTED', 'ONEC_ORDER_CANCEL_PUSH_OK', 'ONEC_ORDER_CANCEL_DENIED',
      ] } },
      orderBy: { createdAt: 'desc' }, select: { eventType: true, payload: true },
    });
    if (isCancelExportOrder(order)) {
      const event = await prisma.orderEvent.findFirst({ where: { orderId: order.id, revision: order.revision,
        eventType: 'CLIENT_ORDER_CANCELLED' }, select: { payload: true }, orderBy: { createdAt: 'desc' } });
      if (readCancelFailurePolicy(event?.payload)) {
        const live = await getLiveClientOrder(String(order.guid), {
          appGuid: order.guid, managerGuid: order.createdByUser?.employeeProfile?.onecUserGuid ?? '',
        });
        if (!cancellationDocumentMatches(live, String(order.guid))) throw new OnecOrderWriteUncertainError('Не удалось сверить заказ перед отменой.');
        if (live.hasRealization) throw new ClientOrderCancellationDenied(live);
      }
    }
    if (frozen) {
      payload = frozen.payload as unknown as typeof payload;
      if (!payload || typeof payload.guid !== 'string' || payload.guid.toLowerCase() !== String(order.guid).toLowerCase()
          || payload.revision !== order.revision || typeof payload.requestId !== 'string' || !payload.requestId.trim()) {
        throw new OnecOrderWriteUncertainError('Сохраненный пакет не соответствует заказу или его ревизии.');
      }
      requestId = payload.requestId;
    } else {
      // An existing packet may already be committed in 1C with its response lost.
      // Rechecking stock then would count its own reservation as a shortage.
      validateOrderReadyForExport(order);
      await validateOrderStockBeforeExport(order);
      payload = { ...buildQueuedOrderPayload(order), requestId };
    }
    const atomicWriteAvailable = supportsAtomicOrderWrite(await pingOnecLpApp());
    const previousPacket = previousOperation?.eventType === 'ORDER_EXPORT_PACKET'
      ? previousOperation.payload : frozen?.payload;
    if (previousPacket && !isCancelExportOrder(order)) {
      const recovered = await reconcilePreviousOrderWrite(previousPacket, payload, atomicWriteAvailable);
      if (recovered) {
        await markOrderExportSuccess(order, recovered, requestId, 'GET_RECONCILED');
        return;
      }
    }
    if (!frozen) {
      if (atomicWriteAvailable) payload.writeProtocol = ATOMIC_ORDER_WRITE_PROTOCOL;
      await appendOrderEvent(prisma as unknown as Prisma.TransactionClient, { orderId: order.id, revision: order.revision,
        source: OrderEventSource.SYSTEM, eventType: 'ORDER_EXPORT_PACKET', payload: JSON.parse(JSON.stringify(payload)) });
    }
    console.info('[client-orders-export-worker] pushing order to 1C', {
      requestId,
      guid: payload.guid,
      revision: payload.revision,
      attempts: order.exportAttempts,
      itemsCount: Array.isArray(payload.items) ? payload.items.length : 0,
    });

    let response: unknown;
    try {
      response = await postOnecLpAppClientOrder(payload);
    } catch (error) {
      if (error instanceof OnecLpAppHttpError && (error.upstreamStatus === 404 || error.upstreamStatus === 405)) {
        transport = 'PUT_FALLBACK';
        console.warn('[client-orders-export-worker] 1C POST endpoint unavailable, falling back to PUT by appGuid', {
          requestId,
          guid: payload.guid,
          status: error.upstreamStatus,
        });
        response = await putOnecLpAppClientOrder(String(payload.guid), payload);
      } else {
        throw error;
      }
    }
    await markOrderExportSuccess(order, response, requestId, transport);

    console.info('[client-orders-export-worker] order pushed to 1C', {
      requestId,
      guid: payload.guid,
      number1c: extractSavedOrder(response).number1c,
    });
  } catch (error) {
    throw new ClientOrderExportFailure(error, {
      requestId,
      transport,
      payload,
    });
  } finally {
    if (releaseOrderLock) await releaseOrderLock();
    try {
      if (acquired) await connection.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]);
      connection.release();
    } catch { connection.release(true); }
  }
}

async function runOnce() {
  if (runInFlight || Date.now() < directPushPausedUntil) return;
  runInFlight = true;
  let release: (() => Promise<void>) | null = null;
  try {
    release = await acquireLock();
    if (!release) return;
    const orders = await loadExportCandidates();
    if (orders.length === 0) return;

    const groups = new Map<number, QueuedOrderForExport[]>();
    for (const order of orders) {
      const owner = order.createdByUser?.id ?? 0;
      groups.set(owner, [...(groups.get(owner) ?? []), order]);
    }
    const managerQueues = [...groups.values()];
    for (let i = 0; i < managerQueues.length; i += 2) {
      await Promise.all(managerQueues.slice(i, i + 2).map(async queue => {
        for (const order of queue) {
          if (Date.now() < directPushPausedUntil) break;
          try { await exportOrder(order); }
          catch (error) {
            const originalError = error instanceof ClientOrderExportFailure ? error.cause : error;
            const context = error instanceof ClientOrderExportFailure ? error.context : undefined;
            console.error('[client-orders-export-worker] order push failed', {
              requestId: context?.requestId ?? null, guid: order.guid ?? order.id, error: errorMessage(originalError),
            });
            await markOrderExportFailure(order, originalError, context);
            if (pauseDirectPushIfNeeded(originalError)) break;
          }
        }
      }));
    }
  } catch (error) {
    console.error('[client-orders-export-worker] run failed', error);
  } finally {
    try { if (release) await release(); } finally { runInFlight = false; }
  }
}

function scheduleNext() {
  if (!isStarted) return;
  timer = setTimeout(async () => {
    await runOnce();
    scheduleNext();
  }, getIntervalMs());
}

export function startClientOrdersExportWorker() {
  if (isStarted || process.env.CLIENT_ORDERS_EXPORT_WORKER_DISABLED === '1') return;
  isStarted = true;
  console.log('[client-orders-export-worker] started', {
    intervalMs: getIntervalMs(),
    batchSize: getBatchSize(),
    backoffBaseMs: envInt('CLIENT_ORDERS_EXPORT_BACKOFF_BASE_MS', DEFAULT_BACKOFF_BASE_MS, 1000),
    backoffMaxMs: envInt('CLIENT_ORDERS_EXPORT_BACKOFF_MAX_MS', DEFAULT_BACKOFF_MAX_MS, DEFAULT_BACKOFF_BASE_MS),
  });
  void runOnce();
  scheduleNext();
}

export function stopClientOrdersExportWorker() {
  isStarted = false;
  if (timer) clearTimeout(timer);
  if (wakeupTimer) clearTimeout(wakeupTimer);
  timer = null;
  wakeupTimer = null;
}

export function requestClientOrdersExportWakeup() {
  if (!isStarted || process.env.CLIENT_ORDERS_EXPORT_WORKER_DISABLED === '1') return;
  if (wakeupTimer) return;
  wakeupTimer = setTimeout(async () => {
    wakeupTimer = null;
    await runOnce();
  }, envInt('CLIENT_ORDERS_EXPORT_WAKEUP_DELAY_MS', 500, 0));
}

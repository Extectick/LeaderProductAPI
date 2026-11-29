import { AsyncLocalStorage } from 'node:async_hooks';
import { observeOnecResponse } from '../admin-alerts/onecObservations';
import { canonicalOrderWriteBody } from './onec.orderWriteBody';
import {assertNoSharedOnecForHelpApi,HelpAppApiPersonalOnecRequiredError} from '../../lib/helpAppApiContext';
const backgroundRequests = new AsyncLocalStorage<boolean>();
/** Slow reference validation is allowed in a worker, never on the phone intake path. */
export function withBackgroundOnecRequests<T>(operation: () => Promise<T>) { return backgroundRequests.run(true, operation); }
export type OnecLpAppQuery = Record<string, string | number | boolean | null | undefined>;

export class OnecLpAppHttpError extends Error {
  constructor(
    public readonly upstreamStatus: number,
    public readonly payload: unknown,
    message: string
  ) {
    super(message);
    this.name = 'OnecLpAppHttpError';
  }
}

export class OnecLpAppNetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OnecLpAppNetworkError';
  }
}

export class OnecLpAppTimeoutError extends OnecLpAppNetworkError {
  constructor(
    public readonly path: string,
    public readonly timeoutMs: number
  ) {
    super('1C request timed out');
    this.name = 'OnecLpAppTimeoutError';
  }
}

export class OnecLpAppConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OnecLpAppConfigError';
  }
}

function assertSharedOnecAllowed():void {
  try{assertNoSharedOnecForHelpApi();}
  catch(error){
    if(error instanceof HelpAppApiPersonalOnecRequiredError){
      // The existing cache/circuit layer recognizes a non-transient HTTP 422,
      // so an intentionally blocked Help read cannot open its global circuit.
      throw Object.assign(new OnecLpAppHttpError(error.status,{code:error.code},error.message),{code:error.code,status:error.status});
    }
    throw error;
  }
}

type RouteOrderBody = {
  driverGuid?: string;
  driverUserGuid?: string;
  driverPhysicalPersonGuid?: string;
  route: Array<{ linkKey: string; order: number }>;
};

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_PING_TIMEOUT_MS = 5_000;
const DEFAULT_DIRECTORY_TIMEOUT_MS = 30_000;
const DEFAULT_PRODUCT_DATA_TIMEOUT_MS = 45_000;
const DEFAULT_CLIENT_ORDERS_TIMEOUT_MS = 60_000;
const DEFAULT_COUNTERPARTY_CARD_TIMEOUT_MS = 60_000;
const DEFAULT_INVOICE_QUEUE_TIMEOUT_MS = 60_000;
const DEFAULT_WRITE_TIMEOUT_MS = 60_000;

function getRequiredEnv(name: string) {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new OnecLpAppConfigError(`${name} is not configured`);
  }
  return value;
}

function getApiKey() {
  return getRequiredEnv('ONEC_LP_APP_API_KEY');
}

function getTimeoutMs() {
  const raw = Number(process.env.ONEC_LP_APP_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : DEFAULT_TIMEOUT_MS;
}

function getProfileTimeoutMs(envName: string, fallbackMs: number) {
  const raw = Number(process.env[envName]);
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : fallbackMs;
}

function getPingTimeoutMs() {
  return getProfileTimeoutMs('ONEC_LP_APP_PING_TIMEOUT_MS', DEFAULT_PING_TIMEOUT_MS);
}

function getDirectoryTimeoutMs() {
  const foregroundMs = getProfileTimeoutMs('ONEC_LP_APP_DIRECTORY_TIMEOUT_MS', DEFAULT_DIRECTORY_TIMEOUT_MS);
  return backgroundRequests.getStore() ? Math.max(foregroundMs, getProfileTimeoutMs('ONEC_LP_APP_BACKGROUND_DIRECTORY_TIMEOUT_MS', 90_000)) : foregroundMs;
}

function getProductDataTimeoutMs() {
  return getProfileTimeoutMs('ONEC_LP_APP_PRODUCT_DATA_TIMEOUT_MS', DEFAULT_PRODUCT_DATA_TIMEOUT_MS);
}

function getClientOrdersTimeoutMs() {
  return getProfileTimeoutMs('ONEC_LP_APP_CLIENT_ORDERS_TIMEOUT_MS', DEFAULT_CLIENT_ORDERS_TIMEOUT_MS);
}

function getCounterpartyCardTimeoutMs() {
  return getProfileTimeoutMs('ONEC_LP_APP_COUNTERPARTY_CARD_TIMEOUT_MS', DEFAULT_COUNTERPARTY_CARD_TIMEOUT_MS);
}

function getInvoiceQueueTimeoutMs() {
  return getProfileTimeoutMs('ONEC_LP_APP_INVOICE_QUEUE_TIMEOUT_MS', DEFAULT_INVOICE_QUEUE_TIMEOUT_MS);
}

function getWriteTimeoutMs() {
  const raw = Number(process.env.ONEC_LP_APP_WRITE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : DEFAULT_WRITE_TIMEOUT_MS;
}

function slowRequestThresholdMs() {
  const raw = Number(process.env.ONEC_LP_APP_SLOW_REQUEST_MS);
  return Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : 3_000;
}

function reportSlowRequest(path: string, method: string, startedAt: number, timeoutMs: number) {
  const elapsedMs = Date.now() - startedAt;
  const thresholdMs = slowRequestThresholdMs();
  if (thresholdMs > 0 && elapsedMs >= thresholdMs) {
    console.warn('[onec-lp-app] slow request', { method, path, elapsedMs, timeoutMs });
  }
}

function buildUrl(path: string, query?: OnecLpAppQuery) {
  const baseUrl = getRequiredEnv('ONEC_LP_APP_BASE_URL').replace(/\/+$/, '');
  const normalizedPath = path.replace(/^\/+/, '');
  const url = new URL(`${baseUrl}/${normalizedPath}`);

  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null || value === '') continue;
    url.searchParams.set(key, String(value));
  }

  url.searchParams.set('apiKey', getApiKey());

  // URLSearchParams uses form encoding, but 1C keeps '+' literal in query values.
  // Send spaces as %20; actual plus signs are already escaped as %2B.
  // Keep this shared by JSON and binary requests.
  url.search = url.search.replace(/\+/g, '%20');

  return url;
}

function buildHeaders(hasBody: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-API-Key': getApiKey(),
  };

  if (hasBody) {
    headers['Content-Type'] = 'application/json';
  }

  const basicUser = process.env.ONEC_LP_APP_BASIC_USER?.trim();
  const basicPassword = process.env.ONEC_LP_APP_BASIC_PASSWORD ?? '';
  if (basicUser) {
    headers.Authorization = `Basic ${Buffer.from(`${basicUser}:${basicPassword}`, 'utf8').toString('base64')}`;
  }

  return headers;
}

function extractUpstreamMessage(payload: unknown, fallback: string) {
  if (payload && typeof payload === 'object') {
    const maybeError = (payload as { error?: unknown }).error;
    if (typeof maybeError === 'string' && maybeError.trim()) return maybeError;
    const maybeMessage = (payload as { message?: unknown }).message;
    if (typeof maybeMessage === 'string' && maybeMessage.trim()) return maybeMessage;
  }
  return fallback;
}

async function readResponsePayload(response: Response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function callOnecLpApp(path: string, options: { method?: string; query?: OnecLpAppQuery; body?: unknown; timeoutMs?: number } = {}) {
  assertSharedOnecAllowed();
  const method = options.method ?? 'GET';
  const startedAt = Date.now();
  const controller = new AbortController();
  const timeoutMs = Number.isFinite(options.timeoutMs) && Number(options.timeoutMs) > 0
    ? Math.trunc(Number(options.timeoutMs))
    : getTimeoutMs();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(buildUrl(path, options.query), {
      method,
      headers: buildHeaders(options.body !== undefined),
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });

    const payload = await readResponsePayload(response);
    observeOnecResponse(path, response, startedAt);
    if (!response.ok) {
      throw new OnecLpAppHttpError(
        response.status,
        payload,
        extractUpstreamMessage(payload, `1C responded with HTTP ${response.status}`)
      );
    }

    return payload;
  } catch (error: unknown) {
    if (error instanceof OnecLpAppHttpError || error instanceof OnecLpAppConfigError) {
      throw error;
    }

    if (error instanceof Error && error.name === 'AbortError') {
      throw new OnecLpAppTimeoutError(path, timeoutMs);
    }
    const message = error instanceof Error ? error.message : '1C request failed';
    throw new OnecLpAppNetworkError(message);
  } finally {
    clearTimeout(timeout);
    reportSlowRequest(path, method, startedAt, timeoutMs);
  }
}

function buildBinaryHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: '*/*',
    'X-API-Key': getApiKey(),
  };

  const basicUser = process.env.ONEC_LP_APP_BASIC_USER?.trim();
  const basicPassword = process.env.ONEC_LP_APP_BASIC_PASSWORD ?? '';
  if (basicUser) {
    headers.Authorization = `Basic ${Buffer.from(`${basicUser}:${basicPassword}`, 'utf8').toString('base64')}`;
  }

  return headers;
}

async function callOnecLpAppBinary(path: string, query?: OnecLpAppQuery, timeoutMs = getTimeoutMs()) {
  assertSharedOnecAllowed();
  const startedAt = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(buildUrl(path, query), {
      method: 'GET',
      headers: buildBinaryHeaders(),
      signal: controller.signal,
    });

    observeOnecResponse(path, response, startedAt);
    if (!response.ok) {
      const payload = await readResponsePayload(response);
      throw new OnecLpAppHttpError(
        response.status,
        payload,
        extractUpstreamMessage(payload, `1C responded with HTTP ${response.status}`)
      );
    }

    const contentType = response.headers.get('content-type') || 'application/octet-stream';
    const contentLength = Number(response.headers.get('content-length'));
    const body = Buffer.from(await response.arrayBuffer());

    return {
      body,
      contentType,
      contentLength: Number.isFinite(contentLength) ? contentLength : body.length,
    };
  } catch (error: unknown) {
    if (error instanceof OnecLpAppHttpError || error instanceof OnecLpAppConfigError) {
      throw error;
    }

    if (error instanceof Error && error.name === 'AbortError') {
      throw new OnecLpAppTimeoutError(path, timeoutMs);
    }
    const message = error instanceof Error ? error.message : '1C request failed';
    throw new OnecLpAppNetworkError(message);
  } finally {
    clearTimeout(timeout);
    reportSlowRequest(path, 'GET', startedAt, timeoutMs);
  }
}

export function pingOnecLpApp() {
  return callOnecLpApp('/ping', { timeoutMs: getPingTimeoutMs() });
}

export function getOnecLpAppUsers() {
  return callOnecLpApp('/users');
}

export function getOnecLpAppPhysicalPersons() {
  return callOnecLpApp('/physical-persons');
}

export function getOnecLpAppOrganizations(query: OnecLpAppQuery) {
  return callOnecLpApp('/organizations', { query, timeoutMs: getDirectoryTimeoutMs() });
}

export function getOnecLpAppWarehouses(query: OnecLpAppQuery) {
  return callOnecLpApp('/warehouses', { query, timeoutMs: getDirectoryTimeoutMs() });
}

export function getOnecLpAppCounterparties(query: OnecLpAppQuery) {
  return callOnecLpApp('/counterparties', { query, timeoutMs: getDirectoryTimeoutMs() });
}

export function getOnecLpAppCounterpartyCard(query: OnecLpAppQuery) {
  return callOnecLpApp('/counterparty-card', { query, timeoutMs: getCounterpartyCardTimeoutMs() });
}

export function getOnecLpAppCounterpartyFinancialDocuments(query: OnecLpAppQuery) {
  return callOnecLpApp('/counterparty-card', { query: { ...query, mode: 'financial-documents' }, timeoutMs: getCounterpartyCardTimeoutMs() });
}

export function getOnecLpAppContracts(query: OnecLpAppQuery) {
  return callOnecLpApp('/contracts', { query, timeoutMs: getDirectoryTimeoutMs() });
}

export function getOnecLpAppAgreements(query: OnecLpAppQuery) {
  return callOnecLpApp('/agreements', { query, timeoutMs: getDirectoryTimeoutMs() });
}

export function getOnecLpAppDeliveryAddresses(query: OnecLpAppQuery) {
  return callOnecLpApp('/delivery-addresses', { query, timeoutMs: getDirectoryTimeoutMs() });
}

export function getOnecLpAppPriceTypes(query: OnecLpAppQuery) {
  return callOnecLpApp('/price-types', { query, timeoutMs: getDirectoryTimeoutMs() });
}

export function getOnecLpAppNomenclature(query: OnecLpAppQuery) {
  return callOnecLpApp('/nomenclature', { query, timeoutMs: getProductDataTimeoutMs() });
}

export function getOnecLpAppNomenclatureItem(guid: string, query: OnecLpAppQuery = {}) {
  return callOnecLpApp(`/nomenclature/${encodeURIComponent(guid)}`, {
    query,
    timeoutMs: getProductDataTimeoutMs(),
  });
}

export function getOnecLpAppNomenclatureImages(query: OnecLpAppQuery) {
  return callOnecLpApp('/nomenclature-images', { query, timeoutMs: getProductDataTimeoutMs() });
}

export function getOnecLpAppNomenclatureImageContent(fileGuid: string, query: OnecLpAppQuery = {}) {
  return callOnecLpAppBinary(
    `/nomenclature-images/${encodeURIComponent(fileGuid)}/content`,
    query,
    getProductDataTimeoutMs()
  );
}

export function getOnecLpAppProductPrices(query: OnecLpAppQuery) {
  return callOnecLpApp('/product-prices', { query, timeoutMs: getProductDataTimeoutMs() });
}

export function getOnecLpAppSpecialPrices(query: OnecLpAppQuery) {
  return callOnecLpApp('/special-prices', { query, timeoutMs: getProductDataTimeoutMs() });
}

export function getOnecLpAppStock(query: OnecLpAppQuery) {
  return callOnecLpApp('/stock', { query, timeoutMs: getProductDataTimeoutMs() });
}

export function getOnecLpAppClientOrders(query: OnecLpAppQuery) {
  return callOnecLpApp('/client-orders', { query, timeoutMs: getClientOrdersTimeoutMs() });
}

export function postOnecLpAppClientOrderProfits(query: OnecLpAppQuery, documentGuids: string[]) {
  return callOnecLpApp('/client-orders/profits', {
    method: 'POST',
    query,
    body: { documentGuids },
    timeoutMs: getClientOrdersTimeoutMs(),
  });
}

export function getOnecLpAppClientOrdersTodaySummary(query: OnecLpAppQuery) {
  return callOnecLpApp('/client-orders/today-summary', { query, timeoutMs: getClientOrdersTimeoutMs() });
}

export function getOnecLpAppClientOrder(documentGuid: string, query: OnecLpAppQuery = {}) {
  return callOnecLpApp(`/client-orders/${encodeURIComponent(documentGuid)}`, {
    query,
    timeoutMs: getClientOrdersTimeoutMs(),
  });
}

export function getOnecLpAppClientOrderDefaults(query: OnecLpAppQuery) {
  return callOnecLpApp('/client-order-defaults', { query, timeoutMs: getClientOrdersTimeoutMs() });
}

export function putOnecLpAppClientOrder(documentGuid: string, body: unknown) {
  return callOnecLpApp(`/client-orders/${encodeURIComponent(documentGuid)}`, {
    method: 'PUT',
    body: canonicalOrderWriteBody(body),
    timeoutMs: getWriteTimeoutMs(),
  });
}

export function postOnecLpAppClientOrder(body: unknown) {
  return callOnecLpApp('/client-orders', {
    method: 'POST',
    body: canonicalOrderWriteBody(body),
    timeoutMs: getWriteTimeoutMs(),
  });
}

export type OnecClientOrderInvoiceQueueItem = {
  appOrderGuid: string;
  orderGuid: string;
  realizationGuid: string;
  realizationNumber?: string | null;
  realizationDate?: string | null;
  paymentDueDate?: string | null;
  invoiceAmount?: number | string | null;
  currency?: string | null;
  counterpartyName?: string | null;
  organizationName?: string | null;
  orderNumber?: string | null;
  state: 'WAITING' | 'READY' | 'QUEUED' | 'SENDING' | 'STORED' | 'PARTIAL' | 'SENT' | 'ERROR' | 'CANCELLED';
  waitReason?: string | null;
  businessHash?: string | null;
  version: number;
  token: string;
  readyAt?: string | null;
  updatedAt?: string | null;
};

export function getOnecLpAppClientOrderInvoices(limit = 100, updatedSince?: string | null) {
  return callOnecLpApp('/client-order-invoices', {
    query: { limit, updatedSince: updatedSince || undefined },
    timeoutMs: getInvoiceQueueTimeoutMs(),
  }) as Promise<{
    items: OnecClientOrderInvoiceQueueItem[];
    serverTime?: string | null;
  }>;
}

export async function requestOnecLpAppClientOrderInvoice(appOrderGuid: string) {
  const request = async (legacyGet = false) => callOnecLpApp('/client-order-invoices', legacyGet
    ? { query: { requestAppOrderGuid: appOrderGuid }, timeoutMs: getWriteTimeoutMs() }
    : { method: 'POST', body: { appOrderGuid, immediate: true }, timeoutMs: getWriteTimeoutMs() }) as Promise<{
    requested: boolean;
    message?: string | null;
    protocolVersion?: string | null;
    items?: OnecClientOrderInvoiceQueueItem[];
  }>;

  try {
    return await request();
  } catch (error) {
    // Старые публикации HTTP-сервиса могут ещё не содержать POST-метод,
    // но уже иметь GET-маршрут очереди. Он поддерживает безопасный переходный запрос.
    if (error instanceof OnecLpAppHttpError && error.upstreamStatus === 405) {
      const fallback = await request(true);
      if (typeof fallback.requested === 'boolean') return fallback;
    }
    throw error;
  }
}

export function validateOnecLpAppClientOrderInvoice(token: string) {
  return callOnecLpApp(`/client-order-invoices/${encodeURIComponent(token)}`) as Promise<
    OnecClientOrderInvoiceQueueItem | { item: OnecClientOrderInvoiceQueueItem }
  >;
}

export function getOnecLpAppClientOrderInvoicePdf(token: string) {
  return callOnecLpAppBinary(
    `/client-order-invoices/${encodeURIComponent(token)}/pdf`,
    undefined,
    getWriteTimeoutMs()
  );
}

export function ackOnecLpAppClientOrderInvoice(
  token: string,
  body: { state: 'STORED' | 'SENT' | 'PARTIAL' | 'ERROR'; error?: string | null; sentAt?: string | null }
) {
  return callOnecLpApp(`/client-order-invoices/${encodeURIComponent(token)}/ack`, {
    method: 'POST',
    body,
    timeoutMs: getWriteTimeoutMs(),
  });
}

export function getOnecLpAppTransportTasks(query: OnecLpAppQuery) {
  return callOnecLpApp('/transport-tasks', { query });
}

export function getOnecLpAppTransportTask(taskGuid: string, query: OnecLpAppQuery) {
  return callOnecLpApp(`/transport-tasks/${encodeURIComponent(taskGuid)}`, { query });
}

export function postOnecLpAppRouteOrder(taskGuid: string, body: RouteOrderBody) {
  return callOnecLpApp(`/transport-tasks/${encodeURIComponent(taskGuid)}/route-order`, {
    method: 'POST',
    body,
  });
}

export function postOnecLpAppTransportTaskToLoading(taskGuid: string, body: RouteOrderBody) {
  return callOnecLpApp(`/transport-tasks/${encodeURIComponent(taskGuid)}/to-loading`, {
    method: 'POST',
    body,
  });
}

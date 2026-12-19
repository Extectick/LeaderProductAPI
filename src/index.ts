// src/index.ts
import path from 'path';
import http from 'http';
// import dotenv from 'dotenv';
import './env'; // ❌ убираем, чтобы .env не грузился дважды
import express from 'express';
import morgan from 'morgan';
import cors from 'cors';
import swaggerUi from 'swagger-ui-express';
import { Server as SocketIOServer, type Socket } from 'socket.io';
import jwt from 'jsonwebtoken';
import prisma from './prisma/client';
import { startClientOrderSubmissionWorker, stopClientOrderSubmissionWorker } from './services/clientOrderSubmissionWorker';

// Routers
import authRouter from './routes/auth';
import usersRouter from './routes/users';
import onecPersonalRouter from './modules/onec-personal/routes';
import clientContactsRouter from './modules/orderShare/clientContacts.routes';
import { orderShareManagerRouter, publicOrderRouter } from './modules/orderShare/orderShare.routes';
import qrRouter from './routes/qr';
import passwordResetRouter from './routes/passwordReset';
import appealsRouter from './routes/appeals';
import feedbackRouter from './modules/feedback/feedback.routes';
import { feedbackRoom, isFeedbackRoom, startFeedbackDelivery } from './modules/feedback/feedback.delivery';
import helpRouter from './modules/help/help.routes';
import { registerHelpSocket, startHelpDelivery, isHelpRoom } from './modules/help/help.socket';
import departmentsRouter from './routes/departments';
import trackingRouter from './routes/tracking';
import knowledgeRouter from './modules/knowledge/knowledge.routes';
import trackingV2Router from './routes/trackingV2';
import updatesRouter from './routes/updates';
import otaRouter from './routes/ota';
import filesRouter from './routes/files';
import servicesRouter from './routes/services';
import { kanbanRouter } from './modules/kanban/routes';
import { registerKanbanSocket } from './modules/kanban/socket';
import stockBalancesRouter from './routes/stockBalances';
import notificationsRouter from './routes/notifications';
import homeRouter from './routes/home';
import onecRouter from './modules/onec/onec.routes';
import onecLpAppRouter from './modules/onec/onec.lpApp.routes';
import marketplaceRouter from './modules/marketplace/marketplace.routes';
import clientOrdersRouter from './modules/clientOrders/clientOrders.routes';
import counterpartiesRouter from './modules/counterparties/counterparties.routes';
import catalogRouter from './modules/catalog/catalog.routes';
import { appErrorReportsRouter } from './modules/monitoring/appErrorReports';
import { sentryWebhookRouter, crashEventsRouter } from './modules/monitoring/monitoring.routes';
import { startCrashRetention, stopCrashRetention } from './modules/monitoring/crashRetention';
import { startScheduledJobs, stopScheduledJobs } from './services/scheduledJobsService';
import { startTrackingMaintenance, stopTrackingMaintenance } from './services/trackingMaintenanceService';
import { startOnecSyncMaintenance, stopOnecSyncMaintenance } from './services/onecSyncMaintenanceService';
import {
  startClientOrdersExportWorker,
  stopClientOrdersExportWorker,
} from './services/clientOrdersExportWorker';
import {
  startClientOrderInvoiceWorker,
  stopClientOrderInvoiceWorker,
} from './services/clientOrderInvoiceWorker';
import { connectRedis, disconnectRedis, getRedis } from './lib/redis';
import { cacheByUrl } from './middleware/cache';
import { markUserOffline, markUserOnline } from './services/presenceService';
import { initializeTelegramUpdates, isTelegramBotConfigured, stopTelegramUpdates } from './services/telegramBotService';
import { initializeMaxUpdates, isMaxBotConfigured, stopMaxUpdates } from './services/maxBotService';
// Swagger
import { swaggerSpec } from './swagger/swagger';

const ENV = process.env.NODE_ENV;

// ---- Load env by NODE_ENV ----
const envFile =
  ENV === 'production' ? '.env.production' :
  ENV === 'test'       ? '.env.test' :
                         '.env.dev';

// Error handler
import { errorHandler } from './middleware/errorHandler';

// S3 (MinIO) connectivity check
import { s3 } from './storage/minio';
import { HeadBucketCommand, ListBucketsCommand } from '@aws-sdk/client-s3';
import { requestDebugMiddleware, requestDebugRoutes } from './middleware/requestDebug';
import { kafkaRequestLogger } from './middleware/kafkaRequestLogger';
import { disconnectKafka } from './lib/kafka';
import { adminAlertsRouter } from './modules/admin-alerts/routes';
import { startAdminAlertMonitor, stopAdminAlertMonitor } from './modules/admin-alerts/worker';

// dotenv.config({ path: path.resolve(process.cwd(), envFile) });

if (!process.env.DATABASE_URL) {
  throw new Error(`DATABASE_URL is missing (loaded ${envFile}).`);
}

const S3_BUCKET   = process.env.S3_BUCKET;
const S3_ENDPOINT = process.env.S3_ENDPOINT;
const STRICT_STARTUP = process.env.STRICT_STARTUP === '1';
const accessTokenSecret = process.env.ACCESS_TOKEN_SECRET || 'youraccesstokensecret';

const app = express();
const server = http.createServer(app);

// Отключаем ETag, чтобы исключить 304 без тела на API-ответах
app.set('etag', false);

const port = Number(process.env.PORT) || 3000;

const SENSITIVE_QUERY_KEYS = new Set([
  'secret',
  'token',
  'access_token',
  'accessToken',
  'refresh_token',
  'refreshToken',
  'api_key',
  'apiKey',
  'key',
  'password',
]);

function redactSensitiveUrl(originalUrl: string): string {
  if (/^\/users\/me\/onec-connections(?:[/?]|$)/i.test(originalUrl)) return originalUrl.split('?')[0];
  try {
    const url = new URL(originalUrl, 'http://leaderproduct.local');
    let changed = false;
    url.searchParams.forEach((_value, key) => {
      const normalized = key.toLowerCase();
      if (
        SENSITIVE_QUERY_KEYS.has(key) ||
        SENSITIVE_QUERY_KEYS.has(normalized) ||
        normalized.includes('secret') ||
        normalized.includes('token') ||
        normalized.includes('password')
      ) {
        url.searchParams.set(key, '***');
        changed = true;
      }
    });
    return changed ? `${url.pathname}${url.search}${url.hash}` : originalUrl;
  } catch {
    return originalUrl.replace(
      /([?&][^=\s&]*(?:secret|token|password|api[_-]?key|key)[^=\s&]*=)[^&\s]+/gi,
      '$1***'
    );
  }
}

// ---- CORS ----
// Разрешаем все origin, чтобы веб и мобильные клиенты работали из любой сети.
// Если понадобится ограничение по доменам, верните проверку и список разрешённых.
const corsOrigins: string[] = [];

// Ручной preflight, чтобы гарантировать заголовки даже если cors не сработал
app.use((req, res, next) => {
  const origin = req.headers.origin as string | undefined;
  res.header('Access-Control-Allow-Origin', origin || '*');
  res.header('Access-Control-Allow-Credentials', 'true');
  res.header('Access-Control-Allow-Methods', 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS');
  res.header(
    'Access-Control-Allow-Headers',
    (req.headers['access-control-request-headers'] as string) ||
      'Content-Type, Authorization, X-Requested-With'
  );
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});
app.use(
  cors({
    origin: true, // allow all origins
    credentials: true,
  })
);

// ---- Common middlewares ----
// Capture bounded diagnostics before body, URL and Kafka request logging.
app.use('/api/diagnostics/app-errors', appErrorReportsRouter);
morgan.token('safe-url', (req) => redactSensitiveUrl((req as any).originalUrl || req.url || ''));
app.use(morgan(':method :safe-url :status :response-time ms - :res[content-length]'));
// Must precede JSON parsing and debug/Kafka logging: signature covers original bytes.
app.use('/integrations/sentry/events', sentryWebhookRouter);
// This router has its own bounded JSON parser and sanitized errors: no credentials in global logs.
app.use('/users/me/onec-connections', onecPersonalRouter);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use('/uploads', express.static(path.resolve(process.cwd(), 'uploads')));
// Customer links and contact details must not enter body/debug request logs.
app.use('/public/order', publicOrderRouter);
app.use('/api/order-sharing', orderShareManagerRouter);
app.use('/users', clientContactsRouter);
app.use(kafkaRequestLogger);

const allowDebugInProd = process.env.ALLOW_DEBUG_IN_PROD === '1';
if (process.env.DEBUG_REQUESTS === '1' && (process.env.NODE_ENV !== 'production' || allowDebugInProd)) {
  app.use(requestDebugMiddleware);
  requestDebugRoutes(app);
  console.log('[debug] Request dashboard enabled at /_debug/requests (and .json).');
}

// ---- Swagger ----
app.get('/docs.json', (_req, res) => res.json(swaggerSpec));
app.use('/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));

// ---- Routes ----
app.use('/auth', authRouter);
app.use('/users', usersRouter);
app.use('/departments', departmentsRouter);
app.use('/qr', qrRouter);
app.use('/password-reset', passwordResetRouter);
app.use('/tracking', trackingV2Router);
app.use('/tracking', trackingRouter);
app.use('/services', servicesRouter);
app.use('/api/kanban', kanbanRouter);
app.use('/stock-balances', stockBalancesRouter);
app.use('/home', homeRouter);
app.use('/updates', updatesRouter);
app.use('/ota', otaRouter);
app.use('/update-files', filesRouter);
app.use('/files', filesRouter);
app.use('/notifications', notificationsRouter);
app.use('/help', helpRouter);
app.use('/feedback', feedbackRouter);
app.use('/knowledge', knowledgeRouter);
app.use('/api/1c/lp-app', onecLpAppRouter);
app.use('/api/1c', onecRouter);
app.use('/api/marketplace', marketplaceRouter);
app.use('/api/client-orders', clientOrdersRouter);
app.use('/api/counterparties', counterpartiesRouter);
app.use('/api/catalog', catalogRouter);
app.use('/api/admin/alerts', adminAlertsRouter);
app.use('/admin/crash-events', crashEventsRouter);

app.use(
  '/appeals',
  cacheByUrl(15, {
    include: /^\/appeals(\/\d+)?(\?.*)?$/i, // кэшируем список и детали
    exclude: /\/appeals\/\d+\/(messages|assign|status|watchers|claim|department)/i, // исключаем мутации
    varyByAuth: true,
    cacheStatuses: [200],
  }),
  appealsRouter
);

// ---- Errors ----
app.use(errorHandler);

// --------------------
// Connectivity checks
// --------------------
async function checkDatabase() {
  try {
    await prisma.$connect();
    const r = await prisma.$queryRawUnsafe<{ result: number }[]>('SELECT 1+1 AS result');
    return { ok: true, result: r?.[0]?.result ?? 2 };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

// ВНИМАНИЕ: не вызываем connect() здесь, только ping(), если уже подключены
async function checkRedis() {
  try {
    const client = getRedis();
    if (!client.isOpen) {
      return { ok: false, error: 'Redis is not connected' };
    }
    const pong = await client.ping();
    return { ok: pong === 'PONG' };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

async function checkS3() {
  if (!S3_ENDPOINT || !S3_BUCKET) {
    return { ok: false, error: 'S3_ENDPOINT or S3_BUCKET not set', endpoint: S3_ENDPOINT, bucket: S3_BUCKET };
  }
  try {
    await s3.send(new ListBucketsCommand({}));
    await s3.send(new HeadBucketCommand({ Bucket: S3_BUCKET }));
    return { ok: true, endpoint: S3_ENDPOINT, bucket: S3_BUCKET };
  } catch (e: any) {
    return { ok: false, endpoint: S3_ENDPOINT, bucket: S3_BUCKET, error: e?.message || String(e) };
  }
}

async function startupChecks() {
  console.log(`[startup] ENV file loaded: ${envFile}`);
  // Redis уже подключён к этому моменту, можно пинговать параллельно с DB/S3
  const [db, s3status, redis] = await Promise.all([checkDatabase(), checkS3(), checkRedis()]);

  if (db.ok)  console.log('[startup] DB connection: OK');
  else        console.error('[startup] DB connection: FAIL ->', db.error);

  if (s3status.ok) console.log('[startup] S3 (MinIO) connection: OK', { endpoint: s3status.endpoint, bucket: s3status.bucket });
  else             console.error('[startup] S3 (MinIO) connection: FAIL ->', s3status.error);

  if (redis.ok) console.log('[startup] Redis connection: OK');
  else          console.error('[startup] Redis connection: FAIL ->', redis.error);

  const allOk = db.ok && s3status.ok && redis.ok;
  if (!allOk && STRICT_STARTUP) {
    console.error('[startup] STRICT_STARTUP=1 -> exiting due to failed connectivity checks');
    process.exit(1);
  }
  return { db, s3: s3status, redis, ok: allOk };
}

// ---- Health endpoints ----
app.get('/health', async (_req, res) => {
  const [db, s3status, redis] = await Promise.all([checkDatabase(), checkS3(), checkRedis()]);
  const ok = db.ok && s3status.ok && redis.ok;
  return res.status(ok ? 200 : 500).json({
    ok,
    env: ENV || 'dev',
    timestamp: new Date().toISOString(),
    services: { db, s3: s3status, redis },
  });
});

// (оставим корень тоже как health)
app.get('/', async (_req, res) => {
  const [db, s3status, redis] = await Promise.all([checkDatabase(), checkS3(), checkRedis()]);
  const ok = db.ok && s3status.ok && redis.ok;
  return res.status(ok ? 200 : 500).json({
    message: 'Server is running',
    ok,
    docs: `/docs`,
    services: { db, s3: s3status, redis },
  });
});

// ---- Socket.IO ----
const io = new SocketIOServer(server, {
  cors: {
    origin: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    credentials: true,
  },
});
app.set('io', io);

const userSocketCounts = new Map<number, number>();
const userFocusedSocketCounts = new Map<number, number>();
const userPresenceRefreshTimers = new Map<number, ReturnType<typeof setInterval>>();
const PRESENCE_REFRESH_MS = Math.max(
  15_000,
  Number(process.env.PRESENCE_REFRESH_MS || 30_000)
);

function normalizePresenceUserIds(value: unknown): number[] {
  const raw = Array.isArray(value)
    ? value
    : (value as any)?.userIds && Array.isArray((value as any).userIds)
    ? (value as any).userIds
    : [];
  return Array.from(
    new Set(
      raw
        .map((item: any) => Number(item))
        .filter((id: number) => Number.isFinite(id) && id > 0)
    )
  );
}

function emitPresenceChanged(userId: number, isOnline: boolean, lastSeenAt: Date | null) {
  io.to(`presence:${userId}`).emit('presenceChanged', {
    userId,
    isOnline,
    lastSeenAt: lastSeenAt ? lastSeenAt.toISOString() : null,
  });
}

function startPresenceRefresh(userId: number) {
  if (userPresenceRefreshTimers.has(userId)) return;
  const timer = setInterval(() => {
    void markUserOnline(userId).catch((err) => {
      console.warn('[presence] refresh markUserOnline failed', err?.message || err);
    });
  }, PRESENCE_REFRESH_MS);
  userPresenceRefreshTimers.set(userId, timer);
}

function stopPresenceRefresh(userId: number) {
  const timer = userPresenceRefreshTimers.get(userId);
  if (!timer) return;
  clearInterval(timer);
  userPresenceRefreshTimers.delete(userId);
}

function incrementMapValue(map: Map<number, number>, userId: number) {
  const next = (map.get(userId) || 0) + 1;
  map.set(userId, next);
  return next;
}

function decrementMapValue(map: Map<number, number>, userId: number) {
  const next = Math.max(0, (map.get(userId) || 0) - 1);
  if (next > 0) map.set(userId, next);
  else map.delete(userId);
  return next;
}

function syncFocusedPresence(userId: number, prevFocusedCount: number, nextFocusedCount: number) {
  if (prevFocusedCount === 0 && nextFocusedCount === 1) {
    void markUserOnline(userId)
      .catch((err) => {
        console.warn('[presence] markUserOnline failed', err?.message || err);
      })
      .finally(() => {
        emitPresenceChanged(userId, true, null);
      });
    startPresenceRefresh(userId);
    return;
  }

  if (prevFocusedCount > 0 && nextFocusedCount === 0) {
    stopPresenceRefresh(userId);
    void markUserOffline(userId)
      .then((lastSeenAt) => emitPresenceChanged(userId, false, lastSeenAt))
      .catch((err) => {
        console.warn('[presence] markUserOffline failed', err?.message || err);
        emitPresenceChanged(userId, false, new Date());
      });
  }
}

function applyPresenceFocus(
  socket: any,
  userId: number,
  focused: boolean
) {
  const normalized = !!focused;
  const prevFocused = socket?.data?.presenceFocused !== false;
  if (prevFocused === normalized) return;

  socket.data.presenceFocused = normalized;
  const prevFocusedCount = userFocusedSocketCounts.get(userId) || 0;
  const nextFocusedCount = normalized
    ? incrementMapValue(userFocusedSocketCounts, userId)
    : decrementMapValue(userFocusedSocketCounts, userId);
  syncFocusedPresence(userId, prevFocusedCount, nextFocusedCount);
}

function authenticateSocket(socket: Socket, next: (error?: Error) => void) {
  const authToken =
    (typeof socket.handshake.auth?.token === 'string' && socket.handshake.auth.token) ||
    (typeof socket.handshake.headers.authorization === 'string' &&
      socket.handshake.headers.authorization.split(' ')[1]);
  if (!authToken) return next(new Error('Unauthorized'));
  try {
    const payload = jwt.verify(authToken, accessTokenSecret);
    socket.data.user = payload;
    next();
  } catch {
    next(new Error('Unauthorized'));
  }
}

io.use(authenticateSocket);
registerKanbanSocket(io, authenticateSocket);

io.on('connection', (socket) => {
  const userId = Number((socket.data as any)?.user?.userId);
  if (Number.isFinite(userId) && userId > 0) {
    incrementMapValue(userSocketCounts, userId);
    (socket.data as any).presenceFocused = true;
    const prevFocusedCount = userFocusedSocketCounts.get(userId) || 0;
    const nextFocusedCount = incrementMapValue(userFocusedSocketCounts, userId);
    syncFocusedPresence(userId, prevFocusedCount, nextFocusedCount);
  }

  registerHelpSocket(io, socket);
  if (process.env.FEEDBACK_ENABLED === 'true' && Number.isSafeInteger(userId) && userId > 0) {
    void socket.join(feedbackRoom(userId));
  }
  socket.on('join', (room: string) => { if (typeof room === 'string' && room && !isHelpRoom(room) && !isFeedbackRoom(room)) socket.join(room); });
  socket.on('leave', (room: string) => { if (room) socket.leave(room); });
  socket.on('presence:focus', (payload: unknown) => {
    if (!Number.isFinite(userId) || userId <= 0) return;
    if (!payload || typeof payload !== 'object') return;
    if (typeof (payload as any).focused !== 'boolean') return;
    applyPresenceFocus(socket, userId, (payload as any).focused);
  });
  socket.on('presence:subscribe', (payload: unknown) => {
    const userIds = normalizePresenceUserIds(payload);
    userIds.forEach((id) => socket.join(`presence:${id}`));
  });
  socket.on('presence:unsubscribe', (payload: unknown) => {
    const userIds = normalizePresenceUserIds(payload);
    userIds.forEach((id) => socket.leave(`presence:${id}`));
  });

  socket.on('disconnect', () => {
    if (!Number.isFinite(userId) || userId <= 0) return;
    decrementMapValue(userSocketCounts, userId);
    const wasFocused = (socket.data as any)?.presenceFocused !== false;
    if (wasFocused) {
      const prevFocusedCount = userFocusedSocketCounts.get(userId) || 0;
      const nextFocusedCount = decrementMapValue(userFocusedSocketCounts, userId);
      syncFocusedPresence(userId, prevFocusedCount, nextFocusedCount);
    }
  });
});

// ---- Start ----
if (ENV !== 'test') {
  startFeedbackDelivery(io);
  void startHelpDelivery(io).catch(error => console.error('[help] delivery startup failed', { code: error?.code }));
  (async () => {
    // 1) Подключаемся к Redis один раз, терпеливо ждём до 15с, но не падаем, если недоступен
    try {
      await connectRedis();
    } catch (e: any) {
      console.warn('[startup] Redis connect failed, continuing without cache:', e?.message || e);
    }

    // 2) Запускаем проверки сервисов (Redis уже подключен — только ping)
    await startupChecks();

    // 3) Стартуем HTTP-сервер (не блокируем старт внешними интеграциями)
    server.listen(port, () => {
      console.log(`Server is running on http://localhost:${port}`);
      console.log(`Docs:   http://localhost:${port}/docs`);
    });

    // 4) Запускаем фоновые задачи приложения
    startScheduledJobs();
    startTrackingMaintenance();
    startOnecSyncMaintenance();
    startCrashRetention();
    startAdminAlertMonitor();
    startClientOrdersExportWorker();
    startClientOrderSubmissionWorker();
    startClientOrderInvoiceWorker();

    // 5) Настраиваем получение Telegram updates (webhook/polling) уже после старта HTTP
    if (isTelegramBotConfigured()) {
      void (async () => {
        try {
          const transport = await initializeTelegramUpdates();
          if (transport.ok) {
            console.log('[startup] Telegram updates: OK', {
              mode: transport.mode,
              url: transport.currentUrl,
              pendingUpdates: transport.pendingUpdates,
            });
          } else {
            console.warn('[startup] Telegram updates: NOT READY', transport);
          }
        } catch (e: any) {
          console.warn('[startup] Telegram updates setup failed:', e?.message || e);
        }
      })();
    } else {
      console.warn('[startup] Telegram bot is not configured (TELEGRAM_BOT_TOKEN / TELEGRAM_BOT_USERNAME)');
    }

    // 6) Настраиваем получение MAX updates (webhook/polling)
    if (isMaxBotConfigured()) {
      void (async () => {
        try {
          const transport = await initializeMaxUpdates();
          if (transport.ok) {
            console.log('[startup] MAX updates: OK', {
              mode: transport.mode,
              url: transport.currentUrl,
              pendingUpdates: transport.pendingUpdates,
            });
          } else {
            console.warn('[startup] MAX updates: NOT READY', transport);
          }
        } catch (e: any) {
          console.warn('[startup] MAX updates setup failed:', e?.message || e);
        }
      })();
    } else {
      console.warn('[startup] MAX bot is not configured (MAX_BOT_TOKEN / MAX_BOT_USERNAME)');
    }
  })();
}

// ---- Graceful shutdown ----
process.on('SIGINT', async () => {
  console.log('SIGINT received, shutting down...');
  stopScheduledJobs();
  stopTrackingMaintenance();
  stopOnecSyncMaintenance();
  stopCrashRetention();
  stopAdminAlertMonitor();
  stopClientOrdersExportWorker();
  stopClientOrderSubmissionWorker();
  stopClientOrderInvoiceWorker();
  await stopTelegramUpdates().catch(() => {});
  await stopMaxUpdates().catch(() => {});
  await prisma.$disconnect().catch(() => {});
  await disconnectRedis().catch(() => {});
  await disconnectKafka().catch(() => {});
  server.close(() => process.exit(0));
});
process.on('SIGTERM', async () => {
  console.log('SIGTERM received, shutting down...');
  stopScheduledJobs();
  stopTrackingMaintenance();
  stopOnecSyncMaintenance();
  stopCrashRetention();
  stopAdminAlertMonitor();
  stopClientOrdersExportWorker();
  stopClientOrderSubmissionWorker();
  stopClientOrderInvoiceWorker();
  await stopTelegramUpdates().catch(() => {});
  await stopMaxUpdates().catch(() => {});
  await prisma.$disconnect().catch(() => {});
  await disconnectRedis().catch(() => {});
  await disconnectKafka().catch(() => {});
  server.close(() => process.exit(0));
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Promise rejection:', reason);
});
process.on('uncaughtException', (err) => {
  // Игнорируем transient ошибки Redis, чтобы не падать при нестабильном соединении
  if ((err as any)?.name === 'SocketClosedUnexpectedlyError') {
    console.warn('Redis socket closed unexpectedly (ignored)', err?.message || err);
    return;
  }
  console.error('Uncaught Exception:', err);
});

export { prisma };
export default app;

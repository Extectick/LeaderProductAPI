import {createHash} from 'node:crypto';
import {Expo} from 'expo-server-sdk';
import type {Server} from 'socket.io';
import prisma, {pool} from '../../prisma/client';
import {sendPushToUser} from '../../services/pushService';
import {feedbackActor} from './feedback.service';
import {feedbackRecipientAllowed, feedbackSettingsAllow} from './feedback.notification-policy';

export const feedbackRoom = (id: number) => `feedback:user:${id}`;
export const isFeedbackRoom = (room: string) => /^feedback(?::|$)/i.test(room);

type RecipientKey = {id: number; eventId: number; userId: number};
type Delivery = RecipientKey & {
  ticketId: number;
  actorId: number;
  type: string;
  ownerId: number;
  assigneeId: number | null;
  status: string;
  socketAt: Date | null;
  sentTokenHashes: string[];
};

async function deliver(row: Delivery, io: Server) {
  let actor: Awaited<ReturnType<typeof feedbackActor>>;
  try {
    actor = await feedbackActor(row.userId);
  } catch (error) {
    if ((error as {status?: number}).status === 403) return true;
    throw error;
  }
  if (!feedbackRecipientAllowed(row, row, {userId: row.userId, canManage: actor.canManage})) return true;
  const settings = await prisma.userNotificationSettings.findUnique({where: {userId: row.userId}});
  if (!feedbackSettingsAllow(row.type, settings)) return true;

  const data = {type: 'FEEDBACK', eventId: row.eventId, ticketId: row.ticketId, recipientUserId: row.userId};
  if (!row.socketAt) {
    io.to(feedbackRoom(row.userId)).emit('feedback:notification', data);
    await prisma.$executeRaw`UPDATE "FeedbackEventRecipient" SET "socketAt" = NOW()
      WHERE "eventId" = ${row.eventId} AND "userId" = ${row.userId}`;
  }

  const tokens = await prisma.deviceToken.findMany({where: {userId: row.userId}, select: {token: true}});
  let complete = true;
  for (const {token} of tokens) {
    if (!Expo.isExpoPushToken(token)) continue;
    const hash = createHash('sha256').update(token).digest('hex');
    if (row.sentTokenHashes.includes(hash)) continue;
    const result = await sendPushToUser(row.userId, {
      title: 'Обратная связь',
      body: 'Обращение обновлено',
      channelId: 'feedback',
      data,
    }, {includeTokens: [token]});
    if (!result.ok && result.reason !== 'no_tokens') {
      complete = false;
      continue;
    }
    await prisma.$executeRaw`UPDATE "FeedbackEventRecipient"
      SET "sentTokenHashes" = array_append("sentTokenHashes", ${hash})
      WHERE "eventId" = ${row.eventId} AND "userId" = ${row.userId}`;
  }
  return complete;
}

async function dispatch(key: RecipientKey, io: Server) {
  const client = await pool.connect();
  let locked = false;
  let releaseError: Error | undefined;
  try {
    locked = (await client.query<{locked: boolean}>(
      'SELECT pg_try_advisory_lock(181933, $1::int) AS locked', [key.id],
    )).rows[0].locked;
    if (!locked) return;
    const [row] = await prisma.$queryRaw<Delivery[]>`
      WITH claimed AS (
        UPDATE "FeedbackEventRecipient"
        SET "attempts" = "attempts" + 1,
            "dueAt" = NOW() + LEAST(3600, 15 * power(2, "attempts")) * INTERVAL '1 second'
        WHERE "eventId" = ${key.eventId} AND "userId" = ${key.userId}
          AND "deliveredAt" IS NULL AND "dueAt" <= NOW() AND "attempts" < 10
        RETURNING *
      )
      SELECT claimed.*, e."ticketId", e."actorId", e.type::text, t."ownerId", t."assigneeId", t.status::text
      FROM claimed JOIN "FeedbackEvent" e ON e.id = claimed."eventId"
      JOIN "FeedbackTicket" t ON t.id = e."ticketId" AND t."kanbanTrashedAt" IS NULL`;
    if (row && await deliver(row, io)) {
      await prisma.$executeRaw`UPDATE "FeedbackEventRecipient" SET "deliveredAt" = NOW()
        WHERE "eventId" = ${key.eventId} AND "userId" = ${key.userId}`;
    }
  } finally {
    if (locked) {
      try {
        await client.query('SELECT pg_advisory_unlock(181933, $1::int)', [key.id]);
      } catch (error) {
        releaseError = error as Error;
      }
    }
    client.release(releaseError);
  }
}

export function startFeedbackDelivery(io: Server) {
  if (process.env.FEEDBACK_ENABLED !== 'true') return;
  let running = false;
  async function pump() {
    if (running) return;
    running = true;
    try {
      const pending = await prisma.$queryRaw<RecipientKey[]>`
        SELECT r.id, r."eventId", r."userId" FROM "FeedbackEventRecipient" r
        JOIN "FeedbackEvent" e ON e.id = r."eventId"
        JOIN "FeedbackTicket" t ON t.id = e."ticketId"
        WHERE r."deliveredAt" IS NULL AND r."dueAt" <= NOW() AND r."attempts" < 10 AND t."kanbanTrashedAt" IS NULL
        ORDER BY r."dueAt", r."eventId", r."userId" LIMIT 30`;
      for (const key of pending) {
        await dispatch(key, io).catch(error => console.warn('[feedback] delivery retry', {code: error?.code}));
      }
    } catch (error) {
      console.warn('[feedback] delivery poll failed', {code: (error as {code?: string}).code});
    } finally {
      running = false;
    }
  }
  const timer = setInterval(() => void pump(), 1000);
  timer.unref();
  void pump();
}

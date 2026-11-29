import { Expo, ExpoPushMessage, ExpoPushTicket } from 'expo-server-sdk';
import prisma from '../prisma/client';

const expo = new Expo({
  accessToken: process.env.EXPO_ACCESS_TOKEN || undefined,
});

type PushPayload = {
  title?: string;
  body?: string;
  data?: Record<string, any>;
  sound?: 'default' | null;
  channelId?: string;
  dataOnly?: boolean;
  priority?: 'default' | 'normal' | 'high';
  ttl?: number;
  collapseId?: string;
  tag?: string;
};

export async function sendPushToUser(userId: number, payload: PushPayload, options?: {includeTokens?:string[];client?:Expo}) {
  const client = options?.client ?? expo;
  const tokens = await prisma.deviceToken.findMany({
    where: { userId },
  });

  const expoTokens = tokens
    .map((t) => t.token)
    .filter((token) => Expo.isExpoPushToken(token) && (!options?.includeTokens || options.includeTokens.includes(token)));

  if (!expoTokens.length) {
    return { ok: false, reason: 'no_tokens' as const };
  }

  const messages: ExpoPushMessage[] = expoTokens.map((token) => ({
    to: token,
    ...(!payload.dataOnly && payload.title ? { title: payload.title } : {}),
    ...(!payload.dataOnly && payload.body ? { body: payload.body } : {}),
    data: payload.data,
    ...(payload.collapseId ? {collapseId: payload.collapseId} : {}),
    ...(payload.tag ? {tag: payload.tag} : {}),
    ...(!payload.dataOnly ? { sound: payload.sound ?? 'default' } : {}),
    ...(!payload.dataOnly && payload.channelId ? { channelId: payload.channelId } : {}),
    ...(payload.priority ? { priority: payload.priority } : {}),
    ...(typeof payload.ttl === 'number' ? { ttl: payload.ttl } : {}),
  }));

  const chunks = client.chunkPushNotifications(messages);
  const tickets: ExpoPushTicket[] = [];
  const invalidTokens: string[] = [];

  for (const chunk of chunks) {
    try {
      const ticketChunk = await client.sendPushNotificationsAsync(chunk);
      tickets.push(...ticketChunk);
      ticketChunk.forEach((ticket, index) => {
        if (ticket.status === 'error' && ticket.details?.error === 'DeviceNotRegistered') {
          const token = chunk[index]?.to;
          if (typeof token === 'string') invalidTokens.push(token);
        }
      });
    } catch (error) {
      console.error('[push] Failed to send chunk', error);
    }
  }

  // Remove invalid tokens immediately if Expo reports them
  if (invalidTokens.length) {
    await prisma.deviceToken.deleteMany({
      where: { token: { in: invalidTokens } },
    });
  }

  const acceptedCount = tickets.filter((ticket) => ticket.status === 'ok').length;
  return { ok: acceptedCount > 0, reason: acceptedCount ? null : 'push_rejected', ticketsCount: tickets.length, acceptedCount };
}

export async function notifyProfileActivated(userId: number, profileType: string) {
  const label =
    profileType === 'EMPLOYEE'
      ? 'Сотрудник'
      : profileType === 'CLIENT'
      ? 'Клиент'
      : profileType === 'SUPPLIER'
      ? 'Поставщик'
      : 'Профиль';

  return sendPushToUser(userId, {
    title: 'Профиль подтверждён',
    body: `Ваш профиль «${label}» активирован. Можно входить в приложение.`,
    data: { type: 'PROFILE_STATUS', profileType, status: 'ACTIVE' },
    sound: 'default',
    channelId: 'profile-status',
  });
}


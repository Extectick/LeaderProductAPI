export function feedbackRecipientAllowed(
  event: {actorId: number; type: string},
  ticket: {ownerId: number; assigneeId: number | null; status: string},
  recipient: {userId: number; canManage: boolean},
) {
  if (event.actorId === recipient.userId) return false;
  if (recipient.userId === ticket.ownerId) return event.type !== 'CREATED';
  if (!recipient.canManage) return false;
  if (event.type === 'CREATED') return ticket.status === 'OPEN' && ticket.assigneeId === null;
  return event.actorId === ticket.ownerId && ticket.assigneeId === recipient.userId;
}

export function feedbackSettingsAllow(
  type: string,
  settings: {inAppNotificationsEnabled: boolean; pushNewMessage: boolean; pushStatusChanged: boolean} | null,
) {
  return settings?.inAppNotificationsEnabled !== false &&
    ((type === 'CREATED' || type === 'MESSAGE') ? settings?.pushNewMessage : settings?.pushStatusChanged) !== false;
}

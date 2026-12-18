import type { Namespace, Server, Socket } from 'socket.io';
import prisma from '../../prisma/client';
import { resolveServiceAccessForUser } from '../../services/serviceAccess';

let namespace: Namespace | undefined;

async function canReadBoard(userId: number) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { profileStatus: true, deletedAt: true } });
  if (!user || user.deletedAt || user.profileStatus === 'BLOCKED') return false;
  const access = await resolveServiceAccessForUser(userId, 'kanban');
  return !!(access?.isEmployee && access.visible && access.enabled);
}

export function registerKanbanSocket(io: Server, authenticate: (socket: Socket, next: (error?: Error) => void) => void) {
  const board = io.of('/kanban');
  namespace = board;
  board.use(authenticate);
  board.use(async (socket, next) => {
    const { userId, exp } = socket.data.user ?? {};
    if (!Number.isSafeInteger(userId) || userId <= 0 || !Number.isFinite(exp) || exp * 1000 <= Date.now()) {
      return next(new Error('Unauthorized'));
    }
    try {
      return await canReadBoard(userId) ? next() : next(new Error('Kanban access denied'));
    } catch {
      return next(new Error('Kanban unavailable'));
    }
  });
  board.on('connection', (socket) => {
    const expiry = setTimeout(() => socket.disconnect(), Math.min(2_147_483_647, socket.data.user.exp * 1000 - Date.now()));
    socket.on('disconnect', () => clearTimeout(expiry));
  });
}

/** The socket invalidates the board. Task and profile data stay behind the authenticated HTTP endpoint. */
export function notifyKanbanChanged() {
  if (!namespace) return;
  const sessions = new Map<number, Socket[]>();
  for (const socket of namespace.sockets.values()) {
    const id = socket.data.user.userId;
    const group = sessions.get(id) ?? [];
    group.push(socket);
    sessions.set(id, group);
  }
  for (const [id, group] of sessions) {
    void canReadBoard(id).then((allowed) => {
      for (const socket of group) {
        if (!socket.connected || socket.data.user.exp * 1000 <= Date.now()) continue;
        if (allowed) socket.emit('kanban:changed');
        else {
          socket.emit('kanban:denied');
          socket.disconnect();
        }
      }
    }).catch(() => {
      // A reconnect reloads the board if the database could not confirm access.
      for (const socket of group) socket.disconnect();
    });
  }
}

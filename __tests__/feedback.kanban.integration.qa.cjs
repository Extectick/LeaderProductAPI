const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createServer } = require('node:http');
const { once } = require('node:events');
const express = require('express');
const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');
// Use an installed Socket.IO client, e.g. the absolute path to LeaderProductAPP/node_modules/socket.io-client.
const { io } = require(process.env.KANBAN_QA_SOCKET_CLIENT || 'socket.io-client');
process.env.ACCESS_TOKEN_SECRET = randomUUID();

// Run against a dedicated, empty local PostgreSQL database after prisma db push and npm run build.
const url = new URL(process.env.DATABASE_URL);
assert.equal(url.hostname, '127.0.0.1');
assert.equal(url.pathname, '/feedback_board_test');
process.env.FEEDBACK_ENABLED = 'true';

const { default: prisma, pool } = require('../dist/prisma/client');
const { feedbackActor, createFeedbackTicket, listFeedbackBoard, changeFeedbackTicket, feedbackDetail, sendFeedbackMessage } =
  require('../dist/modules/feedback/feedback.service');
const { resolveServiceAccessForUser } = require('../dist/services/serviceAccess');

const { kanbanRouter } = require('../dist/modules/kanban/routes');
const { registerKanbanSocket } = require('../dist/modules/kanban/socket');
const app = express();
app.use(express.json());
app.use('/api/kanban', kanbanRouter);
const http = createServer(app);
const server = new Server(http);
registerKanbanSocket(server, (socket, next) => {
  try {
    socket.data.user = jwt.verify(socket.handshake.auth.token, process.env.ACCESS_TOKEN_SECRET);
    next();
  } catch {
    next(new Error('Unauthorized'));
  }
});

async function run() {
  const adminRole = await prisma.role.create({ data: { name: 'admin' } });
  const user = firstName => prisma.user.create({ data: { firstName, roleId: adminRole.id, profileStatus: 'ACTIVE', isActive: true } });
  const [owner, specialist, other] = await Promise.all([user('Автор'), user('Исполнитель'), user('Коллега')]);
  await prisma.service.create({ data: { key: 'feedback', name: 'Обратная связь' } });
  const kanban = await prisma.service.create({
    data: { key: 'kanban', name: 'Канбан', defaultVisible: false, defaultEnabled: false },
  });
  const grant = userId => prisma.serviceUserAccess.create({ data: { serviceId: kanban.id, userId, visible: true, enabled: true } });
  const access = async id => (await resolveServiceAccessForUser(id, 'kanban')).enabled;
  await grant(specialist.id);
  assert.equal(await access(specialist.id), false);
  const permission = await prisma.permission.create({ data: { name: 'manage_feedback' } });
  await prisma.rolePermissions.create({ data: { roleId: adminRole.id, permissionId: permission.id } });
  assert.equal(await access(specialist.id), true);
  assert.equal(await access(other.id), false);
  await grant(other.id);
  const [author, assignee, colleague] = await Promise.all([owner, specialist, other].map(({ id }) => feedbackActor(id)));
  const id = await createFeedbackTicket(author, {
    category: 'BUG', subject: 'Тестовая ошибка', text: 'Исходное сообщение',
    clientTicketId: 'test-ticket', clientMessageId: 'test-message', attachmentIds: [],
  });
  const getTicket = async () => (await listFeedbackBoard(assignee)).find(ticket => ticket.id === id);
  const initial = await getTicket();
  assert.equal(initial.status, 'OPEN');
  assert.equal(initial.ownerName, 'Автор');
  assert.equal(initial.unreadCount, 1);
  const move = (actor, status, updatedAt) => changeFeedbackTicket(actor, id, { type: 'board', status, updatedAt });
  await assert.rejects(move(author, 'IN_PROGRESS', initial.updatedAt), { status: 403 });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const base = 'http://127.0.0.1:' + http.address().port;
  const token = ({ id }) => jwt.sign({ userId: id, role: 'admin' }, process.env.ACCESS_TOKEN_SECRET, { expiresIn: '5m' });
  const headers = account => ({ authorization: 'Bearer ' + token(account), 'content-type': 'application/json' });
  const view = account => fetch(base + '/api/kanban/board', { headers: headers(account) });
  const connect = account => io(base + '/kanban', { auth: { token: token(account) }, transports: ['websocket'], reconnection: false });
  const denied = connect(owner);
  const sockets = [connect(specialist), connect(other)];
  try {
    await Promise.all([
      once(denied, 'connect_error', { signal: AbortSignal.timeout(5000) }),
      ...sockets.map(socket => once(socket, 'connect', { signal: AbortSignal.timeout(5000) })),
    ]);
    assert.equal((await view(owner)).status, 403);
    const changed = Promise.all(sockets.map(socket => once(socket, 'kanban:changed', { signal: AbortSignal.timeout(5000) })));
    const response = await fetch(base + '/api/kanban/tickets/' + id, {
      method: 'PATCH', headers: headers(specialist),
      body: JSON.stringify({ status: 'IN_PROGRESS', updatedAt: initial.updatedAt }),
    });
    assert.equal(response.status, 200, await response.text());
    await changed;
    for (const account of [specialist, other]) {
      const board = await (await view(account)).json();
      assert.equal(board.tickets[0].status, 'IN_PROGRESS');
    }
    const developer = await prisma.role.create({ data: { name: 'developer' } });
    await prisma.rolePermissions.create({ data: { roleId: developer.id, permissionId: permission.id } });
    await prisma.user.update({ where: { id: other.id }, data: { roleId: developer.id, currentProfileType: 'EMPLOYEE' } });
    const updated = await getTicket();
    const hide = (account, updatedAt) => fetch(base + '/api/kanban/tickets/' + id, {
      method: 'DELETE', headers: headers(account), body: JSON.stringify({ updatedAt }),
    });
    assert.equal((await hide(other, updated.updatedAt)).status, 403);
    assert.equal((await hide(specialist, initial.updatedAt)).status, 409);
    const hidden = once(sockets[0], 'kanban:changed', { signal: AbortSignal.timeout(5000) });
    assert.equal((await hide(specialist, updated.updatedAt)).status, 200);
    await hidden;
    assert.deepEqual((await (await view(specialist)).json()).tickets, []);
    assert.equal((await feedbackDetail(author, id)).messages[0].text, 'Исходное сообщение');
    await sendFeedbackMessage(author, id, { clientMessageId: 'followup-message', text: 'Новое сообщение', attachmentIds: [] });
    assert.equal((await getTicket()).status, 'IN_PROGRESS');
    await prisma.user.update({ where: { id: other.id }, data: { roleId: adminRole.id } });
  } finally {
    for (const socket of [denied, ...sockets]) socket.disconnect();
  }
  const claimed = await getTicket();
  assert.equal(claimed.assigneeId, specialist.id);
  assert.equal(claimed.assigneeName, 'Исполнитель');
  await assert.rejects(move(colleague, 'PLANNED', initial.updatedAt), { status: 409 });
  await assert.rejects(move(colleague, 'PLANNED', claimed.updatedAt), { status: 403 });
  await changeFeedbackTicket(author, id, { type: 'status', status: 'CLOSED' });
  const closed = await getTicket();
  assert.equal(closed.status, 'CLOSED');
  await assert.rejects(move(assignee, 'OPEN', closed.updatedAt), { status: 409 });
  await move(assignee, 'IN_PROGRESS', closed.updatedAt);
  await move(assignee, 'OPEN', (await getTicket()).updatedAt);
  assert.equal((await getTicket()).assigneeId, null);
  const detail = await feedbackDetail(author, id);
  assert.equal(detail.ticket.status, 'OPEN');
  assert.equal(detail.messages.length, 6);
  assert.equal(await prisma.feedbackEvent.count({ where: { ticketId: id } }), 6);
  assert.equal(await prisma.kanbanTask.count(), 0);
  console.log('Feedback board integration passed');
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  await server.close();
  await prisma.$disconnect();
  await pool.end();
});

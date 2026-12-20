const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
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
process.env.NODE_ENV = 'test';

const { default: prisma, pool } = require('../dist/prisma/client');
const { feedbackActor, createFeedbackTicket, listFeedbackBoard, changeFeedbackTicket, feedbackDetail, sendFeedbackMessage, listFeedbackTickets, readFeedbackAttachment } =
  require('../dist/modules/feedback/feedback.service');
const { resolveServiceAccessForUser } = require('../dist/services/serviceAccess');

const { processPendingKanbanActions } = require('../dist/modules/kanban/pending');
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
  await assert.rejects(move({ ...author, canManage: false }, 'IN_PROGRESS', initial.updatedAt), { status: 403 });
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
    const endpoint = base + '/api/kanban/tickets/' + id;
    const remove = (account, body, suffix = '/permanent') => fetch(endpoint + suffix, {
      method: 'DELETE', headers: headers(account), body: JSON.stringify(body),
    });
    const confirmation = { updatedAt: updated.updatedAt, confirm: 'DELETE_FEEDBACK' };
    assert.equal((await remove(specialist, { updatedAt: updated.updatedAt }, '')).status, 409);
    assert.equal((await remove(specialist, { updatedAt: updated.updatedAt })).status, 400);
    assert.equal((await remove(owner, confirmation)).status, 403);
    assert.equal((await remove(other, confirmation)).status, 403);
    assert.equal((await remove(specialist, { ...confirmation, updatedAt: initial.updatedAt })).status, 409);
    assert.equal((await (await view(other)).json()).tickets[0].canDelete, false);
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
  const attachment = await prisma.feedbackAttachment.create({ data: {
    ownerId: owner.id, messageId: detail.messages[0].id, mimeType: 'image/png', size: 1, bytes: new Uint8Array([1]),
  } });
  await prisma.feedbackRead.create({ data: { userId: specialist.id, ticketId: id, lastMessageId: detail.messages[0].id } });
  await prisma.user.update({ where: { id: other.id }, data: { roleId: (await prisma.role.findUnique({ where: { name: 'developer' } })).id, currentProfileType: 'EMPLOYEE' } });
  assert.equal((await (await view(other)).json()).tickets[0].canDelete, true);
  const liveSockets = [connect(specialist), connect(other)];
  try {
    await Promise.all(liveSockets.map(socket => once(socket, 'connect', { signal: AbortSignal.timeout(5000) })));
    let baselineVersion = detail.ticket.updatedAt;
    const queue = (account, action, fields = {}) => fetch(base + '/api/kanban/tickets/' + id + '/pending', {
      method: 'POST', headers: headers(account),
      body: JSON.stringify({
        action, updatedAt: baselineVersion, requestId: randomUUID(),
        ...(action === 'delete' ? { confirm: 'DELETE_FEEDBACK' } : {}), ...fields,
      }),
    });
    const undo = (account, requestId) => fetch(base + '/api/kanban/pending/' + requestId + '/undo', {
      method: 'POST', headers: headers(account), body: '{}',
    });
    async function submit(account, action, fields) {
      const response = await queue(account, action, fields);
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.ok, true);
      assert.ok(body.remainingMs > 0 && body.remainingMs <= 10_000);
      return body;
    }
    assert.equal((await queue(owner, 'delete')).status, 403);
    assert.equal((await queue(other, 'delete', { confirm: null })).status, 400);
    assert.equal((await queue(other, 'complete', { updatedAt: initial.updatedAt })).status, 409);

    const historyMode = { mode: 'untilNextAction' };
    const history = () => fetch(base + '/api/kanban/board?mode=untilNextAction', { headers: headers(other) })
      .then(response => response.json());
    const commit = (account, requestId) => fetch(base + '/api/kanban/pending/' + requestId + '/commit', {
      method: 'POST', headers: headers(account), body: '{}',
    });
    async function defer(action, fields = {}) {
      const response = await queue(other, action, { ...historyMode, ...fields });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.ok, true);
      assert.equal(body.mode, historyMode.mode);
      assert.equal(body.remainingMs, null);
      return body;
    }
    assert.equal((await queue(owner, 'delete', historyMode)).status, 403);
    assert.equal((await queue(other, 'delete', { ...historyMode, confirm: null })).status, 400);
    assert.equal((await queue(other, 'complete', { ...historyMode, updatedAt: initial.updatedAt })).status, 409);

    const deferred = await defer('complete');
    await delay(10100);
    await processPendingKanbanActions();
    assert.equal((await getTicket()).status, 'OPEN');
    assert.ok((await history()).pending.some(item => item.requestId === deferred.requestId &&
      item.mode === historyMode.mode && item.remainingMs === null));
    assert.equal((await (await view(other)).json()).pending.some(item => item.requestId === deferred.requestId), false);
    assert.ok([403, 404, 409].includes((await commit(specialist, deferred.requestId)).status));
    assert.ok([403, 404, 409].includes((await undo(specialist, deferred.requestId)).status));
    assert.equal((await undo(other, deferred.requestId)).status, 200);
    assert.equal((await getTicket()).status, 'OPEN');

    const redo = await defer('complete');
    assert.notEqual(redo.requestId, deferred.requestId);
    const committed = Promise.all(liveSockets.map(socket => once(socket, 'kanban:changed', {
      signal: AbortSignal.timeout(5000),
    })));
    assert.equal((await commit(other, redo.requestId)).status, 200);
    await committed;
    assert.equal((await commit(other, redo.requestId)).status, 200);
    const completed = await getTicket();
    assert.equal(completed.status, 'CLOSED');
    assert.equal((await undo(other, redo.requestId)).status, 409);

    const undoRemoval = await defer('delete', { updatedAt: completed.updatedAt });
    assert.equal((await undo(other, undoRemoval.requestId)).status, 200);
    assert.equal(await prisma.feedbackAttachment.count({ where: { id: attachment.id } }), 1);
    const staleDeferred = await defer('delete', { updatedAt: completed.updatedAt });
    await changeFeedbackTicket(author, id, { type: 'reopen' });
    assert.equal((await commit(other, staleDeferred.requestId)).status, 409);
    await processPendingKanbanActions();
    assert.ok(await getTicket());
    await move(colleague, 'OPEN', (await getTicket()).updatedAt);
    const newBaseline = await feedbackDetail(author, id);

    baselineVersion = newBaseline.ticket.updatedAt;
    const completion = await submit(other, 'complete');
    const board = await (await view(other)).json();
    assert.ok(board.pending.some(item => item.ticketId === id && item.requestId === completion.requestId && item.action === 'complete'));
    assert.equal((await getTicket()).status, 'OPEN');
    assert.equal((await (await view(specialist)).json()).pending.some(item => item.requestId === completion.requestId), false);
    assert.ok([403, 404, 409].includes((await undo(specialist, completion.requestId)).status));
    assert.equal((await undo(other, completion.requestId)).status, 200);

    const removal = await submit(other, 'delete');
    assert.equal((await undo(other, removal.requestId)).status, 200);
    assert.equal((await feedbackDetail(author, id)).messages.length, newBaseline.messages.length);
    assert.equal(await prisma.feedbackAttachment.count({ where: { id: attachment.id } }), 1);

    const staleRemoval = await submit(other, 'delete');
    await sendFeedbackMessage(author, id, { clientMessageId: 'during-undo-window', text: 'Уточнение', attachmentIds: [] });
    await delay(staleRemoval.remainingMs + 50);
    await processPendingKanbanActions();
    const amended = await feedbackDetail(author, id);
    assert.equal(amended.messages.length, newBaseline.messages.length + 1);
    assert.equal(amended.ticket.status, 'OPEN');
    const outcomes = await prisma.kanbanPendingAction.findMany({
      where: { requestId: { in: [completion.requestId, removal.requestId, staleRemoval.requestId] } },
    });
    const byId = new Map(outcomes.map(row => [row.requestId, row.outcome]));
    assert.equal(byId.get(completion.requestId), 'undone');
    assert.equal(byId.get(removal.requestId), 'undone');
    assert.equal(byId.get(staleRemoval.requestId), 'cancelled');
    assert.equal((await (await view(other)).json()).pending.some(item => item.requestId === staleRemoval.requestId), false);

    const finish = await submit(other, 'complete', { updatedAt: amended.ticket.updatedAt });
    assert.equal((await getTicket()).status, 'OPEN');
    await processPendingKanbanActions();
    assert.equal((await getTicket()).status, 'OPEN');
    await delay(finish.remainingMs + 50);
    assert.equal((await undo(other, finish.requestId)).status, 409);
    await processPendingKanbanActions();
    const finished = await getTicket();
    assert.equal(finished.status, 'CLOSED');

    const finalRemoval = await defer('delete', { updatedAt: finished.updatedAt });
    assert.equal((await feedbackDetail(author, id)).messages.length, amended.messages.length + 1);
    const deleted = Promise.all(liveSockets.map(socket => once(socket, 'kanban:changed', { signal: AbortSignal.timeout(15000) })));
    assert.equal((await commit(other, finalRemoval.requestId)).status, 200);
    await deleted;
    assert.deepEqual((await (await view(specialist)).json()).tickets, []);
    await assert.rejects(feedbackDetail(author, id), { status: 404 });
    assert.equal(await prisma.feedbackMessage.count({ where: { ticketId: id } }), amended.messages.length + 1);
    assert.ok(await prisma.feedbackEvent.count({ where: { ticketId: id } }));
    assert.equal(await prisma.feedbackRead.count({ where: { ticketId: id } }), 1);
    assert.equal(await prisma.feedbackAttachment.count({ where: { id: attachment.id } }), 1);
    await assert.rejects(readFeedbackAttachment(author, attachment.id), { status: 404 });
    assert.equal((await listFeedbackTickets(author, { scope: 'mine', limit: 10 })).tickets.length, 0);
  } finally {
    for (const socket of liveSockets) socket.disconnect();
  }
  await grant(owner.id);
  const ownedId = await createFeedbackTicket(author, {
    category: 'SUGGESTION', subject: 'Собственное обращение', text: 'Описание',
    clientTicketId: 'owner-ticket', clientMessageId: 'owner-message', attachmentIds: [],
  });
  const ownedEndpoint = base + '/api/kanban/tickets/' + ownedId;
  const own = async () => (await feedbackDetail(author, ownedId)).ticket;
  const dragOwn = (status, updatedAt) => fetch(ownedEndpoint, {
    method: 'PATCH', headers: headers(owner), body: JSON.stringify({ status, updatedAt }),
  });
  const moveOwn = async status => assert.equal((await dragOwn(status, (await own()).updatedAt)).status, 200);
  await changeFeedbackTicket(assignee, ownedId, { type: 'claim' });
  const foreignAssignment = await own();
  await moveOwn('CLOSED');
  assert.equal((await own()).assigneeId, specialist.id);
  assert.equal((await dragOwn('PLANNED', foreignAssignment.updatedAt)).status, 409);
  await moveOwn('PLANNED');
  assert.equal((await own()).assigneeId, specialist.id);
  await moveOwn('OPEN');
  await moveOwn('PLANNED');
  assert.equal((await own()).assigneeId, owner.id);
  await changeFeedbackTicket(author, ownedId, { type: 'status', status: 'NEEDS_INFO' });
  await sendFeedbackMessage(author, ownedId, { clientMessageId: 'owner-follow-up', text: 'Уточнение', attachmentIds: [] });
  assert.equal((await own()).status, 'IN_PROGRESS');
  const scheduleClose = async () => {
    const response = await fetch(ownedEndpoint + '/pending', {
      method: 'POST', headers: headers(owner),
      body: JSON.stringify({ action: 'complete', mode: 'untilNextAction', updatedAt: (await own()).updatedAt, requestId: randomUUID() }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).requestId;
  };
  const settle = (id, action) => fetch(base + '/api/kanban/pending/' + id + '/' + action, {
    method: 'POST', headers: headers(owner), body: '{}',
  });
  const undoneClose = await scheduleClose();
  assert.equal((await settle(undoneClose, 'undo')).status, 200);
  assert.equal((await own()).status, 'IN_PROGRESS');
  const committedClose = await scheduleClose();
  assert.equal((await settle(committedClose, 'commit')).status, 200);
  assert.equal((await own()).status, 'CLOSED');
  assert.equal((await own()).assigneeId, owner.id);
  await moveOwn('NEEDS_INFO');
  await moveOwn('OPEN');
  assert.equal((await own()).assigneeId, null);
  await moveOwn('CLOSED');
  assert.equal((await own()).assigneeId, null);
  await moveOwn('IN_PROGRESS');
  assert.equal((await own()).assigneeId, owner.id);
  const api = async (path, account, method = 'GET', data, expected = 200) => {
    const response = await fetch(base + '/api/kanban' + path, {
      headers: headers(account), method, body: data === undefined ? undefined : JSON.stringify(data),
    });
    const body = await response.json();
    assert.equal(response.status, expected, JSON.stringify(body));
    return body;
  };
  assert.deepEqual(new Set((await api('/assignees', owner)).assignees.map(account => account.id)),
    new Set([owner.id, specialist.id, other.id]));
  const data = { subject: 'Новая задача из доски', text: 'Содержание задачи', requestId: randomUUID() };
  const [first, retry] = await Promise.all([
    api('/tickets', owner, 'POST', data),
    api('/tickets', owner, 'POST', data),
  ]);
  assert.deepEqual(first, retry);
  const taskPath = '/tickets/' + first.ticketId;
  const ticket = (await (await view(owner)).json()).tickets.find(entry => entry.id === first.ticketId);
  assert.equal(ticket.lastMessageText, data.text);
  assert.ok(ticket.lastMessageAt);
  assert.equal(ticket.canAssign, true);
  assert.equal(ticket.canRename, true);
  assert.ok(ticket.createdAt);
  const items = (await listFeedbackTickets(author, { scope: 'queue', limit: 10 })).tickets;
  const listedChat = items.find(entry => entry.id === first.ticketId);
  assert.equal(listedChat.category, 'SUGGESTION');
  assert.deepEqual(ticket.lastMessage, JSON.parse(JSON.stringify(listedChat.lastMessage)));
  const assign = (account, assigneeId, updatedAt, expected) => api(
    taskPath + '/assignee', account, 'PATCH', { assigneeId, updatedAt }, expected,
  );
  const replay = (token, direction, updatedAt, account = owner, expected = 200) => api(
    '/history/' + token + '/' + direction, account, 'POST', { updatedAt }, expected,
  );
  const rename = (account, subject, updatedAt, expected) => api(
    taskPath + '/subject', account, 'PATCH', { subject, updatedAt }, expected,
  );
  await rename(owner, '   ', ticket.updatedAt, 400);
  await rename(owner, 'x'.repeat(201), ticket.updatedAt, 400);
  const renamed = await rename(owner, '  Новая тема  ', ticket.updatedAt);
  assert.equal(renamed.subject, 'Новая тема');
  assert.ok(renamed.historyId);
  await rename(owner, 'Устаревшее изменение', ticket.updatedAt, 409);
  const unchanged = await rename(owner, renamed.subject, renamed.updatedAt);
  assert.equal(unchanged.updatedAt, renamed.updatedAt);
  assert.equal(unchanged.historyId, undefined);
  const undoneRename = await replay(renamed.historyId, 'undo', renamed.updatedAt);
  assert.equal(undoneRename.subject, data.subject);
  const redoneRename = await replay(renamed.historyId, 'redo', undoneRename.updatedAt);
  assert.equal(redoneRename.subject, renamed.subject);
  assert.equal((await feedbackDetail(author, first.ticketId)).ticket.subject, renamed.subject);
  const unavailable = await user('Без доступа к доске');
  await assign(owner, unavailable.id, redoneRename.updatedAt, 409);
  const assigned = await assign(owner, specialist.id, redoneRename.updatedAt);
  assert.equal(assigned.status, 'IN_PROGRESS');
  assert.equal(assigned.assigneeName, 'Исполнитель');
  await assign(other, other.id, assigned.updatedAt, 403);
  await rename(other, 'Нет доступа', assigned.updatedAt, 403);
  await replay(assigned.historyId, 'undo', assigned.updatedAt, specialist, 409);
  const completed = await api(taskPath, owner, 'PATCH', { status: 'CLOSED', updatedAt: assigned.updatedAt });
  const trashed = await api(taskPath + '/trash', owner, 'POST', { updatedAt: completed.updatedAt });
  assert.equal(trashed.trashed, true);
  assert.equal((await api('/trash', owner)).tickets.some(item => item.id === first.ticketId), true);
  assert.equal((await (await view(owner)).json()).tickets.some(item => item.id === first.ticketId), false);
  await assert.rejects(sendFeedbackMessage(author, first.ticketId, {
    clientMessageId: 'trash-followup', text: 'reply', attachmentIds: [],
  }), { status: 404 });
  const untrash = await replay(trashed.historyId, 'undo', trashed.updatedAt);
  assert.equal(untrash.trashed, false);
  assert.equal(untrash.status, 'CLOSED');
  assert.equal(untrash.beforeId, null);
  assert.equal((await feedbackDetail(author, first.ticketId)).messages[0].text, data.text);
  const reopen = await replay(completed.historyId, 'undo', untrash.updatedAt);
  assert.equal(reopen.status, 'IN_PROGRESS');
  const unassign = await replay(assigned.historyId, 'undo', reopen.updatedAt);
  assert.equal(unassign.assigneeId, null);
  assert.equal(unassign.status, 'OPEN');
  const reassign = await replay(assigned.historyId, 'redo', unassign.updatedAt);
  const reclose = await replay(completed.historyId, 'redo', reassign.updatedAt);
  const retrash = await replay(trashed.historyId, 'redo', reclose.updatedAt);
  assert.equal(retrash.trashed, true);
  const restored = await api(taskPath + '/restore', owner, 'POST', { updatedAt: retrash.updatedAt });
  assert.equal(restored.status, 'CLOSED');
  assert.equal(restored.trashed, false);
  assert.equal(restored.assigneeId, specialist.id);
  assert.equal((await feedbackDetail(author, first.ticketId)).messages[0].text, data.text);
  const peerMove = await api(taskPath, specialist, 'PATCH', { status: 'IN_PROGRESS', updatedAt: restored.updatedAt });
  const returnToClosed = await api(taskPath, specialist, 'PATCH', { status: 'CLOSED', updatedAt: peerMove.updatedAt });
  await replay(restored.historyId, 'undo', returnToClosed.updatedAt, owner, 409);
  const boardFor = async account => (await api('/board', account)).tickets;
  const card = async (account, id) => (await boardFor(account)).find(ticket => ticket.id === id);
  const patch = (account, id, fields, code = 200) => api('/tickets/' + id, account, 'PATCH', fields, code);
  const comment = (account, value, updatedAt, code = 200) =>
    api(taskPath + '/comment', account, 'PATCH', { comment: value, updatedAt }, code);

  // A Kanban admin can edit a card assigned to a different employee.
  const authored = await feedbackDetail(author, first.ticketId);
  const peerCard = await card(other, first.ticketId);
  await prisma.user.update({ where: { id: other.id }, data: { roleId: adminRole.id } });
  const note = 'Закрытый комментарий';
  const edited = await comment(other, '  ' + note + '  ', peerCard.updatedAt);
  assert.equal(edited.adminComment, note);
  assert.equal(edited.historyId, undefined);
  const adminView = await card(owner, first.ticketId);
  assert.equal(adminView.adminComment, note);
  assert.equal(adminView.canEditComment, true);
  assert.equal(adminView.chatUpdatedAt, authored.ticket.updatedAt.toISOString());
  assert.ok(Object.hasOwn(adminView, 'ownerAvatarUrl'));
  assert.ok(Object.hasOwn(adminView, 'assigneeAvatarUrl'));
  assert.equal((await feedbackDetail(author, first.ticketId)).ticket.updatedAt.getTime(), authored.ticket.updatedAt.getTime());
  assert.ok(!JSON.stringify(await feedbackDetail(author, first.ticketId)).includes(note));
  assert.ok(!JSON.stringify(await listFeedbackTickets(author, { scope: 'queue', limit: 30 })).includes(note));
  await comment(other, 'stale', peerCard.updatedAt, 409);
  await prisma.user.update({ where: { id: other.id }, data: { roleId: (await prisma.role.findUnique({ where: { name: 'developer' } })).id } });
  const nonAdminView = await card(other, first.ticketId);
  assert.equal(nonAdminView.canEditComment, false);
  assert.equal(Object.hasOwn(nonAdminView, 'adminComment'), false);
  await comment(other, null, edited.updatedAt, 403);
  await comment(unavailable, null, edited.updatedAt, 403);
  assert.equal((await comment(owner, ' ', edited.updatedAt)).adminComment, null);

  const ids = [];
  for (const subject of ['Первая', 'Вторая', 'Третья']) {
    ids.push((await api('/tickets', owner, 'POST', { subject, text: subject, requestId: randomUUID() })).ticketId);
  }
  const [a, b, c] = ids;
  const order = async (status, account = owner) =>
    (await boardFor(account)).filter(ticket => ids.includes(ticket.id) && ticket.status === status).map(ticket => ticket.id);
  assert.deepEqual(await order('OPEN'), [c, b, a]);
  const version = (await card(owner, a)).updatedAt;
  const placed = await patch(owner, a, { status: 'OPEN', updatedAt: version, beforeId: b });
  assert.ok(placed.historyId);
  assert.equal(placed.beforeId, b);
  assert.deepEqual(await order('OPEN', specialist), [c, a, b]);
  assert.equal((await feedbackDetail(author, a)).ticket.updatedAt.toISOString(), version);
  assert.equal((await card(owner, a)).chatUpdatedAt, version);
  await patch(owner, a, { status: 'OPEN', updatedAt: placed.updatedAt, beforeId: a }, 409);
  await patch(owner, a, { status: 'OPEN', updatedAt: placed.updatedAt, beforeId: first.ticketId }, 409);
  await patch(owner, a, { status: 'CLOSED', updatedAt: version, beforeId: null }, 409);
  const moved = await patch(owner, a, { status: 'CLOSED', updatedAt: placed.updatedAt, beforeId: first.ticketId });
  await replay(placed.historyId, 'undo', moved.updatedAt, owner, 409);
  assert.equal((await boardFor(owner)).filter(ticket => ticket.status === 'CLOSED').at(-2).id, a);
  const undoMoved = await replay(moved.historyId, 'undo', moved.updatedAt);
  assert.equal(undoMoved.beforeId, b);
  assert.deepEqual(await order('OPEN'), [c, a, b]);
  const undoPlaced = await replay(placed.historyId, 'undo', undoMoved.updatedAt);
  assert.deepEqual(await order('OPEN'), [c, b, a]);
  const redoPlaced = await replay(placed.historyId, 'redo', undoPlaced.updatedAt);
  assert.deepEqual(await order('OPEN'), [c, a, b]);
  await replay(moved.historyId, 'redo', redoPlaced.updatedAt);
  assert.deepEqual(await order('OPEN'), [c, b]);
  const cVersion = (await card(owner, c)).updatedAt;
  const bVersion = (await card(owner, b)).updatedAt;
  const [movedB, movedC] = await Promise.all([
    patch(owner, b, { status: 'CLOSED', updatedAt: bVersion, beforeId: null }),
    patch(owner, c, { status: 'CLOSED', updatedAt: cVersion, beforeId: a }),
  ]);
  assert.equal(movedB.beforeId, null);
  assert.equal(movedC.beforeId, a);
  assert.deepEqual(await order('CLOSED', specialist), [c, a, b]);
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

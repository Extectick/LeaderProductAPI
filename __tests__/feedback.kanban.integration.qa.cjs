const assert = require('node:assert/strict');

// Run against a dedicated, empty local PostgreSQL database after prisma db push and npm run build.
const url = new URL(process.env.DATABASE_URL);
assert.equal(url.hostname, '127.0.0.1');
assert.equal(url.pathname, '/feedback_board_test');
process.env.FEEDBACK_ENABLED = 'true';

const { default: prisma, pool } = require('../dist/prisma/client');
const { feedbackActor, createFeedbackTicket, listFeedbackBoard, changeFeedbackTicket, feedbackDetail } =
  require('../dist/modules/feedback/feedback.service');
const { resolveServiceAccessForUser } = require('../dist/services/serviceAccess');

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
  await move(assignee, 'IN_PROGRESS', initial.updatedAt);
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
  assert.equal(detail.messages.length, 5);
  assert.equal(await prisma.feedbackEvent.count({ where: { ticketId: id } }), 5);
  assert.equal(await prisma.kanbanTask.count(), 0);
  console.log('Feedback board integration passed');
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  await prisma.$disconnect();
  await pool.end();
});

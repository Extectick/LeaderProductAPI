import { Router } from 'express';
import { z } from 'zod';
import { notifyKanbanChanged } from './socket';
import { authenticateToken } from '../../middleware/auth';
import { checkUserStatus } from '../../middleware/checkUserStatus';
import { authorizeServiceAccess } from '../../middleware/serviceAccess';
import prisma from '../../prisma/client';
import { resolveObjectUrl } from '../../storage/minio';
import { ErrorCodes, errorResponse, successResponse } from '../../utils/apiResponse';

const columns = [
  { key: 'new', title: 'Новые' },
  { key: 'in_progress', title: 'В работе' },
  { key: 'done', title: 'Готово' },
];
const dbId = z.number().int().positive().max(2_147_483_647);
const columnKey = z.string().refine((key) => columns.some((column) => column.key === key));
const taskInput = z.object({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(4000),
  columnKey,
  assigneeId: dbId.nullable(),
}).strict();
const updateInput = taskInput.partial().extend({
  revision: dbId,
}).refine(({ revision, ...changes }) => Object.keys(changes).length > 0);

const taskSelect = { id: true, title: true, description: true, columnKey: true, assigneeId: true, revision: true } as const;
const employeeWhere = { deletedAt: null, isActive: true, profileStatus: 'ACTIVE' as const, employeeProfile: { is: { status: 'ACTIVE' as const } } };
const employeeSelect = {
  id: true,
  firstName: true,
  lastName: true,
  avatarUrl: true,
  employeeProfile: { select: { avatarUrl: true } },
} as const;

export const kanbanRouter = Router();

kanbanRouter.use(authenticateToken, checkUserStatus, authorizeServiceAccess('kanban'), (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

kanbanRouter.get('/', async (_req, res) => {
  const [tasks, employees] = await Promise.all([
    prisma.kanbanTask.findMany({ select: taskSelect, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
    prisma.user.findMany({ where: employeeWhere, select: employeeSelect, orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }, { id: 'asc' }] }),
  ]);
  const activeIds = new Set(employees.map(({ id }) => id));
  const previousAssigneeIds = [...new Set(tasks.flatMap(({ assigneeId }) =>
    assigneeId === null || activeIds.has(assigneeId) ? [] : [assigneeId],
  ))];
  const previousAssignees = previousAssigneeIds.length
    ? await prisma.user.findMany({ where: { id: { in: previousAssigneeIds }, deletedAt: null }, select: employeeSelect })
    : [];
  const people = await Promise.all([...employees, ...previousAssignees].map(async (employee) => ({
    id: employee.id,
    name: [employee.firstName, employee.lastName].filter(Boolean).join(' ') || 'Сотрудник',
    avatarUrl: await resolveObjectUrl(employee.employeeProfile?.avatarUrl ?? employee.avatarUrl),
    assignable: activeIds.has(employee.id),
  })));

  res.json(successResponse({ columns, tasks, people }));
});

kanbanRouter.post('/tasks', async (req, res) => {
  const parsed = taskInput.extend({ requestId: z.string().uuid() }).safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json(errorResponse('Проверьте название, описание и колонку', ErrorCodes.VALIDATION_ERROR));
  }
  const { assigneeId, requestId } = parsed.data;
  const existing = await prisma.kanbanTask.findUnique({ where: { requestId }, select: taskSelect });
  if (existing) return res.json(successResponse(existing));
  if (assigneeId !== null && !await prisma.user.findFirst({ where: { ...employeeWhere, id: assigneeId }, select: { id: true } })) {
    return res.status(400).json(errorResponse('Выбранный сотрудник недоступен', ErrorCodes.VALIDATION_ERROR));
  }
  const created = await prisma.kanbanTask.createMany({ data: parsed.data, skipDuplicates: true });
  const task = await prisma.kanbanTask.findUniqueOrThrow({ where: { requestId }, select: taskSelect });
  if (created.count) notifyKanbanChanged();
  return res.status(created.count ? 201 : 200).json(successResponse(task));
});

kanbanRouter.patch('/tasks/:id', async (req, res) => {
  const id = Number(req.params.id);
  const parsed = updateInput.safeParse(req.body);
  if (!dbId.safeParse(id).success || !parsed.success) {
    return res.status(400).json(errorResponse('Проверьте данные задачи', ErrorCodes.VALIDATION_ERROR));
  }
  const { revision, assigneeId, ...changes } = parsed.data;
  if (assigneeId != null && !await prisma.user.findFirst({ where: { ...employeeWhere, id: assigneeId }, select: { id: true } })) {
    return res.status(400).json(errorResponse('Выбранный сотрудник недоступен', ErrorCodes.VALIDATION_ERROR));
  }
  const [task] = await prisma.kanbanTask.updateManyAndReturn({
    where: { id, revision },
    select: taskSelect,
    data: { ...changes, assigneeId, revision: { increment: 1 } },
  });
  if (!task) {
    return res.status(409).json(errorResponse('Задачу уже изменили. Откройте карточку снова', ErrorCodes.CONFLICT));
  }
  notifyKanbanChanged();
  return res.json(successResponse(task));
});

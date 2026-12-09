import express from 'express';
import JSZip from 'jszip';
import { extractRawText } from 'mammoth';
import request from 'supertest';
import { getClientOrderByGuid } from '../src/modules/clientOrders/clientOrders.service';
import { orderShareManagerRouter } from '../src/modules/orderShare/orderShare.routes';
import prisma from '../src/prisma/client';

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: {
  order: { findUnique: jest.fn(), update: jest.fn() },
  orderShareLink: { upsert: jest.fn() },
  $transaction: jest.fn(),
} }));
jest.mock('../src/modules/clientOrders/clientOrders.service', () => ({ getClientOrderByGuid: jest.fn() }));
jest.mock('../src/modules/orderShare/orderShare.weightRefresh', () => ({ scheduleShareWeightRefresh: jest.fn() }));
jest.mock('../src/middleware/auth', () => ({
  authenticateToken: (req: any, res: any, next: any) => {
    if (!req.get('x-test-user-id')) return res.status(401).end();
    req.user = { userId: Number(req.get('x-test-user-id')) };
    next();
  },
  authorizePermissions: () => (_req: any, _res: any, next: any) => next(),
}));
jest.mock('../src/middleware/checkUserStatus', () => ({ checkUserStatus: (_req: any, _res: any, next: any) => next() }));
jest.mock('../src/middleware/serviceAccess', () => ({ authorizeServiceAccess: () => (_req: any, _res: any, next: any) => next() }));
jest.mock('../src/storage/minio', () => ({ downloadBuffer: jest.fn() }));

const app = express();
app.use(express.json());
app.use('/api/order-sharing', orderShareManagerRouter);
const guid = 'a3e51711-17ea-47ad-9a46-dc328db2c577';
const url = `/api/order-sharing/${guid}/export`;
const db = prisma as any;
const live = jest.mocked(getClientOrderByGuid);
const order = {
  guid,
  createdByUserId: 100,
  revision: 3,
  status: 'DRAFT',
  origin: 'local',
  number1c: null,
  createdAt: new Date('2026-12-09T01:00:00Z'),
  deliveryDate: new Date('2026-12-11T00:00:00Z'),
  deliveryMethod: 'Доставка',
  deliveryAddress: { fullAddress: 'Ленина, 4', comment: 'Внутренний ориентир' },
  organization: { name: 'Поставщик' },
  counterparty: { guid: 'customer', name: 'Тестовый клиент' },
  currency: 'RUB',
  totalAmount: '27.01',
  generalDiscountAmount: '8.99',
  comment: 'Внутренний комментарий',
  items: [{
    id: 'one',
    product: { guid: 'p-0', article: '00123', name: '=2+2' },
    price: '3.60',
    quantity: '2.5',
    lineAmount: '27.01',
    package: { name: 'упак.', multiplier: '4' },
    appliedDiscountPercent: '25',
    receiptPrice: '0.91',
    profit: '17.55',
  }, {
    id: 'cancelled',
    isCancelled: true,
    product: { guid: 'p-1', name: 'Снятый товар' },
    price: '1',
    quantity: '1',
    lineAmount: '1',
  }],
};

const requestAs = (owner = 100) => request(app).post(url).set('x-test-user-id', String(owner));

beforeEach(() => {
  jest.clearAllMocks();
  db.$transaction.mockImplementation(async (fn: any) => fn(db));
  db.order.findUnique.mockResolvedValue(order);
});

it('exports real numeric XLSX cells, preserving article text and the saved price, amount and total', async () => {
  const response = await requestAs().send({ format: 'xlsx', revision: 3 }).expect(200).expect('Cache-Control', 'private, no-store');
  const file = response.body.data;
  expect(file).toMatchObject({
    orderGuid: guid, revision: 3, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    fileName: expect.stringMatching(/^Предложение-a3e51711-\d{4}-\d{2}-\d{2}\.xlsx$/),
  });
  const workbook = await JSZip.loadAsync(Buffer.from(file.base64, 'base64'));
  const worksheet = await workbook.file('xl/worksheets/sheet1.xml')!.async('string');
  const strings = await workbook.file('xl/sharedStrings.xml')?.async('string') ?? '';
  expect(worksheet).toMatch(/<c\b[^>]*\br="D\d+"[^>]*><v>2\.5<\/v><\/c>/);
  expect(worksheet).toMatch(/<c\b[^>]*\br="E\d+"[^>]*><v>14\.4<\/v><\/c>/);
  expect(worksheet).toMatch(/<c\b[^>]*\br="F\d+"[^>]*><v>27\.01<\/v><\/c>/);
  expect(worksheet).not.toContain('<f>');
  expect(worksheet + strings).toContain('00123');
  expect(worksheet + strings).toContain('=2+2');
  expect(worksheet + strings).not.toMatch(/Внутренний|Снятый товар|17\.55|0\.91/);
  expect(db.order.update).not.toHaveBeenCalled();
  expect(db.orderShareLink.upsert).not.toHaveBeenCalled();
  expect(live).not.toHaveBeenCalled();
});

it('generates a Word offer independently of the link configuration', async () => {
  const previous = process.env.ORDER_SHARING_ENABLED;
  delete process.env.ORDER_SHARING_ENABLED;
  try {
    await request(app).get(`/api/order-sharing/${guid}/share`).set('x-test-user-id', '100').expect(404);
    const response = await requestAs().send({ format: 'docx', revision: 3 }).expect(200);
    const file = response.body.data;
    expect(file).toMatchObject({ orderGuid: guid, revision: 3,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    const document = await extractRawText({ buffer: Buffer.from(file.base64, 'base64') });
    expect(document.value).toContain('Коммерческое предложение');
    expect(document.value).toContain('Организация: Поставщик');
    expect(document.value).toContain('Дата поставки: 11.12.2026');
    expect(document.value).toContain('Итого: 27,01 RUB');
    expect(document.value).not.toMatch(/Внутренний|Снятый товар|17,55|0,91/);
    expect(db.orderShareLink.upsert).not.toHaveBeenCalled();
  } finally {
    if (previous === undefined) delete process.env.ORDER_SHARING_ENABLED;
    else process.env.ORDER_SHARING_ENABLED = previous;
  }
});

it('requires authentication, ownership, a valid format and the exact durable revision for local orders', async () => {
  await request(app).post(url).send({ format: 'docx', revision: 3 }).expect(401);
  await requestAs(101).send({ format: 'xlsx', revision: 3 }).expect(404);
  await requestAs().send({ format: 'pdf', revision: 3 }).expect(400);
  await requestAs().send({ format: 'xlsx', revision: 2 }).expect(409);
  await requestAs().send({ format: 'xlsx' }).expect(409);
  expect(live).not.toHaveBeenCalled();
  expect(db.orderShareLink.upsert).not.toHaveBeenCalled();
});

it('uses an owner-authorized live 1C detail when the order has no local revision', async () => {
  db.order.findUnique.mockResolvedValue(null);
  live.mockResolvedValue({ ...order, origin: 'onec', documentGuid: guid } as any);
  const response = await requestAs().send({ format: 'xlsx' }).expect(200);
  expect(response.body.data).toMatchObject({ orderGuid: guid, revision: null });
  expect(live).toHaveBeenCalledWith(guid, 100);
  await requestAs().send({ format: 'xlsx', revision: 2 }).expect(409);
});

it('rejects missing prices and missing discounted amounts instead of exporting placeholder prices', async () => {
  for (const patch of [{ price: null }, { lineAmount: null }]) {
    db.order.findUnique.mockResolvedValue({ ...order, items: [{ ...order.items[0], ...patch }] });
    const response = await requestAs().send({ format: 'docx', revision: 3 }).expect(422);
    expect(response.body.code).toBe('ORDER_OFFER_PRICES_INVALID');
    expect(response.body.data).toBeUndefined();
  }
});

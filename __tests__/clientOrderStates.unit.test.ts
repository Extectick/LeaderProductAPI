jest.mock('../src/prisma/client', () => ({ __esModule: true, default: {
  order: { findMany: jest.fn() }, clientOrderSubmission: { findMany: jest.fn() },
} }));
import prisma from '../src/prisma/client';
import { getClientOrderStates, clientOrderStatesSchema } from '../src/modules/clientOrders/clientOrderStates';
import { submissionPayloadHash } from '../src/modules/clientOrders/clientOrderSubmissions';
import { clientOrderPayloadHash } from '../src/modules/clientOrders/acceptedClientOperation';
import { clientOrderMutationSchema } from '../src/modules/clientOrders/clientOrders.schemas';

const payload = { clientRevision: 1, intent: 'SUBMIT', organizationGuid: 'org', counterpartyGuid: 'customer',
  items: [{ lineGuid: 'line-12345678', productGuid: 'product', quantity: 1, basePrice: 1350 }] };
const updatedAt = new Date('2026-12-01T10:00:00Z');
const order = { guid: 'order-guid', clientOrderId: 'client-id', clientRevision: 1, createdByUserId: 98,
  source: 'MANAGER_APP', revision: 5, status: 'CONFIRMED', syncState: 'SYNCED', number1c: 'ИПУТ-011129',
  isPostedIn1c: true, hasRealization: true, totalAmount: 1350, lastExportError: null, last1cError: null,
  cancelRequestedAt: null, updatedAt,
  clientPayloadHash: clientOrderPayloadHash(clientOrderMutationSchema.parse(payload)), _count: { items: 2 } };
const applied = {
  guid: order.guid, baseRevision: 4, revision: 5, status: 'CONFIRMED', isPostedIn1c: true, hasRealization: true,
  items: [{ lineGuid: 'onec-line', appLineGuid: 'app-line', product: { guid: 'product' },
    quantity: 2, price: 1350, basePrice: 1350 }],
};
const snapshotOrder = {
  guid: order.guid, clientOrderId: order.clientOrderId, revision: 5, updatedAt, last1cSnapshot: applied,
  organization: { guid: 'org' }, counterparty: { guid: 'customer' }, invoiceRequested: false,
  events: [{ revision: 5, payload: applied }],
};
beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(prisma.order.findMany).mockResolvedValue([order] as any);
  jest.mocked(prisma.clientOrderSubmission.findMany).mockResolvedValue([{ userId: 98, orderGuid: order.guid,
    clientOrderId: order.clientOrderId, clientRevision: 1, state: 'QUEUED', payload, payloadHash: submissionPayloadHash(payload) }] as any);
});
it('returns canonical SYNCED state, not the historical QUEUED receipt', async () => {
  const result = await getClientOrderStates(98, ['client-id'], ['client-id']);
  expect(result.items[0]).toMatchObject({ status: 'CONFIRMED', syncState: 'SYNCED', isPostedIn1c: true,
    number1c: 'ИПУТ-011129', itemsCount: 2, acceptedClientOperation: { clientRevision: 1, intent: 'SUBMIT' } });
  expect(result.items[0]).not.toHaveProperty('clientPayloadHash');
  expect(result.items[0]).not.toHaveProperty('items');
});
it('scopes both reads to authenticated owner and deduplicates identifiers', async () => {
  await getClientOrderStates(98, ['client-id', 'client-id', 'order-guid'], ['client-id']);
  expect(prisma.order.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 50, where: {
    createdByUserId: 98, source: 'MANAGER_APP', OR: [{ guid: { in: ['client-id', 'order-guid'] } },
      { clientOrderId: { in: ['client-id', 'order-guid'] } }],
  } }));
  expect(prisma.clientOrderSubmission.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ userId: 98 }) }));
});
it('never guesses proof for missing, rejected or corrupt receipts', async () => {
  jest.mocked(prisma.clientOrderSubmission.findMany).mockResolvedValue([]);
  expect((await getClientOrderStates(98, ['client-id'], ['client-id'])).items[0].acceptedClientOperation).toBeNull();
});
it('does not load historical payloads for ordinary status polling', async () => {
  const result = await getClientOrderStates(98, ['client-id']);
  expect(prisma.clientOrderSubmission.findMany).not.toHaveBeenCalled();
  expect(prisma.order.findMany).toHaveBeenCalledTimes(1);
  expect(result.items[0]).not.toHaveProperty('reconciliationInput');
});
it('returns nothing for unknown/foreign orders without a receipt read', async () => {
  jest.mocked(prisma.order.findMany).mockResolvedValue([]);
  expect(await getClientOrderStates(98, ['unknown-id'])).toEqual({ items: [] });
  expect(prisma.clientOrderSubmission.findMany).not.toHaveBeenCalled();
});
it('returns complete commercial input only for the matching applied 1C snapshot', async () => {
  jest.mocked(prisma.order.findMany)
    .mockResolvedValueOnce([{ ...order, _count: { items: 1 } }] as any)
    .mockResolvedValueOnce([snapshotOrder] as any);
  const result = await getClientOrderStates(98, ['order-guid'], ['client-id'], ['client-id']);
  expect(result.items[0].reconciliationInput).toMatchObject({ version: 1, revision: 5, payload: {
    organizationGuid: 'org', counterpartyGuid: 'customer', currency: 'RUB',
    items: [{ lineGuid: 'app-line', productGuid: 'product', quantity: 2, basePrice: 1350, price: 1350 }],
  } });
  expect(result.items[0].acceptedClientOperation?.payload.items[0].quantity).toBe(1);
  expect(result.items[0]).not.toHaveProperty('last1cSnapshot');
  expect(prisma.order.findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({ where: {
    createdByUserId: 98, source: 'MANAGER_APP', guid: { in: ['order-guid'] },
  }, take: 50 }));
});
it.each([
  { events: [] },
  { updatedAt: new Date('2026-12-01T10:00:03Z') },
  { last1cSnapshot: { ...applied, items: [] } },
  { clientOrderId: 'other-order' },
  { revision: 6 },
])('withholds uncertain snapshot evidence: %j', async patch => {
  jest.mocked(prisma.order.findMany)
    .mockResolvedValueOnce([{ ...order, _count: { items: 1 } }] as any)
    .mockResolvedValueOnce([{ ...snapshotOrder, ...patch }] as any);
  const result = await getClientOrderStates(98, ['order-guid'], [], ['client-id']);
  expect(result.items[0].reconciliationInput).toBeNull();
  expect(result.items[0].status).toBe('CONFIRMED');
});
it('withholds commercial input while the order can still be edited', async () => {
  jest.mocked(prisma.order.findMany).mockResolvedValueOnce([{ ...order, hasRealization: false }] as any);
  const result = await getClientOrderStates(98, ['order-guid'], [], ['client-id']);
  expect(result.items[0].reconciliationInput).toBeNull();
  expect(prisma.order.findMany).toHaveBeenCalledTimes(1);
});
it.each(['PARTIAL', 'CANCELLED'])('checks the exact accepted receipt for a realized %s order', async status => {
  jest.mocked(prisma.order.findMany).mockResolvedValueOnce([{ ...order, status }] as any);
  const result = await getClientOrderStates(98, ['client-id'], ['client-id']);
  expect(result.items[0].acceptedClientOperation?.clientRevision).toBe(1);
});
it.each([{ identifiers: [] }, { identifiers: Array(51).fill('client-id') }, { identifiers: ['client-id'], userId: 1 },
  { identifiers: ['client-id'], reconciliationClientOrderIds: Array(51).fill('client-id') },
])('rejects invalid or unbounded input', body => {
  expect(clientOrderStatesSchema.safeParse(body).success).toBe(false);
});

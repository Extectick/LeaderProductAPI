import { deliveryAddressProjectionSchema } from '../src/modules/onec/onec.deliveryAddressContract';
import { applyCounterpartyAddresses, applyDeliveryAddressProjection, deliveryAddressOrderIdentity } from '../src/modules/onec/onec.deliveryAddresses';
import { counterpartiesBatchSchema } from '../src/modules/onec/onec.schemas';

const tx = {
  $queryRaw: jest.fn(), $executeRaw: jest.fn(),
  counterparty: { findUniqueOrThrow: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  clientProfile: { updateMany: jest.fn() }, clientOrderUserCounterpartyDefaults: { updateMany: jest.fn() },
  deliveryAddress: { findMany: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
};
const date = new Date('2026-10-07T06:00:00Z');
const item = { guid: 'client', name: 'Client', addressesComplete: true,
  addresses: [{ guid: 'partner:address', name: 'Delivery', fullAddress: 'Street 1', comment: '10–18', kindName: 'Адрес доставки 2' }] };
const addressId = '3e5b48ae-c48f-4b00-bba4-a6651600bd1a';
const stored = { id: 'row', ...item.addresses[0], isActive: true, legacyGuids: [], staleGuids: [],
  sourceAddressId: addressId, sourceAddressVersion: 4n, latitude: 55.3, longitude: 82.9, coordinatesUpdatedAt: date };

beforeEach(() => {
  jest.resetAllMocks();
  tx.counterparty.findUniqueOrThrow.mockResolvedValue({ deliveryAddressSnapshotVersion: null });
  tx.deliveryAddress.findMany.mockResolvedValue([]);
  tx.deliveryAddress.create.mockImplementation(({ data }) => Promise.resolve({ id: 'new-id', ...data }));
  tx.deliveryAddress.update.mockImplementation(({ data }) => Promise.resolve({ ...stored, ...data }));
});

test('preserves 1C address identifiers and metadata per counterparty', async () => {
  await applyCounterpartyAddresses(tx as any, 'cp1', item, date);
  await applyCounterpartyAddresses(tx as any, 'cp2', item, date);
  expect(tx.deliveryAddress.create.mock.calls.map(([arg]) => arg.data)).toEqual([
    expect.objectContaining({ counterpartyId: 'cp1', guid: 'partner:address', comment: '10–18', kindName: 'Адрес доставки 2' }),
    expect.objectContaining({ counterpartyId: 'cp2', guid: 'partner:address' }),
  ]);
});

test('authoritative empty lists deactivate missing legacy rows and clear defaults', async () => {
  tx.deliveryAddress.findMany.mockResolvedValueOnce([{ ...stored, sourceAddressId: null }]);
  await applyCounterpartyAddresses(tx as any, 'cp', { ...item, addresses: [] }, date);
  expect(tx.deliveryAddress.create).not.toHaveBeenCalled();
  expect(tx.deliveryAddress.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['row'] } },
    data: expect.objectContaining({ isActive: false, isDefault: false }) });
  expect(tx.clientOrderUserCounterpartyDefaults.updateMany).toHaveBeenCalledWith(
    { where: { deliveryAddressId: { in: ['row'] } }, data: { deliveryAddressId: null } });
});

test('legacy omitted, empty and partial lists do not invalidate other addresses', async () => {
  for (const addresses of [undefined, [], item.addresses]) {
    await applyCounterpartyAddresses(tx as any, 'cp', { ...item, addressesComplete: undefined, addresses }, date);
  }
  expect(tx.deliveryAddress.updateMany).not.toHaveBeenCalled();
});

test('malformed complete snapshots are rejected before changing anything', async () => {
  for (const addresses of [undefined, [{ fullAddress: 'Street' }]]) {
    await expect(applyCounterpartyAddresses(tx as any, 'cp', { ...item, addresses }, date)).rejects.toThrow('Incomplete');
    expect(counterpartiesBatchSchema.safeParse({ secret: 'test', items: [{ ...item, addresses }] }).success).toBe(false);
  }
  expect(tx.deliveryAddress.create).not.toHaveBeenCalled();
  expect(tx.deliveryAddress.updateMany).not.toHaveBeenCalled();
});

test('exchange accepts complete, empty and legacy addresses and validates coordinate pairs', () => {
  for (const row of [item, { ...item, addresses: [] }, { guid: 'client', name: 'Client' }]) {
    expect(counterpartiesBatchSchema.safeParse({ secret: 'test', items: [row] }).success).toBe(true);
  }
  const parse = (latitude: number | null, longitude?: number | null) => counterpartiesBatchSchema.safeParse({
    secret: 'test', items: [{ ...item, addresses: [{ ...item.addresses[0], latitude, longitude }] }],
  }).success;
  expect(parse(55.03, 82.92)).toBe(true);
  expect(parse(null, null)).toBe(true);
  expect(parse(null, 82.92)).toBe(false);
  expect(parse(55.03)).toBe(false);
  expect(parse(90.01, 82.92)).toBe(false);
});

test('legacy WMS zero ordinate is ignored only by packet import', async () => {
  const damaged = { ...item.addresses[0], addressId, version: 4, latitude: 55.03, longitude: 0,
    coordinatesUpdatedAt: '2026-12-01T00:00:00Z', coordinateSource: 'onec' };
  expect(deliveryAddressProjectionSchema.safeParse(damaged).success).toBe(false);
  const batch = counterpartiesBatchSchema.parse({ secret: 'test', items: [{ ...item, addresses: [damaged] }] });
  expect(batch.items[0].addresses?.[0]).toMatchObject({ latitude: undefined, longitude: undefined, coordinatesUpdatedAt: undefined });
  tx.deliveryAddress.findMany.mockResolvedValueOnce([stored]);
  await applyCounterpartyAddresses(tx as any, 'cp', batch.items[0], date);
  expect(tx.deliveryAddress.update.mock.calls[0][0].data).not.toHaveProperty('latitude');
  expect(counterpartiesBatchSchema.safeParse({
    secret: 'test', items: [{ ...item, addresses: [{ ...damaged, latitude: 91 }] }],
  }).success).toBe(false);
});

test('a deleted counterparty cannot reactivate an address', async () => {
  await applyCounterpartyAddresses(tx as any, 'cp', { ...item, isActive: false }, date);
  expect(tx.deliveryAddress.create.mock.calls[0][0].data.isActive).toBe(false);
});

test('failure projecting an address does not remove unseen rows', async () => {
  tx.deliveryAddress.create.mockRejectedValueOnce(new Error('database unavailable'));
  await expect(applyCounterpartyAddresses(tx as any, 'cp', item, date)).rejects.toThrow('database unavailable');
  expect(tx.deliveryAddress.updateMany).not.toHaveBeenCalled();
});

test('older source snapshot cannot overwrite a tombstone', async () => {
  tx.deliveryAddress.findMany.mockResolvedValueOnce([{ ...stored, isActive: false }]);
  await applyDeliveryAddressProjection(tx as any, 'cp', { ...item.addresses[0], addressId, version: 3 }, date);
  expect(tx.deliveryAddress.update).not.toHaveBeenCalled();
});

test('comment changes preserve the selected order key and point', async () => {
  tx.deliveryAddress.findMany.mockResolvedValueOnce([stored]);
  await applyDeliveryAddressProjection(tx as any, 'cp', {
    ...item.addresses[0], guid: 'next-comment', previousGuid: stored.guid, addressId, version: 5, comment: 'Позвонить',
  }, date);
  expect(tx.deliveryAddress.update.mock.calls[0][0].data)
    .toMatchObject({ guid: stored.guid, legacyGuids: ['next-comment'], comment: 'Позвонить' });
  expect(tx.deliveryAddress.update.mock.calls[0][0].data).not.toHaveProperty('latitude');
});

test('a moved address invalidates old order keys and clears a point until confirmed', async () => {
  tx.deliveryAddress.findMany.mockResolvedValueOnce([{ ...stored, legacyGuids: ['old-comment'] }]);
  await applyDeliveryAddressProjection(tx as any, 'cp', {
    ...item.addresses[0], guid: 'new-location', previousGuid: stored.guid, addressId, version: 5, fullAddress: 'Street 2',
  }, date);
  expect(tx.deliveryAddress.update.mock.calls[0][0].data)
    .toMatchObject({ guid: 'new-location', legacyGuids: [], staleGuids: [stored.guid, 'old-comment'], latitude: null, longitude: null });
  expect(deliveryAddressOrderIdentity('old-comment').OR).toContainEqual({ legacyGuids: { has: 'old-comment' } });
});

test('unused historical WMS keys may not reselect a different physical address', async () => {
  const owner = '3e5b48ae-c48f-4b00-bba4-a6651600bd1a:partner:адрес доставки 2';
  const oldUnknown = owner + '|street 1|previous';
  const oldKnown = owner + '|street 1|latest';
  const newComment = owner + '|street 2|new';
  tx.deliveryAddress.findMany.mockResolvedValueOnce([{ ...stored, guid: oldKnown }]);
  await applyDeliveryAddressProjection(tx as any, 'cp', {
    ...item.addresses[0], guid: newComment, previousGuid: oldKnown, legacyGuids: [oldUnknown], addressId,
    version: 1797024400001, fullAddress: 'Street 2',
  }, date);
  expect(tx.deliveryAddress.update.mock.calls[0][0].data).toMatchObject({
    guid: newComment, legacyGuids: [], staleGuids: expect.arrayContaining([oldUnknown, oldKnown]), sourceAddressVersion: 1797024400001n,
  });
});

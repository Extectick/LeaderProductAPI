import { createHmac, timingSafeEqual } from 'node:crypto';
import { Prisma, type DeliveryAddress, type DeliveryAddressOperation } from '@prisma/client';
import { z } from 'zod';
import { getRoleHierarchyByName, type AuthRequest } from '../../middleware/auth';
import prisma from '../../prisma/client';
import { ErrorCodes } from '../../utils/apiResponse';
import {
  deliveryAddressProjectionSchema, latitudeSchema, longitudeSchema, sourceAddressVersionSchema, validCoordinatePair,
} from '../onec/onec.deliveryAddressContract';
import {
  applyDeliveryAddressProjection, deliveryAddressForOrders, deliveryAddressMutationIdentity,
  lockDeliveryAddressOwner, lockDeliveryAddressRevision, removeDeletedAddressDefaults,
} from '../onec/onec.deliveryAddresses';
import { getOnecLpAppDeliveryAddressOperation, mutateOnecLpAppDeliveryAddress, OnecLpAppHttpError } from '../onec/onec.lpApp.client';
import { submissionPayloadHash } from './clientOrderSubmissions';
import type { ClientOrdersDeliveryAddressesQuery } from './clientOrders.schemas';
import { deliveryAddressFromLive, getLiveDeliveryAddresses } from './clientOrders.onecLive';
import { ClientOrdersError } from './clientOrders.service';
import { lookupDeliveryAddressSuggestions } from './deliveryAddressSuggestionProvider';
import { accessibleCounterpartyWhere, itemKey, recordOfflineDatasetChanges } from './offlineClientOrders.service';

export const manageDeliveryAddressPermission = 'manage_client_order_delivery_addresses';
export const deliveryAddressManagementEnabled = () => ['1', 'true'].includes(process.env.CLIENT_ORDERS_DELIVERY_ADDRESS_MANAGEMENT_ENABLED ?? '');

const uuid = z.uuid().transform(value => value.toLowerCase());
const action = z.enum(['create', 'update', 'delete']);
const legacyKey = z.string().trim().min(1).max(1600);
export const deliveryAddressOperationSchema = z.object({ operationId: uuid, counterpartyGuid: uuid });
export const deliveryAddressSuggestionQuerySchema = z.object({ counterpartyGuid: uuid, query: z.string().trim().min(3).max(150) });
export const deliveryAddressMutationSchema = deliveryAddressOperationSchema.extend({
  action, addressId: legacyKey.optional(), expectedVersion: sourceAddressVersionSchema.optional(),
  address: z.object({
    fullAddress: legacyKey, comment: z.string().trim().max(1600).nullable().optional(),
    latitude: latitudeSchema.nullable().optional(), longitude: longitudeSchema.nullable().optional(),
    suggestionId: z.string().min(1).max(12_000).optional(),
  }).refine(validCoordinatePair).optional(),
}).refine(body =>
  (body.action === 'create' ? !body.addressId && body.expectedVersion === undefined : !!body.addressId)
  && (body.action === 'delete' ? !body.address : !!body.address), 'Проверьте данные адреса и тип операции');

type OperationKey = z.infer<typeof deliveryAddressOperationSchema>;
type Mutation = z.infer<typeof deliveryAddressMutationSchema>;
type User = NonNullable<AuthRequest['user']>;
type Tx = Prisma.TransactionClient;
type Owner = { id: string; guid: string; partnerGuid: string | null };
type Access = { userId: number; managerGuid: string; admin: boolean };
type ScopedUser = { owner: Owner; access: Access };
type SourceOwner = { ownerGuid: string; ownerType: 'partner' | 'counterparty' };
type Command = Mutation & { actorUserId: number; actorManagerGuid: string; address?: NonNullable<Mutation['address']> & {
  city?: string; street?: string; house?: string; providerId?: string; coordinateSource?: string;
} };
type StoredCommand = {
  command: Command;
  target?: { id: string; guid: string | null; fullAddress: string; sourceAddressId: string | null };
  owner: SourceOwner;
};
type PublicAddress = ReturnType<typeof deliveryAddressForOrders> & { sharedAcrossCounterparties: boolean };
type Status = OperationKey & {
  state: 'pending' | 'applied' | 'failed';
  address?: PublicAddress;
  removedAddressId?: string;
  locationChanged?: boolean;
  message?: string;
  code?: string;
};
const receiptSchema = deliveryAddressOperationSchema.extend({
  action, state: z.enum(['pending', 'applied', 'failed']),
  address: deliveryAddressProjectionSchema.optional(),
  removedAddressId: uuid.optional(),
  addressesVersion: sourceAddressVersionSchema.optional(),
  message: z.string().max(500).optional(),
  code: z.string().max(64).optional(),
});

const forbidden = () => new ClientOrdersError(403, ErrorCodes.FORBIDDEN, 'Нет прав на изменение адресов этого контрагента');
const missing = () => new ClientOrdersError(404, ErrorCodes.NOT_FOUND, 'Адрес или операция не найдены');
const conflict = (message = 'Адрес уже изменён. Обновите список адресов и повторите действие.') =>
  new ClientOrdersError(409, ErrorCodes.CONFLICT, message);

async function managementAccess(user: User): Promise<Access | null> {
  if (!deliveryAddressManagementEnabled()) return null;
  const hierarchy = await getRoleHierarchyByName(user.role);
  const admin = hierarchy.has('admin') || hierarchy.has('administrator');
  if (!admin && (!user.permissions?.includes(manageDeliveryAddressPermission) || !user.permissions.includes('manage_client_orders'))) return null;
  const profile = await prisma.employeeProfile.findUnique({ where: { userId: user.userId }, select: { onecUserGuid: true, status: true } });
  const manager = uuid.safeParse(profile?.onecUserGuid?.trim());
  if (profile?.status !== 'ACTIVE' || !manager.success) return null;
  return { userId: user.userId, managerGuid: manager.data, admin };
}

function ownerWhere(counterpartyGuid: string, access: Access): Prisma.CounterpartyWhereInput {
  return { guid: counterpartyGuid, ...(access.admin ? { isActive: true } : accessibleCounterpartyWhere(access.managerGuid)) };
}

async function scopedUser(user: User, counterpartyGuid: string): Promise<ScopedUser> {
  if (!deliveryAddressManagementEnabled()) throw missing();
  const access = await managementAccess(user);
  if (!access) throw forbidden();
  const owner = await prisma.counterparty.findFirst({
    where: ownerWhere(counterpartyGuid, access), select: { id: true, guid: true, partnerGuid: true },
  });
  if (!owner) throw forbidden();
  return { access, owner };
}

function addressOwner(row: DeliveryAddress | null, counterparty: Owner): SourceOwner {
  const sourceOwner = row?.guid?.match(/^([a-f\d-]{36}):(partner|counterparty):/i);
  const sourceType = row?.sourceOwnerType ?? sourceOwner?.[2]?.toLowerCase();
  const sourceGuid = row?.sourceOwnerGuid ?? sourceOwner?.[1]?.toLowerCase();
  if (sourceType === 'partner' && sourceGuid) return { ownerGuid: sourceGuid, ownerType: 'partner' };
  if (!row && counterparty.partnerGuid) return { ownerGuid: counterparty.partnerGuid, ownerType: 'partner' };
  return { ownerGuid: counterparty.guid, ownerType: 'counterparty' };
}

async function partnerAccess(db: Tx, owner: SourceOwner, anchor: Owner) {
  if (owner.ownerType !== 'partner') return true;
  if (anchor.partnerGuid !== owner.ownerGuid) return false;
  return !await db.counterparty.findFirst({
    where: { partnerGuid: owner.ownerGuid, isActive: true, id: { not: anchor.id } }, select: { id: true },
  });
}

const legacyRefreshAttempts = new Map<string, number>();
async function refreshLegacyDeliveryAddresses(owner: Owner) {
  const lastAttempt = legacyRefreshAttempts.get(owner.guid);
  if (lastAttempt && lastAttempt > Date.now() - 60_000) return false;
  if (legacyRefreshAttempts.size >= 500) {
    const oldest = legacyRefreshAttempts.keys().next().value;
    if (oldest) legacyRefreshAttempts.delete(oldest);
  }
  legacyRefreshAttempts.set(owner.guid, Date.now());
  try {
    const page = await getLiveDeliveryAddresses({ counterpartyGuid: owner.guid, limit: 100, offset: 0, includeInactive: false });
    const versioned = page.items.filter(row => row.guid && row.addressId && row.version);
    if (!versioned.length) return false;
    await prisma.$transaction(async tx => {
      await lockDeliveryAddressRevision(tx);
      await lockDeliveryAddressOwner(tx, owner.id);
      const now = new Date();
      const keys: string[] = [];
      for (const row of versioned) {
        const address = await applyDeliveryAddressProjection(tx, owner.id, deliveryAddressFromLive(row), now);
        if (address?.guid) keys.push(itemKey('delivery-addresses', { guid: address.guid, counterpartyGuid: owner.guid }));
      }
      await recordOfflineDatasetChanges(tx, 'delivery-addresses', keys, now);
    });
    return true;
  } catch {
    return false;
  }
}

export async function getManagedDeliveryAddressList(user: User, query: ClientOrdersDeliveryAddressesQuery) {
  const parsedGuid = uuid.safeParse(query.counterpartyGuid);
  if (!deliveryAddressManagementEnabled() || !parsedGuid.success || query.deliveryAddressNumber) return null;
  const access = await managementAccess(user);
  if (!access) return null;
  const owner = await prisma.counterparty.findFirst({
    where: ownerWhere(parsedGuid.data, access), select: { id: true, guid: true, partnerGuid: true },
  });
  if (!owner) throw forbidden();
  const ownerFilter: Prisma.DeliveryAddressWhereInput = { counterpartyId: owner.id, isActive: true, guid: { not: null } };
  const filter: Prisma.DeliveryAddressWhereInput = {
    ...ownerFilter, ...(query.search ? { fullAddress: { contains: query.search, mode: 'insensitive' } } : {}),
  };
  const listRows = () => prisma.deliveryAddress.findMany({
    where: filter, orderBy: [{ isDefault: 'desc' }, { fullAddress: 'asc' }, { id: 'asc' }], skip: query.offset, take: query.limit,
  });
  const [[rows, total], canManagePartner, siblings] = await Promise.all([
    (async () => {
      const [rows, total] = await Promise.all([listRows(), prisma.deliveryAddress.count({ where: filter })]);
      if ((!query.search && total === 0 || rows.some(row => row.sourceAddressVersion == null))
        && await refreshLegacyDeliveryAddresses(owner)) {
        return Promise.all([listRows(), prisma.deliveryAddress.count({ where: filter })]);
      }
      return [rows, total] as const;
    })(),
    owner.partnerGuid ? partnerAccess(prisma, { ownerGuid: owner.partnerGuid, ownerType: 'partner' }, owner) : false,
    owner.partnerGuid ? prisma.counterparty.count({ where: { partnerGuid: owner.partnerGuid, isActive: true } }) : 0,
  ]);
  return {
    canManage: true, canAdd: !owner.partnerGuid || canManagePartner, total, limit: query.limit, offset: query.offset,
    items: rows.map(row => {
      const target = addressOwner(row, owner);
      const partner = target.ownerType === 'partner';
      return {
        ...deliveryAddressForOrders(row, owner.guid, row.sourceAddressVersion != null && (!partner || (canManagePartner && target.ownerGuid === owner.partnerGuid))),
        sharedAcrossCounterparties: partner && siblings > 1,
      };
    }),
  };
}

const candidateSchema = z.object({
  fullAddress: legacyKey, latitude: latitudeSchema, longitude: longitudeSchema,
  city: z.string().max(180).optional(), street: z.string().max(180).optional(),
  house: z.string().max(80).optional(), providerId: z.string().max(120).optional(),
  source: z.enum(['osm', 'onec']),
});
const signedCandidateSchema = candidateSchema.extend({
  userId: z.number().int(), counterpartyGuid: uuid, expiresAt: z.number().int(),
});
type Candidate = z.infer<typeof candidateSchema>;
const suggestionError = () => new ClientOrdersError(
  400, ErrorCodes.INVALID_ADDRESS_SUGGESTION, 'Подсказка адреса устарела. Найдите адрес заново и выберите его из списка.',
);

function signature(payload: string) {
  const secret = process.env.ACCESS_TOKEN_SECRET;
  if (!secret) throw new ClientOrdersError(503, ErrorCodes.INTERNAL_ERROR, 'Поиск адресов временно недоступен');
  return createHmac('sha256', secret).update('delivery-address-suggestion-v1:').update(payload).digest();
}

function candidateToken(candidate: Candidate, scope: ScopedUser) {
  const payload = Buffer.from(JSON.stringify({
    ...candidate, userId: scope.access.userId, counterpartyGuid: scope.owner.guid, expiresAt: Date.now() + 20 * 60_000,
  })).toString('base64url');
  return `${payload}.${signature(payload).toString('base64url')}`;
}

function chosenCandidate(input: NonNullable<Mutation['address']>, scope: ScopedUser) {
  const parts = input.suggestionId?.split('.') ?? [];
  if (parts.length !== 2 || !/^[\w-]+$/.test(parts[0]) || !/^[\w-]+$/.test(parts[1])) throw suggestionError();
  const suppliedSignature = Buffer.from(parts[1], 'base64url');
  const expectedSignature = signature(parts[0]);
  if (suppliedSignature.length !== expectedSignature.length || !timingSafeEqual(suppliedSignature, expectedSignature)) throw suggestionError();
  const parsed = signedCandidateSchema.parse(JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')));
  if (parsed.userId !== scope.access.userId || parsed.counterpartyGuid !== scope.owner.guid || parsed.expiresAt <= Date.now()
    || parsed.fullAddress !== input.fullAddress || parsed.latitude !== input.latitude || parsed.longitude !== input.longitude) throw suggestionError();
  return parsed;
}

export async function suggestDeliveryAddresses(user: User, query: z.infer<typeof deliveryAddressSuggestionQuerySchema>) {
  const scope = await scopedUser(user, query.counterpartyGuid);
  const [local, external] = await Promise.all([
    prisma.deliveryAddress.findMany({
      where: { counterpartyId: scope.owner.id, isActive: true, latitude: { not: null }, longitude: { not: null },
        fullAddress: { contains: query.query, mode: 'insensitive' } },
      select: { fullAddress: true, latitude: true, longitude: true, city: true, street: true, house: true },
      orderBy: { isDefault: 'desc' }, take: 8,
    }),
    lookupDeliveryAddressSuggestions(query.query, process.env.DELIVERY_ADDRESS_SEARCH_REGION),
  ]);
  const distinct = new Map<string, Candidate>();
  for (const item of [
    ...local.map(row => ({ ...row, city: row.city ?? undefined, street: row.street ?? undefined, house: row.house ?? undefined, source: 'onec' })),
    ...external.map(row => ({ ...row, source: 'osm' })),
  ]) {
    const candidate = candidateSchema.safeParse(item);
    if (!candidate.success) continue;
    const key = candidate.data.fullAddress.normalize('NFKC').toLowerCase();
    if (!distinct.has(key)) distinct.set(key, candidate.data);
  }
  return { suggestions: [...distinct.values()].slice(0, 12).map(candidate => ({
    id: candidateToken(candidate, scope), fullAddress: candidate.fullAddress, latitude: candidate.latitude, longitude: candidate.longitude,
  })) };
}

function operationResult(operation: DeliveryAddressOperation): Status {
  return (operation.result ?? { operationId: operation.id, counterpartyGuid: operation.counterpartyGuid, state: 'pending' }) as Status;
}

function storedCommandResult(operation: DeliveryAddressOperation, hash: string, scope: ScopedUser) {
  if (operation.userId !== scope.access.userId || operation.counterpartyGuid !== scope.owner.guid) throw missing();
  if (operation.requestHash !== hash) throw conflict('Этот идентификатор уже использован для другого изменения адреса.');
  return operation;
}

async function storeMutation(body: Mutation, scope: ScopedUser) {
  const hash = submissionPayloadHash(body);
  try {
    return await prisma.$transaction(async tx => {
      await lockDeliveryAddressOwner(tx, scope.owner.id);
      const existing = await tx.deliveryAddressOperation.findUnique({ where: { id: body.operationId } });
      if (existing) return storedCommandResult(existing, hash, scope);
      let target: DeliveryAddress | null = null;
      if (body.addressId) {
        target = await tx.deliveryAddress.findFirst({
          where: { counterpartyId: scope.owner.id, isActive: true, ...deliveryAddressMutationIdentity(body.addressId) },
        });
        if (!target || !target.guid) throw missing();
        if (target.sourceAddressVersion === null || body.expectedVersion === undefined || BigInt(body.expectedVersion) !== target.sourceAddressVersion) {
          throw new ClientOrdersError(409, ErrorCodes.ADDRESS_VERSION_CONFLICT,
            'Адрес уже изменён. Обновите список адресов и повторите действие.',
            { address: deliveryAddressForOrders(target, scope.owner.guid, false) });
        }
      }
      const owner = addressOwner(target, scope.owner);
      if (!await partnerAccess(tx, owner, scope.owner)) throw conflict(
        'Этот адрес принадлежит общему партнёру нескольких контрагентов. Изменение доступно в 1С.',
      );
      if (target && body.action !== 'create' && (body.action === 'delete' || body.address?.fullAddress !== target.fullAddress)) {
        const queued = await tx.order.findFirst({
          where: {
            syncState: 'QUEUED',
            deliveryAddress: owner.ownerType === 'partner'
              ? { counterparty: { partnerGuid: owner.ownerGuid }, ...deliveryAddressMutationIdentity(target.sourceAddressId ?? target.guid!) }
              : { id: target.id },
          }, select: { id: true },
        });
        if (queued) throw conflict('Адрес используется в заказе, который ожидает отправки в 1С.');
      }
      let normalized: Command['address'];
      if (body.address) {
        const { fullAddress, comment, latitude, longitude } = body.address;
        if (!target || target.fullAddress !== fullAddress || body.address.suggestionId) {
          const candidate = chosenCandidate(body.address, scope);
          normalized = {
            fullAddress, comment, latitude, longitude, city: candidate.city, street: candidate.street,
            house: candidate.house, providerId: candidate.providerId, coordinateSource: candidate.source,
          };
        } else {
          if ((latitude != null || longitude != null) && (latitude !== target.latitude || longitude !== target.longitude)) throw suggestionError();
          normalized = { fullAddress, comment };
        }
      }
      const request: StoredCommand = {
        owner, command: {
          operationId: body.operationId, counterpartyGuid: body.counterpartyGuid, action: body.action,
          addressId: target?.sourceAddressId ?? target?.guid ?? undefined, expectedVersion: body.expectedVersion,
          address: normalized, actorUserId: scope.access.userId, actorManagerGuid: scope.access.managerGuid,
        },
        target: target ? { id: target.id, guid: target.guid, fullAddress: target.fullAddress, sourceAddressId: target.sourceAddressId } : undefined,
      };
      return tx.deliveryAddressOperation.create({
        data: {
          id: body.operationId, userId: scope.access.userId, counterpartyGuid: scope.owner.guid,
          action: body.action, requestHash: hash,
          targetAddressId: target?.id,
          changesLocation: !!target && (body.action === 'delete' || body.address?.fullAddress !== target.fullAddress), request: JSON.parse(JSON.stringify(request)) as Prisma.InputJsonValue,
        },
      });
    });
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
    const existing = await prisma.deliveryAddressOperation.findUnique({ where: { id: body.operationId } });
    if (!existing) throw error;
    return storedCommandResult(existing, hash, scope);
  }
}

const publicFailureMessages: Record<string, string> = {
  OPERATION_ID_REUSED: '1С уже обработала другой запрос с этим идентификатором. Повторите изменение адреса.',
  ADDRESS_COORDINATES_SHARED: 'У этого адреса уже сохранена другая точка в 1С. Проверьте местоположение и обратитесь к логисту.',
  ADDRESS_SHARED_OWNER: 'Этот адрес общий для нескольких контрагентов. Изменение доступно в 1С.',
  ADDRESS_IN_USE: 'Адрес используется в документах 1С. Проверьте открытые заказы и задания на перевозку.',
  ADDRESS_VERSION_CONFLICT: 'Адрес уже изменён в 1С. Обновите список адресов и повторите действие.',
  ADDRESS_NO_FREE_KIND: 'В 1С закончились доступные виды адресов доставки для этого контрагента.',
  ADDRESS_KIND_AMBIGUOUS: 'В 1С найдено несколько одинаковых записей адреса. Требуется уточнить адрес в карточке контрагента.',
  ADDRESS_INVALID: 'Проверьте полный адрес и номер дома.',
  ADDRESS_COUNTERPARTY_UNKNOWN: 'Контрагент больше недоступен в 1С. Обновите список.',
  ADDRESS_CONFLICT: 'Адрес уже изменён в 1С. Обновите список адресов и повторите действие.',
  VERSION_CONFLICT: 'Адрес уже изменён в 1С. Обновите список адресов и повторите действие.',
  ADDRESS_NOT_FOUND: 'Адрес больше недоступен в 1С. Обновите список адресов.',
  FORBIDDEN: 'У пользователя нет прав на изменение этого адреса в 1С.',
  VALIDATION_ERROR: '1С отклонила данные адреса. Проверьте адрес и повторите действие.',
};

async function applyReceipt(operation: DeliveryAddressOperation, scope: ScopedUser, payload: unknown): Promise<Status> {
  const parsed = receiptSchema.safeParse(payload);
  if (!parsed.success) return operationResult(operation);
  const receipt = parsed.data;
  const request = operation.request as StoredCommand | null;
  if (!request || receipt.operationId !== operation.id || receipt.counterpartyGuid !== operation.counterpartyGuid
    || receipt.action !== operation.action || receipt.state === 'pending') return operationResult(operation);
  const address = receipt.address;
  if (receipt.state === 'applied') {
    if (!address?.guid || !address.addressId || !address.version || !address.ownerGuid || !address.ownerType || (receipt.action === 'delete' ? address.isActive !== false : address.isActive === false)
      || request.target?.sourceAddressId && request.target.sourceAddressId !== address.addressId
      || request.target?.guid && !request.target.sourceAddressId
        && ![address.guid, address.previousGuid, ...(address.legacyGuids ?? [])].includes(request.target.guid)
      || receipt.removedAddressId && receipt.removedAddressId !== address.addressId
      || request.command.expectedVersion !== undefined && address.version < request.command.expectedVersion
      || address.ownerGuid && address.ownerGuid !== request.owner.ownerGuid
      || address.ownerType && address.ownerType !== request.owner.ownerType) return operationResult(operation);
  }
  const owners = request.owner.ownerType === 'partner' ? await prisma.counterparty.findMany({
    where: { partnerGuid: request.owner.ownerGuid, isActive: true }, orderBy: { id: 'asc' }, select: { id: true, guid: true },
  }) : [scope.owner];
  if (!owners.some(owner => owner.id === scope.owner.id)) return operationResult(operation);
  return prisma.$transaction(async tx => {
    await lockDeliveryAddressRevision(tx);
    for (const owner of owners) await lockDeliveryAddressOwner(tx, owner.id);
    const current = await tx.deliveryAddressOperation.findUniqueOrThrow({ where: { id: operation.id } });
    if (current.state !== 'pending') return operationResult(current);
    const result: Status = { operationId: operation.id, counterpartyGuid: operation.counterpartyGuid, state: receipt.state };
    if (receipt.state === 'failed') {
      result.code = receipt.code;
      if (request.target && ['ADDRESS_VERSION_CONFLICT', 'ADDRESS_CONFLICT', 'VERSION_CONFLICT'].includes(receipt.code ?? '')) {
        const latest = await tx.deliveryAddress.findUnique({ where: { id: request.target.id } });
        if (latest?.isActive) result.address = { ...deliveryAddressForOrders(latest, scope.owner.guid, true),
          sharedAcrossCounterparties: owners.length > 1 };
      }
      result.message = publicFailureMessages[receipt.code ?? ''] ?? '1С отклонила изменение адреса. Обновите список адресов и повторите действие.';
    } else if (address) {
      const changes: string[] = [];
      const deleted: string[] = [];
      const now = new Date();
      for (const owner of owners) {
        const projected = await applyDeliveryAddressProjection(tx, owner.id, { ...address, ...request.owner }, now, owner.id === scope.owner.id ? receipt.addressesVersion : undefined);
        if (!projected) throw new Error('Delivery address receipt has no projectable identity');
        if (!projected.isActive) deleted.push(projected.id);
        changes.push(itemKey('delivery-addresses', { guid: projected.guid, counterpartyGuid: owner.guid }));
        if (request.target?.guid && request.target.guid !== projected.guid) {
          changes.push(itemKey('delivery-addresses', { guid: request.target.guid, counterpartyGuid: owner.guid }));
        }
        if (owner.id === scope.owner.id) {
          if (receipt.action === 'delete') result.removedAddressId = address.addressId;
          else {
            result.address = { ...deliveryAddressForOrders(projected, owner.guid, true), sharedAcrossCounterparties: owners.length > 1 };
            if (receipt.action === 'update') result.locationChanged = request.target?.guid !== projected.guid;
          }
        }
      }
      await removeDeletedAddressDefaults(tx, deleted);
      await recordOfflineDatasetChanges(tx, 'delivery-addresses', changes, now);
    }
    const updated = await tx.deliveryAddressOperation.update({
      where: { id: operation.id }, data: {
        state: receipt.state, request: Prisma.DbNull, result: JSON.parse(JSON.stringify(result)) as Prisma.InputJsonValue,
      },
    });
    return operationResult(updated);
  });
}

const retryAfterMs = 30_000;
async function confirmOperation(operation: DeliveryAddressOperation, scope: ScopedUser): Promise<Status> {
  if (operation.state !== 'pending' || !operation.request) return operationResult(operation);
  const request = operation.request as StoredCommand;
  if (operation.attemptedAt) {
    try {
      return await applyReceipt(operation, scope, await getOnecLpAppDeliveryAddressOperation(operation.counterpartyGuid, operation.id));
    } catch (error) {
      if (!(error instanceof OnecLpAppHttpError) || error.upstreamStatus !== 404) return operationResult(operation);
      if (Date.now() - operation.attemptedAt.getTime() < retryAfterMs) return operationResult(operation);
    }
  }
  if (!await partnerAccess(prisma, request.owner, scope.owner)) throw forbidden();
  const claimed = await prisma.deliveryAddressOperation.updateMany({
    where: { id: operation.id, state: 'pending', attemptedAt: operation.attemptedAt }, data: { attemptedAt: new Date() },
  });
  if (!claimed.count) return operationResult(operation);
  let receipt: unknown;
  try {
    receipt = await mutateOnecLpAppDeliveryAddress(request.command);
  } catch (error) {
    if (!(error instanceof OnecLpAppHttpError)) return operationResult(operation);
    receipt = error.payload;
    const conflictCode = z.object({ code: z.literal('OPERATION_ID_REUSED') }).safeParse(receipt);
    if (error.upstreamStatus === 409 && conflictCode.success) {
      receipt = { operationId: operation.id, counterpartyGuid: operation.counterpartyGuid,
        action: operation.action, state: 'failed', code: conflictCode.data.code };
    }
  }
  return applyReceipt(operation, scope, receipt);
}

export async function mutateDeliveryAddress(user: User, body: Mutation) {
  const scope = await scopedUser(user, body.counterpartyGuid);
  const operation = await storeMutation(body, scope);
  return confirmOperation(operation, scope);
}

export async function getDeliveryAddressOperation(user: User, key: OperationKey) {
  const scope = await scopedUser(user, key.counterpartyGuid);
  const operation = await prisma.deliveryAddressOperation.findUnique({ where: { id: key.operationId } });
  if (!operation || operation.userId !== user.userId || operation.counterpartyGuid !== key.counterpartyGuid) throw missing();
  return confirmOperation(operation, scope);
}

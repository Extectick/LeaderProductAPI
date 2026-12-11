import type { DeliveryAddress, Prisma } from '@prisma/client';
import type { DeliveryAddressProjection } from './onec.deliveryAddressContract';
import type { CounterpartyItem } from './onec.schemas';

type Tx = Prisma.TransactionClient;
const idList = (values: Array<string | null | undefined>) => [...new Set(values.filter((value): value is string => !!value))];
const asDate = (value?: Date | string | null) => value == null ? null : new Date(value);
const staleGuidsContainPrimary = (row: DeliveryAddress, guid?: string) => !!guid && row.staleGuids.includes(guid);

function previousLocationKeys(keys: string[], item: DeliveryAddressProjection) {
  const primary = item.guid;
  if (!primary || !/^[a-f\d-]{36}:(partner|counterparty):/i.test(primary)) return [];
  const kindEndsAt = primary.indexOf('|');
  const fullAddress = item.fullAddress.trim().toLowerCase().replace(/\s+/g, ' ');
  const location = `${primary.slice(0, kindEndsAt + 1)}${fullAddress}|`;
  if (kindEndsAt < 0 || !primary.startsWith(location)) return [];
  return keys.filter(key => key !== primary && !key.startsWith(location));
}

export function deliveryAddressOrderIdentity(guid: string): Prisma.DeliveryAddressWhereInput {
  return { OR: [{ guid }, { id: guid }, { legacyGuids: { has: guid } }] };
}

export function deliveryAddressMutationIdentity(id: string): Prisma.DeliveryAddressWhereInput {
  return { OR: [{ sourceAddressId: id.toLowerCase() }, ...deliveryAddressOrderIdentity(id).OR!] };
}

/** Address revision writers use this lock before any counterparty lock. */
export async function lockDeliveryAddressRevision(tx: Tx) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('client-orders:delivery-address-revision', 0))`;
}

/** Every writer uses the counterparty lock before routing an address identity. */
export async function lockDeliveryAddressOwner(tx: Tx, counterpartyId: string) {
  await tx.$queryRaw`SELECT 1 FROM "Counterparty" WHERE id = ${counterpartyId} FOR UPDATE`;
}

export async function removeDeletedAddressDefaults(tx: Tx, ids: string[]) {
  if (!ids.length) return;
  await tx.counterparty.updateMany({ where: { defaultDeliveryAddressId: { in: ids } }, data: { defaultDeliveryAddressId: null } });
  await tx.clientProfile.updateMany({ where: { activeDeliveryAddressId: { in: ids } }, data: { activeDeliveryAddressId: null } });
  await tx.clientOrderUserCounterpartyDefaults.updateMany({ where: { deliveryAddressId: { in: ids } }, data: { deliveryAddressId: null } });
}

/** Keep selections made before the snapshot field was introduced. Confirmed
 * 1C values and the immutable send packet take priority over directory data. */
async function preserveExistingOrderAddresses(tx: Tx, address: DeliveryAddress) {
  const snapshot = JSON.stringify({
    guid: address.guid, name: address.name, fullAddress: address.fullAddress, city: address.city,
    street: address.street, house: address.house, comment: address.comment,
    latitude: address.latitude, longitude: address.longitude, isActive: address.isActive,
  });
  await tx.$executeRaw`
    UPDATE "Order" AS o
    SET "deliveryAddressSnapshot" = COALESCE(
      CASE WHEN jsonb_typeof(COALESCE(o."last1cSnapshot" #> '{item,deliveryAddress}', o."last1cSnapshot" -> 'deliveryAddress')) = 'object'
             AND NULLIF(COALESCE(o."last1cSnapshot" #>> '{item,deliveryAddress,fullAddress}', o."last1cSnapshot" #>> '{deliveryAddress,fullAddress}'), '') IS NOT NULL
        THEN jsonb_build_object('guid', ${address.guid}::text) ||
          COALESCE(o."last1cSnapshot" #> '{item,deliveryAddress}', o."last1cSnapshot" -> 'deliveryAddress')
      END,
      (SELECT e.payload -> 'deliveryAddress' FROM "OrderEvent" e
       WHERE e."orderId" = o.id AND e."eventType" = 'ORDER_EXPORT_PACKET'
         AND NULLIF(e.payload #>> '{deliveryAddress,fullAddress}', '') IS NOT NULL
       ORDER BY e.revision DESC, e."createdAt" DESC LIMIT 1),
      CASE WHEN jsonb_typeof(COALESCE(o."last1cSnapshot" #> '{item,deliveryAddress}', o."last1cSnapshot" -> 'deliveryAddress')) = 'string'
             AND NULLIF(COALESCE(o."last1cSnapshot" #>> '{item,deliveryAddress}', o."last1cSnapshot" ->> 'deliveryAddress'), '') IS NOT NULL
        THEN jsonb_build_object('guid', ${address.guid}::text,
          'fullAddress', COALESCE(o."last1cSnapshot" #>> '{item,deliveryAddress}', o."last1cSnapshot" ->> 'deliveryAddress'))
      END,
      ${snapshot}::jsonb)
    WHERE o."deliveryAddressId" = ${address.id} AND o."deliveryAddressSnapshot" IS NULL
  `;
}

/** Caller locks the counterparty and checks any complete-snapshot cursor first. */
export async function applyDeliveryAddressProjection(
  tx: Tx,
  counterpartyId: string,
  item: DeliveryAddressProjection,
  syncedAt: Date,
  snapshotVersion?: number,
) {
  const addressVersion = item.version === undefined ? undefined : BigInt(item.version);
  const locationVersion = item.locationVersion === undefined ? undefined : BigInt(item.locationVersion);
  const snapshot = snapshotVersion === undefined ? undefined : BigInt(snapshotVersion);
  const incomingKeys = idList([item.guid, item.previousGuid, ...(item.legacyGuids ?? [])]);
  if (!item.addressId && !incomingKeys.length) return null;
  const candidates = await tx.deliveryAddress.findMany({
    where: { counterpartyId, OR: [
      ...(item.addressId ? [{ sourceAddressId: item.addressId }] : []),
      ...(incomingKeys.length ? [
        { guid: { in: incomingKeys } }, { legacyGuids: { hasSome: incomingKeys } },
        { staleGuids: { hasSome: incomingKeys } },
      ] : []),
    ] },
  });
  const byStable = item.addressId ? candidates.find(row => row.sourceAddressId === item.addressId) : undefined;
  const adoptionCandidates = candidates.filter(row => !item.addressId || row.sourceAddressId === null);
  if (!byStable && adoptionCandidates.length > 1) throw new Error('Ambiguous delivery address aliases');
  const existing = byStable ?? adoptionCandidates[0];
  const occupiedKeys = new Set(candidates.filter(row => row.id !== existing?.id)
    .flatMap(row => idList([row.guid, ...row.legacyGuids, ...row.staleGuids])));

  if (existing && existing.sourceAddressVersion !== null
    && (!addressVersion || addressVersion < existing.sourceAddressVersion)) return existing;

  const sameVersion = !!existing && existing.sourceAddressVersion !== null && existing.sourceAddressVersion === addressVersion;
  if (sameVersion && existing.isActive === false) return existing;
  if (!item.addressId && existing && staleGuidsContainPrimary(existing, item.guid)) return existing;

  const locationChanged = !!existing && !sameVersion && (
    existing.fullAddress !== item.fullAddress
    || !!existing.coordinateKey && !!item.coordinateKey && existing.coordinateKey !== item.coordinateKey
      && locationVersion !== undefined && locationVersion !== existing.sourceLocationVersion
  );
  const staleGuids = idList([
    ...(existing?.staleGuids ?? []),
    ...previousLocationKeys(incomingKeys, item),
    ...(locationChanged ? [existing?.guid, ...(existing?.legacyGuids ?? [])] : []),
  ]);
  const stale = new Set(staleGuids);
  const usable = incomingKeys.filter(key => !stale.has(key) && !occupiedKeys.has(key));
  const guid = !locationChanged && existing?.guid
    ? existing.guid : usable[0] ?? (item.addressId ? `${item.addressId}:${item.locationVersion ?? item.version ?? 1}` : null);
  if (!guid) return existing ?? null;
  const legacyGuids = [...new Set([...(locationChanged ? [] : existing?.legacyGuids ?? []), ...usable])]
    .filter(key => key !== guid && !occupiedKeys.has(key));
  const coordinatesDate = asDate(item.coordinatesUpdatedAt);
  const supplied = item.latitude !== undefined && item.longitude !== undefined;
  const useIncomingPoint = supplied && (
    !existing || locationChanged || !existing.coordinatesUpdatedAt
    || !!coordinatesDate && coordinatesDate >= existing.coordinatesUpdatedAt
  );
  const coordinates = useIncomingPoint ? {
    latitude: item.latitude, longitude: item.longitude, coordinateSource: item.coordinateSource ?? null,
    coordinatesUpdatedAt: coordinatesDate,
  } : locationChanged ? { latitude: null, longitude: null, coordinateSource: null, coordinatesUpdatedAt: null } : {};
  const sourceUpdatedAt = asDate(item.sourceUpdatedAt) ?? syncedAt;
  const update: Prisma.DeliveryAddressUncheckedUpdateInput = {
    guid, legacyGuids, staleGuids,
    sourceOwnerGuid: item.ownerGuid,
    sourceOwnerType: item.ownerType,
    sourceAddressId: item.addressId,
    sourceAddressVersion: addressVersion,
    sourceSnapshotVersion: snapshot !== undefined && snapshot > (existing?.sourceSnapshotVersion ?? 0n) ? snapshot : undefined,
    lastSyncedAt: syncedAt,
    ...coordinates,
    ...(!sameVersion ? {
      sourceLocationVersion: locationVersion,
      coordinateKey: item.coordinateKey === undefined && locationChanged ? null : item.coordinateKey,
      name: item.name ?? null, fullAddress: item.fullAddress,
      city: item.city, street: item.street, house: item.house, building: item.building,
      apartment: item.apartment, postcode: item.postcode, comment: item.comment, kindName: item.kindName,
      isDefault: item.isActive === false ? false : item.isDefault,
      isActive: item.isActive ?? true, sourceUpdatedAt,
    } : {}),
  };
  if (existing) {
    if (locationChanged || item.isActive === false && existing.isActive
      || update.comment !== undefined && update.comment !== existing.comment
      || coordinates.latitude !== undefined && (coordinates.latitude !== existing.latitude || coordinates.longitude !== existing.longitude)) {
      await preserveExistingOrderAddresses(tx, existing);
    }
    return tx.deliveryAddress.update({ where: { id: existing.id }, data: update });
  }
  return tx.deliveryAddress.create({ data: { ...(update as Prisma.DeliveryAddressUncheckedCreateInput), counterpartyId, fullAddress: item.fullAddress } });
}

/** Absent/partial lists from old extensions never remove existing addresses. */
export async function applyCounterpartyAddresses(tx: Tx, counterpartyId: string, item: CounterpartyItem, syncedAt: Date) {
  if (!item.addresses?.length && !item.addressesComplete) return;
  if (item.addressesComplete && (!Array.isArray(item.addresses) || item.addresses.some(address => !address.guid?.trim()))) {
    throw new Error('Incomplete delivery address snapshot');
  }
  await lockDeliveryAddressOwner(tx, counterpartyId);
  const owner = await tx.counterparty.findUniqueOrThrow({ where: { id: counterpartyId }, select: { deliveryAddressSnapshotVersion: true } });
  const version = item.addressesVersion === undefined ? undefined : BigInt(item.addressesVersion);
  const previousVersion = owner.deliveryAddressSnapshotVersion;
  if (version !== undefined && previousVersion !== null && version < previousVersion) return;

  const seen: string[] = [];
  const removed: string[] = [];
  const oldSnapshot = item.sourceUpdatedAt ?? syncedAt;
  for (const address of item.addresses ?? []) {
    const projected = await applyDeliveryAddressProjection(tx, counterpartyId, {
      ...address,
      isActive: item.isActive !== false && address.isActive !== false,
      sourceUpdatedAt: address.sourceUpdatedAt ?? oldSnapshot,
    }, syncedAt, item.addressesVersion);
    if (!projected) continue;
    seen.push(projected.id);
    if (!projected.isActive) removed.push(projected.id);
  }

  if (item.addressesComplete && (version === undefined || previousVersion === null || version > previousVersion)) {
    const absent = await tx.deliveryAddress.findMany({
      where: { counterpartyId, isActive: true, id: { notIn: seen },
        ...(version === undefined ? { sourceAddressId: null } : {
          OR: [{ sourceAddressId: null }, { sourceSnapshotVersion: { lt: version } }],
        }),
      },
    });
    const ids = absent.map(row => row.id);
    if (ids.length) {
      for (const previous of absent) await preserveExistingOrderAddresses(tx, previous);
      await tx.deliveryAddress.updateMany({
        where: { id: { in: ids } },
        data: { isActive: false, isDefault: false, sourceSnapshotVersion: version, sourceUpdatedAt: oldSnapshot, lastSyncedAt: syncedAt },
      });
      removed.push(...ids);
    }
    if (version !== undefined) await tx.counterparty.update({ where: { id: counterpartyId }, data: { deliveryAddressSnapshotVersion: version } });
  }
  await removeDeletedAddressDefaults(tx, removed);
}

export function deliveryAddressForOrders(row: DeliveryAddress, counterpartyGuid: string, canManage: boolean) {
  const number = /^адрес\s+доставки\s+(\d+)$/iu.exec(row.kindName?.trim() ?? '')?.[1] ?? null;
  return {
    guid: row.guid, addressId: row.sourceAddressId, version: row.sourceAddressVersion == null ? null : Number(row.sourceAddressVersion),
    locationVersion: row.sourceLocationVersion == null ? null : Number(row.sourceLocationVersion), fullAddress: row.fullAddress, name: row.name,
    comment: row.comment, deliveryComment: row.comment, kindName: row.kindName, contactInfoKind: row.kindName,
    number, deliveryNumber: number, isDefault: row.isDefault, isActive: row.isActive,
    latitude: row.latitude, longitude: row.longitude, coordinateSource: row.coordinateSource,
    coordinatesUpdatedAt: row.coordinatesUpdatedAt, counterpartyGuid, canManage,
  };
}

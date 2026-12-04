import { Prisma } from '@prisma/client';
import { z } from 'zod';
import prisma from '../../prisma/client';
import { isRealizedSynchronizedOrder, proveAcceptedSubmissionOperation } from './acceptedClientOperation';
import { canonicalSnapshotPayload } from '../onec/onec.orderSnapshotReceipt';
import { ordersSnapshotBatchSchema } from '../onec/onec.schemas';

export const clientOrderStatesSchema = z.object({
  identifiers: z.array(z.string().trim().min(8).max(128)).min(1).max(50),
  proofClientOrderIds: z.array(z.string().trim().min(8).max(128)).max(50).default([]),
  reconciliationClientOrderIds: z.array(z.string().trim().min(8).max(128)).max(50).default([]),
}).strict();

const select = {
  guid: true, clientOrderId: true, clientRevision: true, clientPayloadHash: true,
  createdByUserId: true, source: true, revision: true, status: true, syncState: true,
  number1c: true, date1c: true, isPostedIn1c: true, hasRealization: true,
  deliveryDate: true, totalAmount: true, lastExportError: true, last1cError: true,
  cancelRequestedAt: true, queuedAt: true, sentTo1cAt: true, createdAt: true, updatedAt: true,
  _count: { select: { items: { where: { isCancelled: false } } } },
} satisfies Prisma.OrderSelect;

const guid = { select: { guid: true } } as const;
const reconciliationSelect = {
  guid: true, clientOrderId: true, revision: true, updatedAt: true, last1cSnapshot: true,
  organization: guid, counterparty: guid, agreement: guid, contract: guid, warehouse: guid,
  deliveryAddress: guid, priceType: guid, invoiceRequested: true, paymentForm: true, deliveryMethod: true, currency: true,
  events: { where: { eventType: 'ONEC_ORDER_SNAPSHOT_APPLIED' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1, select: { revision: true, payload: true } },
} satisfies Prisma.OrderSelect;

type State = Prisma.OrderGetPayload<{ select: typeof select }>;
type ReconciliationRecord = Prisma.OrderGetPayload<{ select: typeof reconciliationSelect }>;

/** Project only comparable commercial fields from a committed, current full snapshot. */
function reconciliationInput(state: State, order: ReconciliationRecord | undefined) {
  if (!order || order.guid !== state.guid || order.clientOrderId !== state.clientOrderId
    || order.revision !== state.revision || order.updatedAt.getTime() !== state.updatedAt.getTime()) return null;
  const receipt = order.events[0];
  if (receipt?.revision !== order.revision || !receipt.payload || !order.last1cSnapshot
    || canonicalSnapshotPayload(receipt.payload) !== canonicalSnapshotPayload(order.last1cSnapshot)) return null;
  const parsed = ordersSnapshotBatchSchema.shape.items.element.safeParse(receipt.payload);
  if (!parsed.success) return null;
  const snapshot = parsed.data;
  if (snapshot.guid !== order.guid || (snapshot.revision ?? snapshot.baseRevision + 1) !== order.revision
    || !snapshot.isPostedIn1c || !snapshot.hasRealization || snapshot.status !== state.status
    || snapshot.items.filter(item => !item.isCancelled).length !== state._count.items
    || snapshot.items.some(item => item.isManualPrice && item.manualPrice == null)
    || !order.organization?.guid || !order.counterparty.guid) return null;

  return { version: 1, revision: order.revision, payload: {
    organizationGuid: order.organization.guid,
    counterpartyGuid: order.counterparty.guid,
    agreementGuid: order.agreement?.guid ?? null,
    contractGuid: order.contract?.guid ?? null,
    warehouseGuid: order.warehouse?.guid ?? null,
    deliveryAddressGuid: order.deliveryAddress?.guid ?? null,
    priceTypeGuid: order.priceType?.guid ?? null,
    // Older snapshots omit these codes; the ingestion path retains DB values in that case.
    paymentForm: order.paymentForm,
    deliveryMethod: order.deliveryMethod,
    invoiceRequested: order.invoiceRequested,
    deliveryDate: snapshot.deliveryDate?.toISOString() ?? null,
    comment: snapshot.comment ?? null,
    currency: order.currency || 'RUB',
    generalDiscountPercent: snapshot.generalDiscountPercent ?? null,
    items: snapshot.items.map(item => ({
      lineGuid: item.appLineGuid || item.lineGuid,
      productGuid: item.product.guid,
      packageGuid: item.package?.guid,
      priceTypeGuid: item.priceType?.guid,
      unitGuid: item.unit?.guid,
      quantity: item.quantity,
      quantityBase: item.quantityBase ?? null,
      basePrice: item.basePrice ?? null,
      price: item.price ?? null,
      manualPrice: item.manualPrice ?? null,
      discountPercent: item.discountPercent ?? null,
      appliedDiscountPercent: item.appliedDiscountPercent ?? null,
      comment: item.comment ?? null,
      isCancelled: item.isCancelled ?? false,
      cancelReasonGuid: item.cancelReasonGuid ?? null,
      cancelReasonName: item.cancelReasonName ?? null,
      cancelReason: item.cancelReason ?? null,
      cancelledAmount: item.cancelledAmount ?? null,
    })),
  } };
}

/** A bounded, owner-scoped READ. No live 1C, queue writes or receipt state changes.
 * A receipt's QUEUED means accepted for export, not the current state of its order. */
export async function getClientOrderStates(userId: number, identifiers: string[], proofClientOrderIds: string[] = [],
  reconciliationClientOrderIds: string[] = []) {
  const parsed = clientOrderStatesSchema.parse({ identifiers, proofClientOrderIds, reconciliationClientOrderIds });
  const ids = [...new Set(parsed.identifiers)];
  const orders = await prisma.order.findMany({ where: { createdByUserId: userId, source: 'MANAGER_APP',
    OR: [{ guid: { in: ids } }, { clientOrderId: { in: ids } }] }, select, take: 50 });
  const accepted = orders.filter(order => order.clientOrderId && order.clientRevision
    && parsed.proofClientOrderIds.includes(order.clientOrderId) && order.syncState === 'SYNCED' && order.isPostedIn1c);
  const reconcile = orders.filter(order => order.guid && order.clientOrderId
    && parsed.reconciliationClientOrderIds.includes(order.clientOrderId) && isRealizedSynchronizedOrder(order));
  const [receipts, snapshots] = await Promise.all([
    accepted.length ? prisma.clientOrderSubmission.findMany({
      where: { userId, state: 'QUEUED', OR: accepted.map(order => ({
        clientOrderId: order.clientOrderId!, clientRevision: order.clientRevision!, orderGuid: order.guid,
      })) }, select: { userId: true, clientOrderId: true, clientRevision: true, orderGuid: true,
        state: true, payloadHash: true, payload: true }, take: 50,
    }) : [],
    reconcile.length ? prisma.order.findMany({
      where: { createdByUserId: userId, source: 'MANAGER_APP', guid: { in: reconcile.map(order => order.guid!) } },
      select: reconciliationSelect, take: 50,
    }) : [],
  ]);
  const snapshotsByGuid = new Map(snapshots.map(snapshot => [snapshot.guid, snapshot]));
  return { items: orders.map(order => {
    const { clientPayloadHash: _hash, createdByUserId, _count, ...state } = order;
    const receipt = receipts.find(row => row.clientOrderId === order.clientOrderId && row.clientRevision === order.clientRevision);
    return { ...state, appGuid: order.guid, createdByUser: { id: createdByUserId }, itemsCount: _count.items,
      totalAmount: order.totalAmount == null ? null : Number(order.totalAmount),
      acceptedClientOperation: proveAcceptedSubmissionOperation(order, receipt ?? null, userId),
      ...(order.clientOrderId && parsed.reconciliationClientOrderIds.includes(order.clientOrderId)
        ? { reconciliationInput: reconciliationInput(order, snapshotsByGuid.get(order.guid)) } : {}),
    };
  }) };
}

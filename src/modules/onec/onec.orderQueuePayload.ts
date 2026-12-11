import { readOrderDeliveryAddress } from '../orders/orderDeliveryAddress';
import { Prisma } from '@prisma/client';

export const queuedOrderSelect = {
  id: true,
  guid: true,
  source: true,
  revision: true,
  syncState: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  queuedAt: true,
  sentTo1cAt: true,
  deliveryDate: true,
  paymentForm: true,
  deliveryMethod: true,
  comment: true,
  currency: true,
  totalAmount: true,
  generalDiscountPercent: true,
  generalDiscountAmount: true,
  exportAttempts: true,
  lastExportError: true,
  isPostedIn1c: true,
  postedAt1c: true,
  hasRealization: true,
  invoiceRequested: true,
  realizationDetectedAt: true,
  cancelRequestedAt: true,
  cancelReason: true,
  last1cError: true,
  sourceUpdatedAt: true,
  counterparty: {
    select: { guid: true, name: true, inn: true, kpp: true, isActive: true },
  },
  agreement: {
    select: { guid: true, name: true, isActive: true, priceIncludesVat: true },
  },
  contract: {
    select: {
      guid: true,
      number: true,
      date: true,
      isActive: true,
      vatTaxation: true,
      vatRate: true,
      vatDefinedInDocument: true,
      activityDirectionGuid: true,
    },
  },
  warehouse: {
    select: { guid: true, name: true, isActive: true, isDefault: true, isPickup: true },
  },
  deliveryAddressSnapshot: true,
  deliveryAddress: {
    select: { guid: true, name: true, fullAddress: true, isActive: true, staleGuids: true },
  },
  organization: {
    select: { guid: true, name: true, code: true, isActive: true },
  },
  createdByUser: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      middleName: true,
      email: true,
      employeeProfile: {
        select: {
          onecUserGuid: true,
          onecPhysicalPersonGuid: true,
        },
      },
    },
  },
  items: {
    orderBy: [{ createdAt: 'asc' }],
    select: {
      id: true,
      lineGuid: true,
      quantity: true,
      quantityBase: true,
      basePrice: true,
      price: true,
      isManualPrice: true,
      manualPrice: true,
      priceSource: true,
      isCancelled: true,
      cancelReasonGuid: true,
      cancelReasonName: true,
      cancelReason: true,
      cancelledAmount: true,
      priceType: { select: { guid: true, name: true } },
      discountPercent: true,
      appliedDiscountPercent: true,
      lineAmount: true,
      comment: true,
      product: { select: { guid: true, name: true, sku: true, article: true, isActive: true } },
      package: { select: { guid: true, name: true, isDefault: true } },
      unit: { select: { guid: true, name: true, symbol: true } },
    },
  },
} satisfies Prisma.OrderSelect;

export type QueuedOrderForExport = Prisma.OrderGetPayload<{ select: typeof queuedOrderSelect }>;

export const clientOrderDirectPushLockKey = (guid: string) => `client-orders:direct-push:order:${guid}`;

const CASH_PAYMENT_FORM = 'Наличная';
const PICKUP_DELIVERY_METHOD = 'Самовывоз';
const CASH_COMMENT_MARKER = 'НАЛИЧКА';
const PICKUP_COMMENT_MARKER = 'САМОВЫВОЗ';

const decimalToNumber = (value: Prisma.Decimal | number | string | null | undefined): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Number(value);
  return value.toNumber();
};

const compactFullName = (parts: Array<string | null | undefined>): string | null => {
  const value = parts
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean)
    .join(' ')
    .trim();
  return value || null;
};

const normalizeEnumValue = (value: string | null | undefined) =>
  String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '');

const isCashPaymentForm = (value: string | null | undefined) => {
  const normalized = normalizeEnumValue(value);
  return normalized === normalizeEnumValue(CASH_PAYMENT_FORM) || normalized === 'наличка' || normalized === 'наличные';
};

const isPickupDeliveryMethod = (value: string | null | undefined) => {
  const normalized = normalizeEnumValue(value);
  return normalized === normalizeEnumValue(PICKUP_DELIVERY_METHOD) || normalized === 'самовывозснашегосклада';
};

const appendCommentMarker = (comment: string, marker: string) => {
  if (comment.toUpperCase().includes(marker)) return comment;
  return comment ? `${comment}\n${marker}` : marker;
};

function buildOrderCommentForOnec(order: Pick<QueuedOrderForExport, 'comment' | 'paymentForm' | 'deliveryMethod'>) {
  let comment = String(order.comment ?? '').trim();
  if (isCashPaymentForm(order.paymentForm)) {
    comment = appendCommentMarker(comment, CASH_COMMENT_MARKER);
  }
  if (isPickupDeliveryMethod(order.deliveryMethod)) {
    comment = appendCommentMarker(comment, PICKUP_COMMENT_MARKER);
  }
  return comment || null;
}

export function buildQueuedOrderPayload(order: QueuedOrderForExport) {
  const managerName = compactFullName([
    order.createdByUser?.lastName,
    order.createdByUser?.firstName,
    order.createdByUser?.middleName,
  ]);

  return {
    guid: order.guid ?? order.id,
    appGuid: order.guid ?? order.id,
    source: order.source,
    revision: order.revision,
    syncState: order.syncState,
    status: order.status,
    queuedAt: order.queuedAt,
    sentTo1cAt: order.sentTo1cAt,
    deliveryDate: order.deliveryDate,
    paymentForm: order.paymentForm,
    deliveryMethod: order.deliveryMethod,
    comment: buildOrderCommentForOnec(order),
    currency: order.currency,
    totalAmount: decimalToNumber(order.totalAmount),
    generalDiscountPercent: decimalToNumber(order.generalDiscountPercent),
    generalDiscountAmount: decimalToNumber(order.generalDiscountAmount),
    exportAttempts: order.exportAttempts,
    lastExportError: order.lastExportError,
    isPostedIn1c: order.isPostedIn1c,
    postedAt1c: order.postedAt1c,
    hasRealization: order.hasRealization,
    invoiceRequested: order.invoiceRequested,
    realizationDetectedAt: order.realizationDetectedAt,
    cancelRequestedAt: order.cancelRequestedAt,
    cancelReason: order.cancelReason,
    last1cError: order.last1cError,
    counterparty: order.counterparty,
    agreement: order.agreement,
    contract: order.contract,
    warehouse: order.warehouse,
    deliveryAddress: readOrderDeliveryAddress(order.deliveryAddressSnapshot) ?? readOrderDeliveryAddress(order.deliveryAddress),
    organization: order.organization,
    manager: order.createdByUser
      ? {
          userId: order.createdByUser.id,
          guid: order.createdByUser.employeeProfile?.onecUserGuid ?? null,
          physicalPersonGuid: order.createdByUser.employeeProfile?.onecPhysicalPersonGuid ?? null,
          name: managerName,
          email: order.createdByUser.email ?? null,
        }
      : null,
    items: order.items.map((item) => ({
      id: item.id,
      lineGuid: item.lineGuid,
      appLineGuid: item.lineGuid,
      product: item.product,
      package: item.package,
      unit: item.unit,
      quantity: decimalToNumber(item.quantity),
      quantityBase: decimalToNumber(item.quantityBase),
      basePrice: decimalToNumber(item.basePrice),
      price: decimalToNumber(item.price),
      isManualPrice: item.isManualPrice,
      manualPrice: decimalToNumber(item.manualPrice),
      priceSource: item.priceSource,
      isCancelled: item.isCancelled,
      cancelReasonGuid: item.cancelReasonGuid,
      cancelReasonName: item.cancelReasonName,
      cancelReason: item.cancelReason,
      cancelledAmount: decimalToNumber(item.cancelledAmount),
      priceType: item.priceType,
      discountPercent: decimalToNumber(item.discountPercent),
      appliedDiscountPercent: decimalToNumber(item.appliedDiscountPercent),
      lineAmount: decimalToNumber(item.lineAmount),
      comment: item.comment,
    })),
  };
}

export type QueuedOrderPayload = ReturnType<typeof buildQueuedOrderPayload>;

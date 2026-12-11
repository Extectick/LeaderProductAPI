import { currentOrderAddressMatches, readOrderDeliveryAddress } from './orderDeliveryAddress';
import { OrderStatus, Prisma } from '@prisma/client';
import { orderContentToken } from './orderIntegrity';

export const decimalToNumber = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Number(value);
  if (typeof value === 'object' && value && 'toNumber' in value && typeof (value as { toNumber?: () => number }).toNumber === 'function') {
    return (value as { toNumber: () => number }).toNumber();
  }
  return Number(value);
};

export const toDecimal = (value?: number | null) =>
  value === undefined || value === null ? undefined : new Prisma.Decimal(value);

const bigintToString = (value: bigint | number | string | null | undefined): string | null => {
  if (value === null || value === undefined) return null;
  return String(value);
};

export const orderDetailSelect = {
  id: true,
  guid: true,
  clientOrderId: true,
  clientRevision: true,
  number1c: true,
  date1c: true,
  source: true,
  revision: true,
  syncState: true,
  status: true,
  comment: true,
  deliveryDate: true,
  paymentForm: true,
  deliveryMethod: true,
  totalAmount: true,
  currency: true,
  generalDiscountPercent: true,
  generalDiscountAmount: true,
  queuedAt: true,
  submitRequestedAt: true,
  sentTo1cAt: true,
  lastStatusSyncAt: true,
  exportAttempts: true,
  lastExportError: true,
  isPostedIn1c: true,
  postedAt1c: true,
  hasRealization: true,
  invoiceRequested: true,
  invoices: {
    orderBy: [{ updatedAt: 'desc' as const }, { version: 'desc' as const }],
    select: {
      id: true,
      realizationGuid: true,
      realizationNumber: true,
      realizationDate: true,
      version: true,
      state: true,
      waitReason: true,
      fileName: true,
      s3Key: true,
      sentAt: true,
      lastError: true,
    },
  },
  realizationDetectedAt: true,
  cancelRequestedAt: true,
  cancelReason: true,
  last1cError: true,
  last1cSnapshot: true,
  draftReview: true,
  trackingRoutePointId: true,
  trackingSnapshot: true,
  trackingRoutePoint: {
    select: {
      id: true,
      routeId: true,
      latitude: true,
      longitude: true,
      recordedAt: true,
      recordedTimeZone: true,
      recordedTimezoneOffsetMinutes: true,
      eventType: true,
      accuracy: true,
      speed: true,
      heading: true,
      sequence: true,
    },
  },
  createdAt: true,
  updatedAt: true,
  counterparty: {
    select: {
      guid: true,
      name: true,
      fullName: true,
      inn: true,
      kpp: true,
      phone: true,
      email: true,
    },
  },
  agreement: {
    select: {
      guid: true,
      name: true,
      currency: true,
      isActive: true,
      priceType: {
        select: {
          guid: true,
          name: true,
        },
      },
    },
  },
  contract: {
    select: {
      guid: true,
      number: true,
      date: true,
      validFrom: true,
      validTo: true,
      isActive: true,
    },
  },
  warehouse: {
    select: {
      guid: true,
      name: true,
      code: true,
      isActive: true,
      isDefault: true,
      isPickup: true,
    },
  },
  deliveryAddressSnapshot: true,
  deliveryAddress: {
    select: {
      guid: true,
      name: true,
      fullAddress: true,
      city: true,
      street: true,
      house: true,
      comment: true, latitude: true, longitude: true, staleGuids: true,
      isActive: true,
    },
  },
  organization: {
    select: {
      guid: true,
      name: true,
      code: true,
      isActive: true,
    },
  },
  priceType: {
    select: {
      guid: true,
      name: true,
    },
  },
  createdByUser: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      middleName: true,
      phone: true,
      email: true,
    },
  },
  items: {
    orderBy: [{ createdAt: 'asc' }],
    select: {
      id: true,
      lineGuid: true,
      productId: true,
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
      priceType: {
        select: {
          guid: true,
          name: true,
        },
      },
      discountPercent: true,
      appliedDiscountPercent: true,
      lineAmount: true,
      comment: true,
      product: {
        select: {
          guid: true,
          name: true,
          code: true,
          article: true,
          sku: true,
          isWeight: true,
        },
      },
      package: {
        select: {
          guid: true,
          name: true,
          multiplier: true,
          isDefault: true,
        },
      },
      unit: {
        select: {
          guid: true,
          name: true,
          symbol: true,
        },
      },
    },
  },
  events: {
    where: { eventType: { notIn: ['ORDER_CONTENT_SNAPSHOT', 'ORDER_EXPORT_PACKET'] } },
    orderBy: [{ createdAt: 'desc' }],
    take: 50,
    select: {
      id: true,
      revision: true,
      source: true,
      eventType: true,
      payload: true,
      note: true,
      createdAt: true,
      actorUser: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          middleName: true,
          email: true,
        },
      },
    },
  },
} satisfies Prisma.OrderSelect;

export type OrderDetailRecord = Prisma.OrderGetPayload<{ select: typeof orderDetailSelect }>;

export function mapOrderDetail(order: OrderDetailRecord) {
  const invoiceAggregate = mapInvoiceAggregate(order.invoiceRequested, order.invoices);
  const frozenAddress = readOrderDeliveryAddress(order.deliveryAddressSnapshot);
  const activeAddress = order.deliveryAddress;
  const displayAddress = (order.status !== OrderStatus.DRAFT
    || !activeAddress || !currentOrderAddressMatches(frozenAddress, activeAddress))
    ? (frozenAddress ?? activeAddress) : activeAddress;
  return {
    contentToken: orderContentToken(order),
    guid: order.guid,
    clientOrderId: order.clientOrderId,
    clientRevision: order.clientRevision,
    number1c: order.number1c,
    date1c: order.date1c,
    source: order.source,
    revision: order.revision,
    syncState: order.syncState,
    status: order.status,
    comment: order.comment,
    deliveryDate: order.deliveryDate,
    paymentForm: order.paymentForm,
    deliveryMethod: order.deliveryMethod,
    totalAmount: decimalToNumber(order.totalAmount),
    currency: order.currency,
    generalDiscountPercent: decimalToNumber(order.generalDiscountPercent),
    generalDiscountAmount: decimalToNumber(order.generalDiscountAmount),
    queuedAt: order.queuedAt,
    sentTo1cAt: order.sentTo1cAt,
    lastStatusSyncAt: order.lastStatusSyncAt,
    exportAttempts: order.exportAttempts,
    lastExportError: order.lastExportError,
    isPostedIn1c: order.isPostedIn1c,
    postedAt1c: order.postedAt1c,
    hasRealization: order.hasRealization,
    invoiceRequested: order.invoiceRequested,
    ...invoiceAggregate,
    invoices: order.invoices
      .filter((invoice) => !['SUPERSEDED', 'CANCELLED'].includes(invoice.state))
      .map(mapInvoicePublic),
    realizationDetectedAt: order.realizationDetectedAt,
    readOnlyReason: order.hasRealization ? 'По заказу создана проведенная реализация товаров и услуг.' : null,
    cancelRequestedAt: order.cancelRequestedAt,
    cancelReason: order.cancelReason,
    last1cError: order.last1cError,
    last1cSnapshot: order.last1cSnapshot,
    draftReview: order.draftReview,
    tracking: order.trackingSnapshot
      ? {
          routePointId: order.trackingRoutePointId,
          snapshot: order.trackingSnapshot,
          routePoint: order.trackingRoutePoint
            ? {
                id: order.trackingRoutePoint.id,
                routeId: order.trackingRoutePoint.routeId,
                latitude: order.trackingRoutePoint.latitude,
                longitude: order.trackingRoutePoint.longitude,
                recordedAt: order.trackingRoutePoint.recordedAt,
                recordedTimeZone: order.trackingRoutePoint.recordedTimeZone,
                recordedTimezoneOffsetMinutes: order.trackingRoutePoint.recordedTimezoneOffsetMinutes,
                eventType: order.trackingRoutePoint.eventType,
                accuracy: order.trackingRoutePoint.accuracy,
                speed: order.trackingRoutePoint.speed,
                heading: order.trackingRoutePoint.heading,
                sequence: order.trackingRoutePoint.sequence,
              }
            : null,
        }
      : null,
    counterparty: order.counterparty,
    agreement: order.agreement
      ? {
          ...order.agreement,
          priceType: order.agreement.priceType,
        }
      : null,
    contract: order.contract,
    warehouse: order.warehouse,
    deliveryAddress: readOrderDeliveryAddress(displayAddress),
    organization: order.organization,
    priceType: order.priceType,
    createdByUser: order.createdByUser
      ? {
          id: order.createdByUser.id,
          firstName: order.createdByUser.firstName,
          lastName: order.createdByUser.lastName,
          middleName: order.createdByUser.middleName,
          phone: bigintToString(order.createdByUser.phone),
          email: order.createdByUser.email,
        }
      : null,
    items: order.items.map((item) => ({
      id: item.id,
      lineGuid: item.lineGuid,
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
      product: item.product,
      package: item.package
        ? {
            ...item.package,
            multiplier: decimalToNumber(item.package.multiplier),
          }
        : null,
      unit: item.unit,
    })),
    events: order.events.filter((event) => !['ORDER_CONTENT_SNAPSHOT', 'ORDER_EXPORT_PACKET'].includes(event.eventType)).map((event) => ({
      id: event.id,
      revision: event.revision,
      source: event.source,
      eventType: event.eventType,
      payload: event.payload,
      note: event.note,
      createdAt: event.createdAt,
      actorUser: event.actorUser
        ? {
            id: event.actorUser.id,
            firstName: event.actorUser.firstName,
            lastName: event.actorUser.lastName,
            middleName: event.actorUser.middleName,
            email: event.actorUser.email,
          }
        : null,
    })),
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}

type InvoiceRow = OrderDetailRecord['invoices'][number];

function mapInvoicePublic(invoice: InvoiceRow) {
  return {
    id: invoice.id,
    realizationGuid: invoice.realizationGuid,
    realizationNumber: invoice.realizationNumber,
    realizationDate: invoice.realizationDate,
    version: invoice.version,
    state: invoice.state,
    waitReason: invoice.waitReason ?? invoice.lastError,
    downloadAvailable: Boolean(invoice.s3Key),
    fileName: invoice.fileName,
    sentAt: invoice.sentAt,
  };
}

function mapInvoiceAggregate(invoiceRequested: boolean, invoices: InvoiceRow[]) {
  const active = invoices.filter((invoice) => !['SUPERSEDED', 'CANCELLED'].includes(invoice.state));
  const latest = active[0] ?? null;
  const latestVersion = active.reduce((max, invoice) => Math.max(max, invoice.version), 0) || null;
  return {
    invoiceState: invoiceRequested
      ? (latest?.state ?? 'WAITING')
      : 'NOT_REQUESTED',
    invoiceWaitReason: invoiceRequested ? (latest?.waitReason ?? latest?.lastError ?? null) : null,
    latestInvoiceVersion: latestVersion,
    invoiceCount: active.length,
    invoiceDownloadAvailable: active.some((invoice) => Boolean(invoice.s3Key)),
  };
}

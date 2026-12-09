import { Prisma } from '@prisma/client';
import { Document, HeadingLevel, Packer, Paragraph, Table, TableCell, TableRow, WidthType } from 'docx';
import writeXlsxFile, { type Cell, type Row } from 'write-excel-file/node';
import { ShareError } from './orderShare.errors';
import { projectShareOrder } from './orderShare.model';

type Value = Prisma.Decimal | number | string | null;
type SourceLine = {
  price: Value;
  lineAmount: Value;
  isCancelled?: boolean | null;
  product: { article?: string | null } | null;
  appliedDiscountPercent?: Value;
  discountPercent?: Value;
};
export type OrderOfferSource = {
  items: SourceLine[];
  organization?: { name?: string | null } | null;
  generalDiscountAmount?: Value;
  totalAmount?: Value;
  status: string;
};

const mimeTypes = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
} as const;
export type OrderOfferFormat = keyof typeof mimeTypes;

const invalidPrice = () => new ShareError(422, 'Уточните цены и суммы в заказе перед выгрузкой.', 'ORDER_OFFER_PRICES_INVALID');

function decimal(value: Value | undefined) {
  if (value == null || value === '') throw invalidPrice();
  let result: Prisma.Decimal;
  try { result = new Prisma.Decimal(value); }
  catch { throw invalidPrice(); }
  if (!result.isFinite() || result.isNegative()) throw invalidPrice();
  return result;
}

function numericCellValue(value: Value) {
  const exact = decimal(value);
  const numeric = exact.toNumber();
  // Excel represents values with up to 15 significant decimal digits.
  if (exact.sd() > 15 || !Number.isFinite(numeric) || !exact.eq(numeric)) throw invalidPrice();
  return numeric;
}

function safeText(value: string) {
  return Array.from(value).filter(char => {
    const point = char.codePointAt(0)!;
    return point === 9 || point === 10 || point === 13
      || (point >= 32 && point <= 0xd7ff) || (point >= 0xe000 && point <= 0xfffd) || point > 0xffff;
  }).join('');
}

function formatDay(iso: string | null) {
  return iso ? iso.slice(0, 10).split('-').reverse().join('.') : '';
}

const descriptions = [
  { title: 'Артикул', width: 14, docxWidth: 12 },
  { title: 'Товар', width: 48, docxWidth: 34 },
  { title: 'Ед.', width: 14, docxWidth: 10 },
  { title: 'Количество', width: 16, docxWidth: 13 },
  { title: 'Цена за ед.', width: 18, docxWidth: 13 },
  { title: 'Сумма', width: 19, docxWidth: 18 },
];

type OfferRow = [string, string, string, number, number, number];
type OfferDocument = {
  header: [string, string][];
  rows: OfferRow[];
  total: number;
  currency: string;
};

function makeDocument(order: OrderOfferSource, generatedAt: string): OfferDocument {
  if (order.status === 'CANCELLED') {
    throw new ShareError(422, 'Отменённый заказ нельзя выгрузить как предложение.', 'ORDER_OFFER_CANCELLED');
  }
  const snapshot = projectShareOrder(order);
  if (!snapshot.counterpartyGuid || !snapshot.customer) {
    throw new ShareError(422, 'Укажите клиента перед выгрузкой предложения.', 'ORDER_OFFER_CUSTOMER_REQUIRED');
  }
  const source = order.items.filter(item => !item.isCancelled);
  const hasDiscount = decimal(order.generalDiscountAmount ?? 0).gt(0);
  const rows = snapshot.items.map((item, index): OfferRow => {
    const line = source[index];
    decimal(line.price);
    if (line.lineAmount != null) decimal(line.lineAmount);
    else if (hasDiscount || decimal(line.appliedDiscountPercent ?? line.discountPercent ?? 0).gt(0)) throw invalidPrice();
    return [
      safeText(line.product?.article?.trim().slice(0, 80) ?? ''),
      safeText(item.name), safeText(item.unit),
      numericCellValue(item.quantity), numericCellValue(item.unitPrice), numericCellValue(item.amount),
    ];
  });
  if (order.totalAmount != null) {
    const total = decimal(order.totalAmount);
    const sum = snapshot.items.reduce((amount, item) => amount.add(decimal(item.amount)), new Prisma.Decimal(0));
    if (source.some(line => line.lineAmount == null) && !sum.eq(total.toDecimalPlaces(2))) throw invalidPrice();
  }

  const header: [string, string][] = [
    ['Организация', order.organization?.name?.trim().slice(0, 180) ?? ''],
    ['Клиент', snapshot.customer],
    ['Заказ', snapshot.number],
    ['Дата заказа', formatDay(snapshot.date)],
    ['Дата поставки', formatDay(snapshot.deliveryDate)],
    ['Способ доставки', snapshot.deliveryMethod ?? ''],
    ['Адрес доставки', snapshot.deliveryAddress ?? ''],
    ['Валюта', snapshot.currency],
    ['Сформировано', `${formatDay(generatedAt)} ${generatedAt.slice(11, 16)} UTC`],
  ];
  if (hasDiscount) {
    header.push(['Общая скидка', formatNumber(numericCellValue(order.generalDiscountAmount!), 2)]);
  }
  return {
    header: header.filter(([, value]) => value).map(([label, value]) => [label, safeText(value)]),
    rows,
    total: numericCellValue(snapshot.total),
    currency: snapshot.currency,
  };
}

function formatNumber(number: number, precision: number) {
  return new Intl.NumberFormat('ru-RU', {
    minimumFractionDigits: precision === 2 ? 2 : 0,
    maximumFractionDigits: precision,
  }).format(number);
}

async function writeExcel(offer: OfferDocument) {
  const cell = (value: string | number, header = false, numberFormat?: string): Cell => ({
    value,
    // All user-entered values stay strings, even if they start with "=".
    type: typeof value === 'string' ? String : Number,
    format: numberFormat,
    fontWeight: header ? 'bold' : undefined,
    backgroundColor: header ? '#E8EFF8' : undefined,
    wrap: true,
    alignVertical: 'top',
  });
  const rows: Row[] = [
    [{ ...cell('Коммерческое предложение', true), span: descriptions.length, fontSize: 16 }],
    ...offer.header.map(([label, value]) => [cell(label, true), { ...cell(value), span: descriptions.length - 1 }]),
    [],
    descriptions.map(({ title }) => cell(title, true)),
    ...offer.rows.map(([article, name, unit, quantity, price, amount]) => [
      cell(article), cell(name), cell(unit), cell(quantity, false, '#,##0.###'),
      cell(price, false, '#,##0.00##'), cell(amount, false, '#,##0.00'),
    ]),
    [
      { ...cell(`Итого, ${offer.currency}`, true), span: descriptions.length - 1 },
      ...descriptions.slice(2).map(() => null),
      cell(offer.total, true, '#,##0.00'),
    ],
  ];
  const result = await writeXlsxFile(rows, { sheet: 'Предложение', columns: descriptions.map(({ width }) => ({ width })) }).toBuffer();
  return Buffer.from(result);
}

function writeWord(offer: OfferDocument) {
  const row = (values: string[], header = false) => new TableRow({
    tableHeader: header,
    cantSplit: true,
    children: values.map((text, index) => new TableCell({
      width: { size: descriptions[index].docxWidth, type: WidthType.PERCENTAGE },
      ...(header ? { shading: { fill: 'E8EFF8' } } : {}),
      children: [new Paragraph(text)],
    })),
  });
  return Packer.toBuffer(new Document({
    title: 'Коммерческое предложение',
    sections: [{ children: [
      new Paragraph({ text: 'Коммерческое предложение', heading: HeadingLevel.TITLE }),
      ...offer.header.map(([label, value]) => new Paragraph(`${label}: ${value}`)),
      new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: [
        row(descriptions.map(({ title }) => title), true),
        ...offer.rows.map(([article, name, unit, quantity, price, amount]) => row([
          article, name, unit, formatNumber(quantity, 3), formatNumber(price, 4), formatNumber(amount, 2),
        ])),
      ] }),
      new Paragraph({ text: `Итого: ${formatNumber(offer.total, 2)} ${offer.currency}`, heading: HeadingLevel.HEADING_2 }),
    ] }],
  }));
}

export async function buildOrderOfferFile(order: OrderOfferSource, format: OrderOfferFormat,
  orderGuid: string, revision: number | null) {
  const generatedAt = new Date().toISOString();
  const offer = makeDocument(order, generatedAt);
  const bytes = format === 'xlsx' ? await writeExcel(offer) : await writeWord(offer);
  if (bytes.length > 4 * 1024 * 1024) {
    throw new ShareError(422, 'Предложение слишком большое для выгрузки.', 'ORDER_OFFER_FILE_TOO_LARGE');
  }
  const safeId = orderGuid.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
  return { fileName: `Предложение-${safeId}-${generatedAt.slice(0, 10)}.${format}`,
    mimeType: mimeTypes[format], base64: bytes.toString('base64'), orderGuid, revision, generatedAt };
}

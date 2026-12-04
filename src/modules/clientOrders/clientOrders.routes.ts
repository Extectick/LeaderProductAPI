import express from 'express';
import { getLinkedClientOrder } from './clientOrders.entity';
import { OnecPersonalError, connectionAction } from '../onec-personal/config';
import { EntityResolveError } from '../entity-links/entity.service';
import { clientOrderStatesSchema, getClientOrderStates } from './clientOrderStates';
import { acceptClientOrderSubmissionBatch, getClientOrderSubmissionStatuses, getClientOrderSubmissionOrder, submissionsBatchSchema, submissionsStatusSchema } from './clientOrderSubmissions';
import { wakeClientOrderSubmissionWorker } from '../../services/clientOrderSubmissionWorker';
import { getStoredClientOrderForSubmission } from './clientOrders.service';
import { getCustomerPurchaseHistory, purchaseHistoryQuerySchema } from './customerPurchaseHistory';
import { OrderIntegrityError } from '../orders/orderIntegrity';
import { draftBackupSchema, DraftBackupConflict, getDraftBackup, saveDraftBackup } from './clientOrderDraftBackups';
import { ZodError } from 'zod';
import { authenticateToken, authorizePermissions, type AuthRequest } from '../../middleware/auth';
import { checkUserStatus } from '../../middleware/checkUserStatus';
import { authorizeServiceAccess } from '../../middleware/serviceAccess';
import { errorResponse, ErrorCodes, successResponse } from '../../utils/apiResponse';
import {
  clientOrderCancelSchema,
  clientOrderCopySchema,
  clientOrderCreateSchema,
  clientOrderIdParamsSchema,
  clientOrderMutationSchema,
  clientOrderDefaultsQuerySchema,
  clientOrderInvoiceStatusesSchema,
  clientOrderProductImagesCleanupSchema,
  clientOrderProductImagesSyncSchema,
  clientOrderReferenceDetailsParamsSchema,
  clientOrderRestoreSchema,
  clientOrderSettingsUpdateSchema,
  clientOrderSubmitSchema,
  clientOrderUnqueueSchema,
  clientOrderUpdateSchema,
  clientOrdersBatchProductsSchema,
  clientOrdersAgreementsQuerySchema,
  clientOrdersContractsQuerySchema,
  clientOrdersCounterpartiesQuerySchema,
  clientOrdersDeliveryAddressesQuerySchema,
  clientOrdersListQuerySchema,
  clientOrdersPriceTypesQuerySchema,
  clientOrdersProductsQuerySchema,
  clientOrdersReferenceDataQuerySchema,
  clientOrdersWarehousesQuerySchema,
  offlineChangesQuerySchema,
  offlineDatasetParamsSchema,
  offlineSnapshotQuerySchema,
  orderGuidParamsSchema,
  orderInvoiceParamsSchema,
} from './clientOrders.schemas';
import {
  downloadClientOrderInvoice,
  listClientOrderInvoiceStatuses,
  listClientOrderInvoices,
  requestClientOrderInvoice,
} from './clientOrderInvoices.service';
import {
  cancelClientOrder,
  ClientOrdersError,
  cleanupClientOrderProductImages,
  copyClientOrder,
  createClientOrder,
  putClientOrderByClientId,
  previewClientOrderAmendment,
  deleteDraftClientOrder,
  getClientOrderByGuid,
  getClientOrderExportDebug,
  getClientOrderDefaults,
  getClientOrderByClientId,
  getClientOrderProductImagesStatus,
  getClientOrderReferenceDetails,
  getClientOrderSettings,
  getClientOrdersTodaySummary,
  getClientOrdersAgreements,
  getClientOrdersContracts,
  getClientOrdersCounterparties,
  getClientOrdersDeliveryAddresses,
  getClientOrdersPriceTypes,
  getClientOrdersProductsByGuids,
  getClientOrdersProducts,
  getClientOrdersReferenceData,
  getClientOrdersWarehouses,
  listClientOrders,
  retryClientOrderExport,
  restoreClientOrder,
  syncClientOrderProductImages,
  submitClientOrder,
  unqueueClientOrder,
  updateClientOrder,
  updateClientOrderSettings,
} from './clientOrders.service';
import {
  getOfflineChanges,
  getOfflineManifest,
  getOfflineSnapshot,
} from './offlineClientOrders.service';

const router = express.Router();

router.use(authenticateToken, checkUserStatus, authorizeServiceAccess('client_orders'));

const asyncSubmissionsEnabled = (userId: number) => process.env.CLIENT_ORDERS_ASYNC_SUBMISSIONS_ENABLED === '1'
  && (!process.env.CLIENT_ORDERS_ASYNC_SUBMISSIONS_USER_IDS
    || process.env.CLIENT_ORDERS_ASYNC_SUBMISSIONS_USER_IDS.split(',').map(Number).includes(userId));

router.post('/states', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const parsed = clientOrderStatesSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(errorResponse('Укажите не более 50 заказов', ErrorCodes.VALIDATION_ERROR));
  try { return res.json(successResponse(await getClientOrderStates(req.user!.userId, parsed.data.identifiers,
    parsed.data.proofClientOrderIds, parsed.data.reconciliationClientOrderIds))); }
  catch (error) { return handleError(res, error, 'Не удалось проверить состояние заказов'); }
});

router.get('/submissions/capabilities', authorizePermissions(['manage_client_orders']), (req: AuthRequest, res) => {
  res.json(successResponse({ protocol: 'client-order-inbox-v1', enabled: asyncSubmissionsEnabled(req.user!.userId), batchSize: 10 }));
});
router.post('/submissions/batch', authorizePermissions(['manage_client_orders']), async (req: AuthRequest, res) => {
  if (!asyncSubmissionsEnabled(req.user!.userId)) return res.status(404).json(errorResponse('Асинхронная отправка пока не включена', ErrorCodes.NOT_FOUND));
  const parsed = submissionsBatchSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(errorResponse('Проверьте пакет документов (не более 10)', ErrorCodes.VALIDATION_ERROR));
  try {
    const receipt = await acceptClientOrderSubmissionBatch(req.user!.userId, parsed.data.items);
    res.status(202).json(successResponse(receipt, 'Документы приняты сервером; результат записи в 1С появится отдельно'));
    wakeClientOrderSubmissionWorker();
  } catch (error) { return handleError(res, error, 'Не удалось принять документы'); }
});
router.post('/submissions/status', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const parsed = submissionsStatusSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(errorResponse('Проверьте идентификаторы операций', ErrorCodes.VALIDATION_ERROR));
  try { return res.json(successResponse(await getClientOrderSubmissionStatuses(req.user!.userId, parsed.data.ids))); }
  catch (error) { return handleError(res, error, 'Не удалось проверить обработку документов'); }
});
router.get('/submissions/:id/order', authorizePermissions(['view_client_orders']), async (req: AuthRequest<{ id: string }>, res) => {
  try {
    const order = await getClientOrderSubmissionOrder(req.user!.userId, String(req.params.id), getStoredClientOrderForSubmission);
    if (!order) return res.status(404).json(errorResponse('Заказ ещё обрабатывается', ErrorCodes.NOT_FOUND));
    return res.json(successResponse(order));
  } catch (error) { return handleError(res, error, 'Не удалось прочитать принятый заказ'); }
});

const validationMessage = (error: ZodError) => {
  const issue = error.issues[0];
  if (!issue) return 'Проверьте заполнение полей.';
  const field = issue.path.length ? `Поле «${issue.path.join('.')}»: ` : '';
  return `${field}${issue.message}`;
};

const handleError = (res: express.Response, err: unknown, fallbackMessage: string) => {
  if (err instanceof DraftBackupConflict) {
    return res.status(409).json(errorResponse(err.message, ErrorCodes.CONFLICT));
  }
  if (err instanceof OrderIntegrityError) {
    return res.status(err.status).json(errorResponse(err.message, ErrorCodes.CONFLICT, err.details));
  }
  if (err instanceof ClientOrdersError) {
    return res.status(err.status).json(errorResponse(err.message, err.code, err.details));
  }
  if (err instanceof ZodError) {
    return res.status(400).json(errorResponse(validationMessage(err), ErrorCodes.VALIDATION_ERROR));
  }
  console.error(fallbackMessage, err);
  return res.status(500).json(errorResponse(fallbackMessage, ErrorCodes.INTERNAL_ERROR));
};

const pagedMeta = (total: number, count: number, limit: number, offset: number, hasMore?: boolean) => ({
  total,
  count,
  limit,
  offset,
  ...(typeof hasMore === 'boolean' ? { hasMore } : {}),
});

router.get('/', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const rawQuery = req.query as Record<string, unknown>;
  const parsed = clientOrdersListQuerySchema.safeParse({
    ...rawQuery,
    statuses: rawQuery.statuses ?? rawQuery['statuses[]'],
  });
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await listClientOrders(parsed.data, req.user!.userId);
    return res.json(
      successResponse(
        { items: result.items },
        'Список заказов клиентов',
        {
          ...pagedMeta(result.total, result.items.length, result.limit, result.offset, result.hasMore),
          statusCounts: result.statusCounts,
          liveSource: result.liveSource,
        }
      )
    );
  } catch (err) {
    return handleError(res, err, 'Ошибка получения списка заказов клиентов');
  }
});

router.get('/today-summary', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  try {
    const forceValue = (req.query as Record<string, unknown>).force;
    const forceRefresh = forceValue === '1' || forceValue === 'true';
    const result = await getClientOrdersTodaySummary(req.user!.userId, { forceRefresh });
    return res.json(successResponse(result, 'Дневная статистика заказов клиентов'));
  } catch (err) {
    return handleError(res, err, 'Ошибка получения дневной статистики заказов клиентов');
  }
});

router.get('/settings', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  try {
    const result = await getClientOrderSettings(req.user!.userId);
    return res.json(successResponse(result, 'Настройки заказов клиентов'));
  } catch (err) {
    return handleError(res, err, 'Ошибка получения настроек заказов клиентов');
  }
});

router.put('/settings', authorizePermissions(['manage_client_orders']), async (req: AuthRequest, res) => {
  const parsed = clientOrderSettingsUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await updateClientOrderSettings(req.user!.userId, parsed.data);
    return res.json(successResponse(result, 'Настройки заказов клиентов обновлены'));
  } catch (err) {
    return handleError(res, err, 'Ошибка обновления настроек заказов клиентов');
  }
});

router.get('/defaults', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const parsed = clientOrderDefaultsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await getClientOrderDefaults(req.user!.userId, parsed.data);
    return res.json(successResponse(result, 'Подсказки по умолчанию для заказа клиента'));
  } catch (err) {
    return handleError(res, err, 'Ошибка получения подсказок по умолчанию для заказа клиента');
  }
});

router.get('/reference-data', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const parsed = clientOrdersReferenceDataQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await getClientOrdersReferenceData(parsed.data);
    return res.json(successResponse(result, 'Справочники для заказов клиентов'));
  } catch (err) {
    return handleError(res, err, 'Ошибка получения справочников заказов клиентов');
  }
});

router.get('/reference-details/:kind/:guid', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const parsed = clientOrderReferenceDetailsParamsSchema.safeParse(req.params);
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await getClientOrderReferenceDetails(parsed.data);
    return res.json(successResponse(result, 'Карточка реквизита заказа клиента'));
  } catch (err) {
    return handleError(res, err, 'Ошибка получения карточки реквизита заказа клиента');
  }
});

router.get('/counterparties', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const parsed = clientOrdersCounterpartiesQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await getClientOrdersCounterparties(parsed.data, req.user!.userId);
    return res.json(
      successResponse(
        { items: result.items },
        'Контрагенты для заказов клиентов',
        pagedMeta(result.total, result.items.length, result.limit, result.offset)
      )
    );
  } catch (err) {
    return handleError(res, err, 'Ошибка получения контрагентов для заказов клиентов');
  }
});

router.get('/agreements', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const parsed = clientOrdersAgreementsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await getClientOrdersAgreements(parsed.data);
    return res.json(
      successResponse(
        { items: result.items },
        'Соглашения для заказов клиентов',
        pagedMeta(result.total, result.items.length, result.limit, result.offset)
      )
    );
  } catch (err) {
    return handleError(res, err, 'Ошибка получения соглашений для заказов клиентов');
  }
});

router.get('/contracts', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const parsed = clientOrdersContractsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await getClientOrdersContracts(parsed.data);
    return res.json(
      successResponse(
        { items: result.items },
        'Договоры для заказов клиентов',
        pagedMeta(result.total, result.items.length, result.limit, result.offset)
      )
    );
  } catch (err) {
    return handleError(res, err, 'Ошибка получения договоров для заказов клиентов');
  }
});

router.get('/warehouses', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const parsed = clientOrdersWarehousesQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await getClientOrdersWarehouses(parsed.data);
    return res.json(
      successResponse(
        { items: result.items },
        'Склады для заказов клиентов',
        pagedMeta(result.total, result.items.length, result.limit, result.offset)
      )
    );
  } catch (err) {
    return handleError(res, err, 'Ошибка получения складов для заказов клиентов');
  }
});

router.get('/delivery-addresses', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const parsed = clientOrdersDeliveryAddressesQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await getClientOrdersDeliveryAddresses(parsed.data);
    return res.json(
      successResponse(
        { items: result.items },
        'Адреса доставки для заказов клиентов',
        pagedMeta(result.total, result.items.length, result.limit, result.offset)
      )
    );
  } catch (err) {
    return handleError(res, err, 'Ошибка получения адресов доставки для заказов клиентов');
  }
});

router.get('/price-types', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const parsed = clientOrdersPriceTypesQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await getClientOrdersPriceTypes(parsed.data);
    return res.json(
      successResponse(
        { items: result.items },
        'Типы цен для заказов клиентов',
        pagedMeta(result.total, result.items.length, result.limit, result.offset)
      )
    );
  } catch (err) {
    return handleError(res, err, 'Ошибка получения типов цен для заказов клиентов');
  }
});

router.get('/purchase-history', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const parsed = purchaseHistoryQuerySchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  try {
    return res.json(successResponse(await getCustomerPurchaseHistory(parsed.data, req.user!.userId), 'История покупок'));
  } catch {
    // Upstream validation is not a client input error and must not become an
    // apparently valid empty history on older 1C extensions.
    return res.status(503).json(errorResponse('История покупок временно недоступна', ErrorCodes.INTERNAL_ERROR));
  }
});

router.get('/products', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const parsed = clientOrdersProductsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await getClientOrdersProducts(parsed.data, req.user!.userId);
    return res.json(
      successResponse(
        { items: result.items },
        'Номенклатура для заказа клиента',
        pagedMeta(result.total, result.items.length, result.limit, result.offset)
      )
    );
  } catch (err) {
    return handleError(res, err, 'Ошибка получения номенклатуры для заказа клиента');
  }
});

router.post('/products/batch', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const parsed = clientOrdersBatchProductsSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const items = await getClientOrdersProductsByGuids(parsed.data, req.user!.userId);
    return res.json(successResponse({ items }, 'Данные номенклатуры для заказа клиента'));
  } catch (err) {
    return handleError(res, err, 'Ошибка получения данных номенклатуры для заказа клиента');
  }
});

router.get('/product-images/status', authorizePermissions(['manage_client_orders']), async (_req: AuthRequest, res) => {
  try {
    const result = await getClientOrderProductImagesStatus();
    return res.json(successResponse(result, 'Статус синхронизации фотографий номенклатуры'));
  } catch (err) {
    return handleError(res, err, 'Ошибка получения статуса фотографий номенклатуры');
  }
});

router.post('/product-images/sync', authorizePermissions(['manage_client_orders']), async (req: AuthRequest, res) => {
  const parsed = clientOrderProductImagesSyncSchema.safeParse({ ...req.query, ...req.body });
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await syncClientOrderProductImages(parsed.data);
    return res.json(successResponse(result, 'Синхронизация фотографий номенклатуры выполнена'));
  } catch (err) {
    return handleError(res, err, 'Ошибка синхронизации фотографий номенклатуры');
  }
});

router.post('/product-images/sync/:productGuid', authorizePermissions(['manage_client_orders']), async (req: AuthRequest, res) => {
  const productGuid = (req.params as { productGuid?: string }).productGuid;
  const parsed = clientOrderProductImagesSyncSchema.safeParse({ ...req.query, ...req.body, productGuid });
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await syncClientOrderProductImages(parsed.data);
    return res.json(successResponse(result, 'Синхронизация фотографий номенклатуры выполнена'));
  } catch (err) {
    return handleError(res, err, 'Ошибка синхронизации фотографий номенклатуры');
  }
});

router.post('/product-images/cleanup', authorizePermissions(['manage_client_orders']), async (req: AuthRequest, res) => {
  const parsed = clientOrderProductImagesCleanupSchema.safeParse({ ...req.query, ...req.body });
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await cleanupClientOrderProductImages(parsed.data.retentionDays);
    return res.json(successResponse(result, 'Очистка старых фотографий номенклатуры выполнена'));
  } catch (err) {
    return handleError(res, err, 'Ошибка очистки старых фотографий номенклатуры');
  }
});

router.get('/offline/manifest', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  try {
    const result = await getOfflineManifest(req.user!.userId);
    return res.json(successResponse(result, 'Версии офлайн-данных'));
  } catch (err) {
    return handleError(res, err, 'Ошибка получения версий офлайн-данных');
  }
});

router.get('/offline/:entity/snapshot', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const params = offlineDatasetParamsSchema.safeParse(req.params);
  const query = offlineSnapshotQuerySchema.safeParse(req.query);
  if (!params.success) {
    return res.status(400).json(errorResponse(validationMessage(params.error), ErrorCodes.VALIDATION_ERROR));
  }
  if (!query.success) {
    return res.status(400).json(errorResponse(validationMessage(query.error), ErrorCodes.VALIDATION_ERROR));
  }
  try {
    const result = await getOfflineSnapshot(req.user!.userId, params.data.entity, query.data);
    return res.json(successResponse(result, 'Снимок офлайн-данных'));
  } catch (err) {
    return handleError(res, err, 'Ошибка получения снимка офлайн-данных');
  }
});

router.get('/offline/:entity/changes', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const params = offlineDatasetParamsSchema.safeParse(req.params);
  const query = offlineChangesQuerySchema.safeParse(req.query);
  if (!params.success) {
    return res.status(400).json(errorResponse(validationMessage(params.error), ErrorCodes.VALIDATION_ERROR));
  }
  if (!query.success) {
    return res.status(400).json(errorResponse(validationMessage(query.error), ErrorCodes.VALIDATION_ERROR));
  }
  try {
    const result = await getOfflineChanges(req.user!.userId, params.data.entity, {
      ...query.data,
      afterRevision: BigInt(query.data.afterRevision),
    });
    return res.json(successResponse(result, 'Изменения офлайн-данных'));
  } catch (err) {
    return handleError(res, err, 'Ошибка получения изменений офлайн-данных');
  }
});

router.get('/by-client-id/:clientOrderId', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const params = clientOrderIdParamsSchema.safeParse(req.params);
  if (!params.success) {
    return res.status(400).json(errorResponse(validationMessage(params.error), ErrorCodes.VALIDATION_ERROR));
  }
  try {
    const result = await getClientOrderByClientId(req.user!.userId, params.data.clientOrderId);
    return res.json(successResponse(result, 'Заказ клиента найден'));
  } catch (err) {
    return handleError(res, err, 'Ошибка сверки заказа клиента');
  }
});

router.post('/invoice-statuses', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const parsed = clientOrderInvoiceStatusesSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }
  try {
    const result = await listClientOrderInvoiceStatuses(parsed.data.identifiers, req.user!.userId);
    return res.json(successResponse(result, 'Статусы счетов заказов клиентов'));
  } catch (err) {
    return handleError(res, err, 'Ошибка получения статусов счетов заказов клиентов');
  }
});

router.get('/:guid/invoices', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const params = orderGuidParamsSchema.safeParse(req.params);
  if (!params.success) {
    return res.status(400).json(errorResponse(validationMessage(params.error), ErrorCodes.VALIDATION_ERROR));
  }
  try {
    const result = await listClientOrderInvoices(params.data.guid, req.user!.userId);
    return res.json(successResponse(result, 'Счета заказа клиента'));
  } catch (err) {
    return handleError(res, err, 'Ошибка получения счетов заказа клиента');
  }
});

router.post('/:guid/invoices/request', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const params = orderGuidParamsSchema.safeParse(req.params);
  if (!params.success) {
    return res.status(400).json(errorResponse(validationMessage(params.error), ErrorCodes.VALIDATION_ERROR));
  }
  try {
    const result = await requestClientOrderInvoice(params.data.guid, req.user!.userId);
    return res.status(202).json(successResponse(result, result.message));
  } catch (err) {
    return handleError(res, err, 'Ошибка запроса счёта заказа клиента');
  }
});

router.get('/:guid/invoices/:invoiceId/download', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const params = orderInvoiceParamsSchema.safeParse(req.params);
  if (!params.success) {
    return res.status(400).json(errorResponse(validationMessage(params.error), ErrorCodes.VALIDATION_ERROR));
  }
  try {
    const file = await downloadClientOrderInvoice(params.data.guid, params.data.invoiceId, req.user!.userId);
    const asciiFallback = file.fileName.replace(/[^\x20-\x7E]+/g, '_').replace(/["\\]/g, '_');
    res.setHeader('Content-Type', file.contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(file.fileName)}`
    );
    res.setHeader('Content-Length', String(file.body.length));
    return res.send(file.body);
  } catch (err) {
    return handleError(res, err, 'Ошибка скачивания счёта заказа клиента');
  }
});

router.get('/:guid', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  const parsed = orderGuidParamsSchema.safeParse(req.params);
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }

  const controller = new AbortController();
  const onClose = () => { if (!res.writableEnded) controller.abort(); };
  res.on('close', onClose);
  try {
    // A qualified link reads its exact personal base. The ordinary application
    // route below retains its existing manager-scoped behavior.
    const baseKey = (req.query as Record<string, unknown>).baseKey;
    if (baseKey !== undefined) {
      res.set('Cache-Control', 'private, no-store');
      if (typeof baseKey !== 'string' || !/^[a-z0-9-]{1,48}$/.test(baseKey)) {
        return res.status(400).json(errorResponse('Некорректная база ссылки на заказ.', ErrorCodes.VALIDATION_ERROR));
      }
      const result = await getLinkedClientOrder(req.user!.userId, baseKey, parsed.data.guid, controller.signal);
      return res.json(successResponse(result, 'Карточка заказа клиента'));
    }
    const result = await getClientOrderByGuid(parsed.data.guid, req.user!.userId);
    return res.json(successResponse(result, 'Карточка заказа клиента'));
  } catch (err) {
    if (controller.signal.aborted || res.destroyed) return;
    if (err instanceof OnecPersonalError || err instanceof EntityResolveError) {
      const connect = ['ONEC_AUTH_REQUIRED', 'ONEC_CREDENTIALS_INVALID', 'ONEC_ACCESS_DENIED'].includes(err.code);
      return res.status(connect ? 422 : err.status).json({ ok: false, error: { code: err.code },
        message: connect ? 'Подключите свою учётную запись 1С, чтобы открыть заказ.' : err.status === 404 ? 'Заказ не найден или больше недоступен.' : 'Не удалось прочитать заказ из указанной базы 1С.',
        ...(connect ? { action: connectionAction(String((req.query as Record<string, unknown>).baseKey)) } : {}) });
    }
    return handleError(res, err, 'Ошибка получения карточки заказа клиента');
  } finally { res.off('close', onClose); }
});

router.get('/:guid/export-debug', authorizePermissions(['manage_client_orders']), async (req: AuthRequest, res) => {
  const parsed = orderGuidParamsSchema.safeParse(req.params);
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await getClientOrderExportDebug(parsed.data.guid, req.user!.userId);
    return res.json(successResponse(result, 'Отладочная информация отправки заказа клиента'));
  } catch (err) {
    return handleError(res, err, 'Ошибка получения отладочной информации заказа клиента');
  }
});

router.post('/', authorizePermissions(['manage_client_orders']), async (req: AuthRequest, res) => {
  const parsed = clientOrderCreateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json(errorResponse(validationMessage(parsed.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await createClientOrder(req.user!.userId, parsed.data);
    return res.status(201).json(successResponse(result, 'Черновик заказа клиента создан'));
  } catch (err) {
    return handleError(res, err, 'Ошибка создания заказа клиента');
  }
});

// These endpoints never call 1C or the export worker, even when the form is incomplete.
router.put('/draft-backups/:clientOrderId', authorizePermissions(['manage_client_orders']), async (req: AuthRequest, res) => {
  try {
    const { clientOrderId } = clientOrderIdParamsSchema.parse(req.params);
    const body = draftBackupSchema.parse(req.body);
    return res.json(successResponse(await saveDraftBackup(req.user!.userId, clientOrderId, body), 'Черновик сохранён в API'));
  } catch (error) { return handleError(res, error, 'Не удалось сохранить резервную копию черновика'); }
});

router.get('/draft-backups/:clientOrderId', authorizePermissions(['view_client_orders']), async (req: AuthRequest, res) => {
  try {
    const { clientOrderId } = clientOrderIdParamsSchema.parse(req.params);
    const backup = await getDraftBackup(req.user!.userId, clientOrderId);
    if (!backup) return res.status(404).json(errorResponse('Черновик не найден', ErrorCodes.NOT_FOUND));
    return res.json(successResponse(backup, 'Резервная копия черновика'));
  } catch (error) { return handleError(res, error, 'Не удалось прочитать резервную копию черновика'); }
});

router.post('/by-client-id/:clientOrderId/review', authorizePermissions(['manage_client_orders']), async (req: AuthRequest, res) => {
  const params = clientOrderIdParamsSchema.safeParse(req.params);
  const body = clientOrderMutationSchema.safeParse(req.body);
  if (!params.success || !body.success) return res.status(400).json(errorResponse('Проверьте данные заказа для согласования', ErrorCodes.VALIDATION_ERROR));
  try { return res.json(successResponse(await previewClientOrderAmendment(req.user!.userId, params.data.clientOrderId, body.data))); }
  catch (error) { return handleError(res, error, 'Не удалось согласовать изменения. Локальная копия сохранена.'); }
});

router.put('/by-client-id/:clientOrderId', authorizePermissions(['manage_client_orders']), async (req: AuthRequest, res) => {
  const params = clientOrderIdParamsSchema.safeParse(req.params);
  const body = clientOrderMutationSchema.safeParse(req.body);
  if (!params.success) {
    return res.status(400).json(errorResponse(validationMessage(params.error), ErrorCodes.VALIDATION_ERROR));
  }
  if (!body.success) {
    return res.status(400).json(errorResponse(validationMessage(body.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await putClientOrderByClientId(
      req.user!.userId,
      params.data.clientOrderId,
      body.data
    );
    return res.json(successResponse(result, 'Заказ клиента сохранён'));
  } catch (err) {
    return handleError(res, err, 'Ошибка сохранения заказа клиента');
  }
});

router.patch('/:guid', authorizePermissions(['manage_client_orders']), async (req: AuthRequest, res) => {
  const params = orderGuidParamsSchema.safeParse(req.params);
  const body = clientOrderUpdateSchema.safeParse(req.body);
  if (!params.success) {
    return res.status(400).json(errorResponse(validationMessage(params.error), ErrorCodes.VALIDATION_ERROR));
  }
  if (!body.success) {
    return res.status(400).json(errorResponse(validationMessage(body.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await updateClientOrder(params.data.guid, req.user!.userId, body.data);
    return res.json(successResponse(result, 'Заказ клиента обновлен'));
  } catch (err) {
    return handleError(res, err, 'Ошибка обновления заказа клиента');
  }
});

router.delete('/:guid', authorizePermissions(['manage_client_orders']), async (req: AuthRequest, res) => {
  const params = orderGuidParamsSchema.safeParse(req.params);
  if (!params.success) {
    return res.status(400).json(errorResponse(validationMessage(params.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await deleteDraftClientOrder(params.data.guid, req.user!.userId);
    return res.json(successResponse(result, 'Черновик заказа клиента удален'));
  } catch (err) {
    return handleError(res, err, 'Ошибка удаления черновика заказа клиента');
  }
});

router.post('/:guid/submit', authorizePermissions(['manage_client_orders']), async (req: AuthRequest, res) => {
  const params = orderGuidParamsSchema.safeParse(req.params);
  const body = clientOrderSubmitSchema.safeParse(req.body);
  if (!params.success) {
    return res.status(400).json(errorResponse(validationMessage(params.error), ErrorCodes.VALIDATION_ERROR));
  }
  if (!body.success) {
    return res.status(400).json(errorResponse(validationMessage(body.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await submitClientOrder(params.data.guid, req.user!.userId, body.data);
    return res.json(successResponse(result, 'Заказ клиента отправлен в 1С'));
  } catch (err) {
    return handleError(res, err, 'Ошибка отправки заказа клиента в 1С');
  }
});

router.post('/:guid/unqueue', authorizePermissions(['manage_client_orders']), async (req: AuthRequest, res) => {
  const params = orderGuidParamsSchema.safeParse(req.params);
  const body = clientOrderUnqueueSchema.safeParse(req.body);
  if (!params.success) {
    return res.status(400).json(errorResponse(validationMessage(params.error), ErrorCodes.VALIDATION_ERROR));
  }
  if (!body.success) {
    return res.status(400).json(errorResponse(validationMessage(body.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await unqueueClientOrder(params.data.guid, req.user!.userId, body.data);
    return res.json(successResponse(result, 'Заказ клиента снят с очереди'));
  } catch (err) {
    return handleError(res, err, 'Ошибка снятия заказа клиента с очереди');
  }
});

router.post('/:guid/retry-export', authorizePermissions(['manage_client_orders']), async (req: AuthRequest, res) => {
  const params = orderGuidParamsSchema.safeParse(req.params);
  const body = clientOrderUnqueueSchema.safeParse(req.body);
  if (!params.success) {
    return res.status(400).json(errorResponse(validationMessage(params.error), ErrorCodes.VALIDATION_ERROR));
  }
  if (!body.success) {
    return res.status(400).json(errorResponse(validationMessage(body.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await retryClientOrderExport(params.data.guid, req.user!.userId, body.data);
    return res.json(successResponse(result, 'Заказ клиента повторно поставлен в очередь'));
  } catch (err) {
    return handleError(res, err, 'Ошибка повторной постановки заказа клиента в очередь');
  }
});

router.post('/:guid/copy', authorizePermissions(['manage_client_orders']), async (req: AuthRequest, res) => {
  const params = orderGuidParamsSchema.safeParse(req.params);
  const body = clientOrderCopySchema.safeParse(req.body);
  if (!params.success) {
    return res.status(400).json(errorResponse(validationMessage(params.error), ErrorCodes.VALIDATION_ERROR));
  }
  if (!body.success) {
    return res.status(400).json(errorResponse(validationMessage(body.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await copyClientOrder(params.data.guid, req.user!.userId, body.data);
    return res.status(201).json(successResponse(result, 'Копия заказа клиента создана'));
  } catch (err) {
    return handleError(res, err, 'Ошибка копирования заказа клиента');
  }
});

router.post('/:guid/restore', authorizePermissions(['manage_client_orders']), async (req: AuthRequest, res) => {
  const params = orderGuidParamsSchema.safeParse(req.params);
  const body = clientOrderRestoreSchema.safeParse(req.body);
  if (!params.success) {
    return res.status(400).json(errorResponse(validationMessage(params.error), ErrorCodes.VALIDATION_ERROR));
  }
  if (!body.success) {
    return res.status(400).json(errorResponse(validationMessage(body.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await restoreClientOrder(params.data.guid, req.user!.userId, body.data);
    return res.json(successResponse(result, 'Заказ клиента восстановлен'));
  } catch (err) {
    return handleError(res, err, 'Ошибка восстановления заказа клиента');
  }
});

router.post('/:guid/cancel', authorizePermissions(['manage_client_orders']), async (req: AuthRequest, res) => {
  const params = orderGuidParamsSchema.safeParse(req.params);
  const body = clientOrderCancelSchema.safeParse(req.body);
  if (!params.success) {
    return res.status(400).json(errorResponse(validationMessage(params.error), ErrorCodes.VALIDATION_ERROR));
  }
  if (!body.success) {
    return res.status(400).json(errorResponse(validationMessage(body.error), ErrorCodes.VALIDATION_ERROR));
  }

  try {
    const result = await cancelClientOrder(params.data.guid, req.user!.userId, body.data);
    return res.json(successResponse(result, 'Заказ клиента отменен'));
  } catch (err) {
    return handleError(res, err, 'Ошибка отмены заказа клиента');
  }
});

export default router;

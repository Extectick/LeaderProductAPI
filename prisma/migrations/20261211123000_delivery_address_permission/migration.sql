INSERT INTO "Permission" ("name", "displayName", "description", "groupId")
VALUES (
  'manage_client_order_delivery_addresses',
  'Управление адресами доставки',
  'Разрешает добавлять, редактировать и удалять адреса доставки доступных контрагентов в 1С.',
  (SELECT "id" FROM "PermissionGroup" WHERE "key" = 'service_client_orders')
)
ON CONFLICT ("name") DO NOTHING;

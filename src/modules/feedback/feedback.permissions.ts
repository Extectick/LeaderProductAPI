import type { Prisma } from '@prisma/client';

export async function authorizedUsers(db: Prisma.TransactionClient, userId: number | null, managersOnly: boolean) {
  return db.$queryRaw<{ userId: number; canManage: boolean }[]>`
    WITH RECURSIVE eligible AS (
      SELECT u.id, u."roleId" FROM "User" u
      LEFT JOIN "EmployeeProfile" p ON p."userId" = u.id
      WHERE u."isActive" AND u."deletedAt" IS NULL
        AND u."profileStatus" <> 'BLOCKED'
        AND p.status IS DISTINCT FROM 'BLOCKED'
        AND (${userId}::int IS NULL OR u.id = ${userId}::int)
    ), assignments ("userId", "roleId") AS (
      (SELECT id, "roleId" FROM eligible UNION
       SELECT d."userId", d."roleId" FROM "DepartmentRole" d JOIN eligible u ON u.id = d."userId")
      UNION
      SELECT a."userId", r."parentRoleId"
      FROM assignments a JOIN "Role" r ON r.id = a."roleId"
      WHERE r."parentRoleId" IS NOT NULL
    ), managers AS (
      SELECT DISTINCT a."userId" FROM assignments a
      JOIN "RolePermissions" rp ON rp."roleId" = a."roleId"
      JOIN "Permission" p ON p.id = rp."permissionId" AND p.name = 'manage_feedback'
    )
    SELECT u.id AS "userId", (m."userId" IS NOT NULL) AS "canManage"
    FROM eligible u LEFT JOIN managers m ON m."userId" = u.id
    WHERE NOT ${managersOnly} OR m."userId" IS NOT NULL
  `;
}

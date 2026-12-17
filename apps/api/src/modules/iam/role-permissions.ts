import { DEFAULT_ROLE_PERMISSIONS, type RoleCode } from '@skillforge/shared';
import type { ActorRole } from '../../common/actor';
import type { DB } from '../../db/database';

/** A user's current roles and permissions, read from the roles table (falls back to the role defaults). */
export async function loadRolesAndPermissions(
  db: DB,
  userId: string,
  tenantId: string,
): Promise<{ roles: ActorRole[]; permissions: string[] }> {
  const rows = await db
    .selectFrom('user_roles as ur')
    .innerJoin('roles as r', 'r.id', 'ur.role_id')
    .select(['r.code', 'r.permissions', 'ur.scope_type', 'ur.scope_id'])
    .where('ur.user_id', '=', userId)
    .where('r.tenant_id', '=', tenantId)
    .execute();
  const perms = new Set<string>();
  for (const r of rows) {
    const list = Array.isArray(r.permissions) ? r.permissions : (DEFAULT_ROLE_PERMISSIONS[r.code as RoleCode] ?? []);
    list.forEach((p) => perms.add(p));
  }
  return {
    roles: rows.map((r) => ({ code: r.code as RoleCode, scopeType: r.scope_type, scopeId: r.scope_id })),
    permissions: [...perms].sort(),
  };
}

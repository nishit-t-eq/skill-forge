import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { TENANT_WIDE_ROLES } from '@skillforge/shared';
import type { Actor } from '../../common/actor';
import { AppError } from '../../common/errors';
import { DB } from '../../db/database';

export type Visibility = { all: true } | { all: false; userIds: string[] };

/**
 * Row-level access (ADR-004, spec 8.2): tenant-wide roles see everyone in the tenant,
 * department-scoped roles see their department subtree, managers see direct reports,
 * everyone sees themselves.
 */
@Injectable()
export class ScopeService {
  constructor(@Inject(DB) private readonly db: DB) {}

  async visibility(actor: Actor): Promise<Visibility> {
    if (actor.roles.some((r) => r.scopeType === 'TENANT' && TENANT_WIDE_ROLES.includes(r.code))) {
      return { all: true };
    }
    const ids = new Set<string>([actor.userId]);

    if (actor.roles.some((r) => r.code === 'MANAGER')) {
      const reports = await this.db
        .selectFrom('users')
        .select('id')
        .where('tenant_id', '=', actor.tenantId)
        .where('manager_id', '=', actor.userId)
        .where('deleted_at', 'is', null)
        .execute();
      reports.forEach((r) => ids.add(r.id));
    }

    const deptScopes = actor.roles.filter((r) => r.scopeType === 'DEPARTMENT' && r.scopeId).map((r) => r.scopeId!);
    if (deptScopes.length > 0) {
      const rows = await sql<{ id: string }>`
        WITH RECURSIVE subtree AS (
          SELECT id FROM departments WHERE tenant_id = ${actor.tenantId} AND id IN (${sql.join(deptScopes)})
          UNION ALL
          SELECT d.id FROM departments d JOIN subtree s ON d.parent_id = s.id WHERE d.tenant_id = ${actor.tenantId}
        )
        SELECT u.id FROM users u JOIN subtree s ON u.department_id = s.id
        WHERE u.tenant_id = ${actor.tenantId} AND u.deleted_at IS NULL`.execute(this.db);
      rows.rows.forEach((r) => ids.add(r.id));
    }
    return { all: false, userIds: [...ids] };
  }

  /** True when the actor holds one of the given roles with tenant-wide scope. */
  hasTenantScope(actor: Actor, roles: readonly string[] = TENANT_WIDE_ROLES): boolean {
    return actor.roles.some((r) => r.scopeType === 'TENANT' && roles.includes(r.code));
  }

  async canActOnUser(actor: Actor, targetUserId: string): Promise<boolean> {
    const v = await this.visibility(actor);
    return v.all || v.userIds.includes(targetUserId);
  }

  async assertCanActOnUser(actor: Actor, targetUserId: string): Promise<void> {
    if (!(await this.canActOnUser(actor, targetUserId))) {
      throw AppError.forbidden('You can only act on members of your own team.');
    }
  }
}

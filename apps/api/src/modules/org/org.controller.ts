import { Controller, Get, Inject, Query } from '@nestjs/common';
import { z } from 'zod';
import type { Actor } from '../../common/actor';
import { CurrentActor, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { DB } from '../../db/database';
import { WorkPatternService } from '../calendar/work-pattern.service';
import { passwordStatusOf } from '../iam/password.service';
import { ScopeService } from '../iam/scope.service';
import { todayUtc } from '../matrix/matrix.service';

const listUsersQuery = z.object({
  q: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

@Controller()
export class OrgController {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly scope: ScopeService,
    private readonly patterns: WorkPatternService,
  ) {}

  @RequirePermission('user:read')
  @Get('users')
  async listUsers(@CurrentActor() actor: Actor, @Query() query: unknown) {
    const { q, limit } = parse(listUsersQuery, query);
    const visibility = await this.scope.visibility(actor);
    if (!visibility.all && visibility.userIds.length === 0) return [];
    let qb = this.db
      .selectFrom('users as u')
      .leftJoin('users as m', 'm.id', 'u.manager_id')
      .leftJoin('departments as d', 'd.id', 'u.department_id')
      .select([
        'u.id',
        'u.email',
        'u.full_name as fullName',
        'u.job_title as jobTitle',
        'u.tech_stack as techStack',
        'u.resource_model as resourceModel',
        'u.status',
        'm.full_name as managerName',
        'd.name as department',
        'u.password_hash',
        'u.password_temporary',
        'u.password_expires_at',
        'u.locked_until',
      ])
      .where('u.tenant_id', '=', actor.tenantId)
      .where('u.deleted_at', 'is', null)
      .orderBy('u.full_name')
      .limit(limit);
    if (!visibility.all) qb = qb.where('u.id', 'in', visibility.userIds);
    if (q) qb = qb.where((eb) => eb.or([eb('u.full_name', 'like', `%${q}%`), eb('u.email', 'like', `%${q}%`)]));
    const users = await qb.execute();
    // Working hours in force today, Monday to Friday (ADR-009).
    const weeks = await this.patterns.weeksOn(actor.tenantId, users.map((u) => u.id), todayUtc());
    // Password sign-in state (ADR-015), only for people who can act on it; never the hash.
    const canManage = actor.permissions.includes('user:manage');
    return users.map(({ password_hash, password_temporary, password_expires_at, locked_until, ...u }) => ({
      ...u,
      workHours: weeks.get(u.id)!,
      ...(canManage ? { passwordStatus: passwordStatusOf({ password_hash, password_temporary, password_expires_at, locked_until }) } : {}),
    }));
  }

  @RequirePermission('department:read')
  @Get('departments')
  listDepartments(@CurrentActor() actor: Actor) {
    return this.db
      .selectFrom('departments')
      .select(['id', 'name', 'parent_id as parentId'])
      .where('tenant_id', '=', actor.tenantId)
      .where('deleted_at', 'is', null)
      .orderBy('name')
      .execute();
  }
}

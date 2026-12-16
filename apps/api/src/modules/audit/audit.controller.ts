import { Controller, Get, Inject, Query } from '@nestjs/common';
import { auditQuerySchema, type AuditLogPage } from '@skillforge/shared';
import type { Actor } from '../../common/actor';
import { CurrentActor, RequirePermission } from '../../common/decorators';
import { AppError } from '../../common/errors';
import { parse } from '../../common/zod';
import { DB } from '../../db/database';
import { ScopeService } from '../iam/scope.service';

@Controller('audit-logs')
export class AuditController {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly scope: ScopeService,
  ) {}

  /** Newest first, keyset paging with `before` (ADR-014). Entries cannot be changed through the app. */
  @RequirePermission('audit:read')
  @Get()
  async list(@CurrentActor() actor: Actor, @Query() raw: unknown): Promise<AuditLogPage> {
    // The audit log is tenant-wide (IPs, all actors): department-scoped roles may not read it.
    if (!this.scope.hasTenantScope(actor)) throw AppError.forbidden('Reading the audit log needs tenant-wide access.');
    const q = parse(auditQuerySchema, raw);
    let qb = this.db
      .selectFrom('audit_logs as a')
      .leftJoin('users as u', 'u.id', 'a.actor_id')
      .select([
        'a.id',
        'a.created_at',
        'a.actor_id',
        'a.actor_email',
        'u.full_name',
        'a.action',
        'a.resource_type',
        'a.resource_id',
        'a.ip_address',
        'a.user_agent',
        'a.details',
      ])
      .where('a.tenant_id', '=', actor.tenantId)
      .orderBy('a.id', 'desc')
      .limit(q.limit + 1);
    if (q.actorId) qb = qb.where('a.actor_id', '=', q.actorId);
    if (q.action) qb = qb.where('a.action', 'like', `${q.action.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    if (q.resourceType) qb = qb.where('a.resource_type', '=', q.resourceType);
    if (q.resourceId) qb = qb.where('a.resource_id', '=', q.resourceId);
    if (q.from) qb = qb.where('a.created_at', '>=', new Date(`${q.from}T00:00:00Z`));
    if (q.to) qb = qb.where('a.created_at', '<', new Date(new Date(`${q.to}T00:00:00Z`).getTime() + 86_400_000));
    if (q.before) qb = qb.where('a.id', '<', q.before);
    const rows = await qb.execute();
    const page = rows.slice(0, q.limit);
    return {
      entries: page.map((r) => ({
        id: Number(r.id),
        createdAt: new Date(r.created_at).toISOString(),
        actor: { id: r.actor_id, email: r.actor_email, fullName: r.full_name ?? null },
        action: r.action,
        resourceType: r.resource_type,
        resourceId: r.resource_id,
        ipAddress: r.ip_address,
        userAgent: r.user_agent,
        details: r.details,
      })),
      nextBefore: rows.length > q.limit ? Number(page[page.length - 1]!.id) : null,
    };
  }
}

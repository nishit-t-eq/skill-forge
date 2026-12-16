import { Controller, Get, Inject, Query } from '@nestjs/common';
import { z } from 'zod';
import type { Actor } from '../../common/actor';
import { CurrentActor, RequirePermission } from '../../common/decorators';
import { AppError } from '../../common/errors';
import { parse } from '../../common/zod';
import { ScopeService } from '../iam/scope.service';
import { DB } from '../../db/database';

const query = z.object({
  action: z.string().max(100).optional(),
  beforeId: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

@Controller('audit-logs')
export class AuditController {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly scope: ScopeService,
  ) {}

  /** Newest first, keyset pagination with `beforeId`. */
  @RequirePermission('audit:read')
  @Get()
  async list(@CurrentActor() actor: Actor, @Query() raw: unknown) {
    // The audit log is tenant-wide (IPs, all actors): department-scoped roles may not read it.
    if (!this.scope.hasTenantScope(actor)) throw AppError.forbidden('Reading the audit log needs tenant-wide access.');
    const { action, beforeId, limit } = parse(query, raw);
    let qb = this.db
      .selectFrom('audit_logs')
      .selectAll()
      .where('tenant_id', '=', actor.tenantId)
      .orderBy('id', 'desc')
      .limit(limit);
    if (action) qb = qb.where('action', '=', action);
    if (beforeId) qb = qb.where('id', '<', beforeId);
    const items = await qb.execute();
    return { items, nextBeforeId: items.length === limit ? items[items.length - 1]?.id ?? null : null };
  }
}

import type { Kysely } from 'kysely';
import type { Database } from '../../db/types';

export interface AuditLogFilters {
  actorId?: string;
  action?: string;
  resourceType?: string;
  resourceId?: string;
  from?: string;
  to?: string;
}

/**
 * The audit log filtered the way the Audit Log page filters it (ADR-014), newest first. Shared by the
 * page and the Audit log export (ADR-019), so both list the same entries.
 */
export function auditLogQuery(db: Kysely<Database>, tenantId: string, f: AuditLogFilters) {
  let qb = db
    .selectFrom('audit_logs as a')
    .leftJoin('users as u', 'u.id', 'a.actor_id')
    .where('a.tenant_id', '=', tenantId);
  if (f.actorId) qb = qb.where('a.actor_id', '=', f.actorId);
  if (f.action) qb = qb.where('a.action', 'like', `${f.action.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  if (f.resourceType) qb = qb.where('a.resource_type', '=', f.resourceType);
  if (f.resourceId) qb = qb.where('a.resource_id', '=', f.resourceId);
  if (f.from) qb = qb.where('a.created_at', '>=', new Date(`${f.from}T00:00:00Z`));
  if (f.to) qb = qb.where('a.created_at', '<', new Date(new Date(`${f.to}T00:00:00Z`).getTime() + 86_400_000));
  return qb;
}

export const AUDIT_LOG_COLUMNS = [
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
] as const;

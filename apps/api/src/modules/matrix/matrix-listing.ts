import { sql, type RawBuilder, type SqlBool } from 'kysely';

/**
 * Who is on the matrix for the given working days (ADR-035), for a query with `users as u`: everyone with a resource
 * model, and UNASSIGNED people who have a project booking (tentative ones too) or planned training on one of the days.
 * Part of the people query itself, so it adds no query. The scope and ACTIVE rules stay with the caller.
 *
 * Not correlated on purpose: each list is read once through its (tenant, date, user) index. As EXISTS per person, the
 * blocks table was scanned once for every UNASSIGNED person.
 */
export function listedOnMatrix(tenantId: string, days: readonly string[]): RawBuilder<SqlBool> {
  if (days.length === 0) return sql<SqlBool>`u.resource_model <> 'UNASSIGNED'`;
  const dates = sql.join(days);
  return sql<SqlBool>`(u.resource_model <> 'UNASSIGNED'
    OR u.id IN (SELECT ra.user_id FROM resource_allocations ra
      WHERE ra.tenant_id = ${tenantId} AND ra.allocation_date IN (${dates}))
    OR u.id IN (SELECT lb.user_id FROM learning_schedule_blocks lb
      WHERE lb.tenant_id = ${tenantId} AND lb.status <> 'SKIPPED' AND lb.schedule_date IN (${dates})))`;
}

import { PERSON_LEFT_REASON } from '@skillforge/shared';
import { clock } from '../../common/clock';
import type { UowContext } from '../../common/unit-of-work';
import { cancelAssignmentInTx } from '../delivery/assignment-actions.service';

export interface OffboardOptions {
  tenantId: string;
  userId: string;
  /** Who deactivated the person; null for the system (the nightly directory sync). */
  actorUserId: string | null;
  /** Extra audit details, for example the directory sync run and its reason. */
  auditDetails?: Record<string, unknown>;
}

export interface OffboardOutcome {
  statusBefore: 'ACTIVE' | 'SUSPENDED' | 'OFFBOARDED';
  cancelledAssignmentIds: string[];
  movedReportIds: string[];
  newManager: { id: string; fullName: string } | null;
}

/**
 * Deactivates a leaver inside the caller's transaction (ADR-030): status OFFBOARDED, open assignments
 * cancelled with the reason "Person left" (through the Assignments page's cancel step), direct
 * reports moved to the leaver's own manager (or to no manager when that manager is not active), one
 * `user.offboard` audit entry and one `user.offboarded` event. Certificates, results, attempts and the
 * audit history are kept.
 *
 * Sessions are not touched here: the caller signs the person out everywhere after the commit
 * (`RefreshStore.revokeAllForUser`). Session renewal also refuses anyone who is not active.
 */
export async function offboardInTransaction(ctx: UowContext, opts: OffboardOptions): Promise<OffboardOutcome> {
  const { tx } = ctx;
  const person = await tx
    .selectFrom('users')
    .select(['id', 'full_name', 'status', 'manager_id'])
    .where('id', '=', opts.userId)
    .where('tenant_id', '=', opts.tenantId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  const now = clock.now();

  await tx.updateTable('users').set({ status: 'OFFBOARDED', offboarded_at: now }).where('id', '=', person.id).execute();

  // Each open assignment is cancelled the same way as Cancel on the Assignments page (ADR-030 item 3):
  // planned training from today is taken off the calendar, unfinished courses are closed, and each gets
  // its own assignment.cancel audit entry and outbox event.
  const open = await tx
    .selectFrom('assignments')
    .select(['id', 'tenant_id', 'assignee_id', 'bundle_id', 'reason', 'priority', 'status', 'start_date', 'due_date', 'end_date', 'scheduled_hours_per_day'])
    .where('tenant_id', '=', opts.tenantId)
    .where('assignee_id', '=', person.id)
    .where('status', '=', 'ACTIVE')
    .where('deleted_at', 'is', null)
    .orderBy('id')
    .forUpdate()
    .execute();
  for (const a of open) await cancelAssignmentInTx(ctx, opts.actorUserId, a, PERSON_LEFT_REASON, null);
  const cancelledAssignmentIds = open.map((a) => a.id);

  // Direct reports move up one level, to an active manager only.
  let newManager: { id: string; fullName: string } | null = null;
  if (person.manager_id) {
    const m = await tx
      .selectFrom('users')
      .select(['id', 'full_name'])
      .where('id', '=', person.manager_id)
      .where('tenant_id', '=', opts.tenantId)
      .where('status', '=', 'ACTIVE')
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (m) newManager = { id: m.id, fullName: m.full_name };
  }
  const reports = await tx
    .selectFrom('users')
    .select('id')
    .where('tenant_id', '=', opts.tenantId)
    .where('manager_id', '=', person.id)
    .where('deleted_at', 'is', null)
    .forUpdate()
    .execute();
  const movedReportIds = reports.map((r) => r.id);
  if (movedReportIds.length > 0) {
    await tx.updateTable('users').set({ manager_id: newManager?.id ?? null }).where('id', 'in', movedReportIds).execute();
  }

  await ctx.audit({
    action: 'user.offboard',
    resourceType: 'user',
    resourceId: person.id,
    details: {
      ...opts.auditDetails,
      employeeName: person.full_name,
      statusBefore: person.status,
      statusAfter: 'OFFBOARDED',
      cancelledAssignments: cancelledAssignmentIds,
      cancelReason: PERSON_LEFT_REASON,
      movedReports: movedReportIds,
      reportsMovedTo: newManager?.id ?? null,
    },
  });
  await ctx.emit({ aggregateType: 'user', aggregateId: person.id, eventType: 'user.offboarded', payload: { userId: person.id } });
  return { statusBefore: person.status, cancelledAssignmentIds, movedReportIds, newManager };
}

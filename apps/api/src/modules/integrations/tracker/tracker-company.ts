import type { Kysely } from 'kysely';
import { AppError } from '../../../common/errors';
import type { Database } from '../../../db/types';

/**
 * The one company the tracker belongs to: the one whose primary domain is TRACKER_EMAIL_DOMAIN (security
 * review H3). Sync now, backfill, holiday adoption, every run, sign-in, the holiday screen and the matrix
 * banner all use this check, so a second company on the same installation never sees or receives tracker data.
 */
export async function isTrackerCompany(db: Kysely<Database>, emailDomain: string, tenantId: string): Promise<boolean> {
  const t = await db.selectFrom('tenants').select('primary_domain').where('id', '=', tenantId).executeTakeFirst();
  return Boolean(t && t.primary_domain.toLowerCase() === emailDomain.toLowerCase());
}

/** Why the tracker no longer lets this person in (ADR-034), or null. */
export type TrackerAccessDenial = 'TRACKER_INACTIVE' | 'TRACKER_PERSON_CHANGED';

/**
 * Applies while tracker sign-in is on (or on but incomplete) for the tracker's company. Local accounts, marked by
 * a Super Admin, are outside the tracker: they sign in with their SkillForge password and keep their sessions
 * whatever the tracker says (security review H1; ADR-034 item 3).
 */
export function trackerAccessDenial(user: {
  local_sign_in: number;
  tracker_inactive_since: Date | null;
  tracker_person_pending_id: number | null;
}): TrackerAccessDenial | null {
  if (user.local_sign_in) return null;
  if (user.tracker_inactive_since) return 'TRACKER_INACTIVE';
  if (user.tracker_person_pending_id !== null) return 'TRACKER_PERSON_CHANGED';
  return null;
}

/**
 * Refuses to take away the last active local-account Super Admin (security review I4): unmarking them,
 * removing their Super Admin role or deactivating them. While tracker sign-in is on, that account is the way in
 * when the tracker refuses a Super Admin (for example its own per-email limit). The caller must hold the company
 * row lock (`SELECT … FOR UPDATE` on `tenants`), so two admins cannot each remove "the other" one at once.
 * Only applies once there is a local Super Admin.
 */
export async function assertNotLastLocalSuperAdmin(tx: Kysely<Database>, tenantId: string, userId: string): Promise<void> {
  const rows = await tx
    .selectFrom('users as u')
    .innerJoin('user_roles as ur', 'ur.user_id', 'u.id')
    .innerJoin('roles as r', 'r.id', 'ur.role_id')
    .select('u.id')
    .distinct()
    .where('u.tenant_id', '=', tenantId)
    .where('u.local_sign_in', '=', 1)
    .where('u.status', '=', 'ACTIVE')
    .where('u.deleted_at', 'is', null)
    .where('r.code', '=', 'SUPER_ADMIN')
    .where('ur.scope_type', '=', 'TENANT')
    .execute();
  if (rows.length === 1 && rows[0]!.id === userId) {
    throw AppError.unprocessable('LAST_LOCAL_SUPER_ADMIN', 'This is the only Super Admin with a local account. Mark another Super Admin as local first.');
  }
}

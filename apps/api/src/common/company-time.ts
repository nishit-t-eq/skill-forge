import { COMPANY_TIME_ZONE_DEFAULT, dateInZone, endOfDayInZone, isValidTimeZone, mondayOf, startOfDayInZone } from '@skillforge/shared';
import type { Kysely } from 'kysely';
import type { Database } from '../db/types';
import { clock } from './clock';

/**
 * Company dates (ADR-030 item 4). "Today", due dates, overdue, the matrix week, report ranges, retention
 * cut-offs and reminder emails are calendar dates in the company's time zone (`tenants.time_zone`,
 * default Asia/Kolkata). Timestamps are still stored and compared in UTC; only the conversion between an
 * instant and a business date goes through here.
 *
 * The zone is read from the database and kept for {@link ZONE_CACHE_MS} per company, so a change in
 * Settings reaches other API processes and the worker within a minute (this process at once).
 */
export const ZONE_CACHE_MS = 60_000;

const cache = new Map<string, { zone: string; at: number }>();

/** The company's IANA time zone (cached briefly). An unknown company or a bad stored value gives the default. */
export async function companyTimeZone(db: Kysely<Database>, tenantId: string): Promise<string> {
  const hit = cache.get(tenantId);
  if (hit && Date.now() - hit.at < ZONE_CACHE_MS) return hit.zone;
  const row = await db.selectFrom('tenants').select('time_zone').where('id', '=', tenantId).executeTakeFirst();
  const zone = row?.time_zone && isValidTimeZone(row.time_zone) ? row.time_zone : COMPANY_TIME_ZONE_DEFAULT;
  cache.set(tenantId, { zone, at: Date.now() });
  return zone;
}

/** Forgets the cached zone (after Settings changes it, and in tests). No argument: every company. */
export function forgetCompanyTimeZone(tenantId?: string): void {
  if (tenantId) cache.delete(tenantId);
  else cache.clear();
}

/** Today's date (YYYY-MM-DD) in `timeZone`, from the server clock. */
export function todayInZone(timeZone: string, now: Date = clock.now()): string {
  return dateInZone(now, timeZone);
}

/** Today's date (YYYY-MM-DD) in the company's time zone, from the server clock. */
export async function companyToday(db: Kysely<Database>, tenantId: string): Promise<string> {
  return todayInZone(await companyTimeZone(db, tenantId));
}

/** The company calendar date of a stored UTC timestamp. */
export function companyDateOf(instant: Date | string, timeZone: string): string {
  return dateInZone(instant, timeZone);
}

/** First instant (UTC) of the company day `ymd`. */
export function companyDayStart(ymd: string, timeZone: string): Date {
  return startOfDayInZone(ymd, timeZone);
}

/** End (exclusive, UTC) of the company day `ymd`: the first instant of the next day. */
export function companyDayEnd(ymd: string, timeZone: string): Date {
  return endOfDayInZone(ymd, timeZone);
}

/** Monday of the company week that contains `ymd` (weeks run Monday to Sunday). */
export function companyWeekStart(ymd: string): string {
  return mondayOf(ymd);
}

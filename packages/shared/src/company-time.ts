import { z } from 'zod';

/**
 * Company time zone (ADR-030 item 4). Business dates (due dates, "today", overdue, the matrix week, report
 * ranges, retention cut-offs, emails) are calendar dates in the company's zone. Stored timestamps stay UTC.
 */
export const COMPANY_TIME_ZONE_DEFAULT = 'Asia/Kolkata';

const dateFormatters = new Map<string, Intl.DateTimeFormat>();
const partsFormatters = new Map<string, Intl.DateTimeFormat>();

function dateFormatter(timeZone: string): Intl.DateTimeFormat {
  let f = dateFormatters.get(timeZone);
  if (!f) {
    // en-CA formats as YYYY-MM-DD.
    f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    dateFormatters.set(timeZone, f);
  }
  return f;
}

function partsFormatter(timeZone: string): Intl.DateTimeFormat {
  let f = partsFormatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    partsFormatters.set(timeZone, f);
  }
  return f;
}

/** True for an IANA zone name this runtime knows ("Asia/Kolkata", "Europe/London", "UTC"). */
export function isValidTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== 'string' || timeZone.length === 0 || timeZone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * The zone names offered in Settings: the runtime's IANA list, sorted, with UTC first. Some runtimes list
 * old canonical names only (Asia/Calcutta), so the default Asia/Kolkata is always added.
 */
export function timeZoneNames(): string[] {
  const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
  const names = new Set(supported ? supported('timeZone') : []);
  names.add(COMPANY_TIME_ZONE_DEFAULT);
  names.delete('UTC');
  return ['UTC', ...[...names].sort()];
}

/** The calendar date (YYYY-MM-DD) of `instant` in `timeZone`. */
export function dateInZone(instant: Date | number | string, timeZone: string): string {
  const d = instant instanceof Date ? instant : new Date(instant);
  return dateFormatter(timeZone).format(d);
}

/** Offset of `timeZone` from UTC at `instant`, in milliseconds (positive east of UTC: Kolkata = +5:30). */
export function zoneOffsetMs(instant: Date | number, timeZone: string): number {
  const t = instant instanceof Date ? instant.getTime() : instant;
  const parts = partsFormatter(timeZone).formatToParts(new Date(t));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(t / 1000) * 1000;
}

/** The UTC instant at which the company day `ymd` starts (00:00 in `timeZone`; the first moment of the day on a DST gap). */
export function startOfDayInZone(ymd: string, timeZone: string): Date {
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d);
  if (!Number.isFinite(wall)) throw new Error(`Invalid date: ${ymd}`);
  // Guess with the offset at the wall time, then use the offset at the guess (they differ near a DST change).
  let guess = wall - zoneOffsetMs(wall, timeZone);
  guess = wall - zoneOffsetMs(guess, timeZone);
  // Midnight skipped by a DST change (00:00 does not exist): the day starts at the first instant on it.
  for (let i = 0; i < 4 && dateInZone(guess, timeZone) < ymd; i++) guess += 30 * 60_000;
  return new Date(guess);
}

/** The UTC instant at which the company day `ymd` ends (exclusive: the start of the next day). */
export function endOfDayInZone(ymd: string, timeZone: string): Date {
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  return startOfDayInZone(next, timeZone);
}

export const companyTimeZoneSchema = z.object({
  timeZone: z
    .string()
    .trim()
    .min(1, 'Choose a time zone.')
    .max(64)
    .refine(isValidTimeZone, 'Choose a time zone from the list (an IANA name such as Asia/Kolkata).'),
});
export type CompanyTimeZoneInput = z.infer<typeof companyTimeZoneSchema>;

export interface CompanySettingsView {
  /** IANA zone the company runs on: what "today" is for due dates, overdue, the matrix week and reports. */
  timeZone: string;
  defaultTimeZone: string;
  /** Today's date in the company zone (YYYY-MM-DD), from the server clock. */
  today: string;
}

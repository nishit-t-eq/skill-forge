import { addDays, dateInZone, isValidTimeZone } from '@skillforge/shared';
import { useAuthStore } from './authStore';

const shortFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const longFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const weekdayFmt = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' });

function utc(date: string): Date {
  return new Date(`${date}T00:00:00Z`);
}

/**
 * Today's calendar date as YYYY-MM-DD in the company time zone (ADR-030), so "today", due, overdue and
 * the matrix week match the server wherever the browser is. Before sign-in (no company zone known) it
 * falls back to the browser's own time zone.
 */
export function todayIso(now: Date = new Date(), timeZone: string | undefined = useAuthStore.getState().user?.companyTimeZone): string {
  return timeZone && isValidTimeZone(timeZone) ? dateInZone(now, timeZone) : browserDate(now);
}

function browserDate(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function isIsoDate(value: string | null | undefined): value is string {
  return !!value && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(utc(value).getTime());
}

/** The company date of a timestamp (ADR-030), as `Dec 23, 2026`. */
export function formatInstantDate(iso: string, timeZone: string | undefined = useAuthStore.getState().user?.companyTimeZone): string {
  return formatLongDate(timeZone && isValidTimeZone(timeZone) ? dateInZone(iso, timeZone) : browserDate(new Date(iso)));
}

export const formatShortDate = (date: string): string => shortFmt.format(utc(date));
export const formatLongDate = (date: string): string => longFmt.format(utc(date));
export const formatWeekday = (date: string): string => weekdayFmt.format(utc(date));

/** `Dec 14 – Dec 18, 2026` for a Monday; spans years as `Dec 28, 2026 – Jan 1, 2027`. */
export function formatWeekRange(weekStart: string): string {
  const end = addDays(weekStart, 4);
  if (weekStart.slice(0, 4) !== end.slice(0, 4)) return `${formatLongDate(weekStart)} – ${formatLongDate(end)}`;
  return `${formatShortDate(weekStart)} – ${formatLongDate(end)}`;
}

const monthFmt = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** `December 2026` for `2026-12`. */
export const formatMonth = (month: string): string => monthFmt.format(utc(`${month}-01`));

/** Whole days from `from` to `to` (both YYYY-MM-DD). */
export function daysBetween(from: string, to: string): number {
  return Math.round((utc(to).getTime() - utc(from).getTime()) / 86_400_000);
}

export function humanize(value: string): string {
  const s = value.replace(/_/g, ' ').toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** `1.4 MB`, `820 KB`, `12 bytes`. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** `3:05` for 185 seconds, `1:02:03` past an hour. */
export function formatDuration(seconds: number): string {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${rest}` : `${m}:${rest}`;
}

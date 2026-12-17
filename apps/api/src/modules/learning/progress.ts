import type { ProgressReport } from '@skillforge/shared';

/**
 * Viewing credit measured on the server (spec 5.5 point 7). Pure functions: the service loads and
 * saves `asset_progress` rows around them.
 */

/** Allowance for network delay on top of the real time between two reports. */
export const GRACE_SECONDS = 5;
/** Most credit one report can earn, whatever the gap since the last one. */
export const MAX_CREDIT_SECONDS = 30;
/** A PDF page counts as read after this many seconds on screen. */
export const PAGE_SECONDS = 5;

/** What `asset_progress.units_seen` holds for each kind of file. */
export interface UnitsSeen {
  /** Video: merged [start, end] spans in seconds. */
  ranges?: [number, number][];
  /** PDF: seconds on screen per page number. */
  pages?: Record<string, number>;
  /** Other files: seconds on screen, and whether the end was reached. */
  seconds?: number;
  reachedEnd?: boolean;
}

export interface FileFacts {
  durationSeconds: number | null;
  pageCount: number | null;
  /** Other files: the seconds on screen needed, besides reaching the end. */
  requiredSeconds: number;
}

/**
 * The most a report may credit: the real time since the last report plus the grace, capped. The
 * first report only starts the clock, so it credits nothing.
 */
export function allowanceSeconds(lastReportAt: Date | null, now: Date): number {
  if (!lastReportAt) return 0;
  const elapsed = Math.max(0, (now.getTime() - lastReportAt.getTime()) / 1000);
  return Math.min(MAX_CREDIT_SECONDS, elapsed + GRACE_SECONDS);
}

/** Seconds a Markdown file needs on screen: half its reading time at 200 words a minute. */
export function markdownSeconds(sizeBytes: number): number {
  const words = sizeBytes / 6;
  return Math.min(600, Math.max(5, Math.round(((words / 200) * 60) / 2)));
}

export function mergeRanges(ranges: [number, number][]): [number, number][] {
  const sorted = ranges.filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

const covered = (ranges: [number, number][]) => ranges.reduce((sum, [s, e]) => sum + (e - s), 0);
const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Applies one report. Returns the new units, the seconds credited and the file's percent.
 * - Video: only the span actually played counts, at most the allowance long, and each second of the
 *   video counts once. Jumping ahead credits nothing beyond what was played.
 * - PDF: the time on screen goes to the page shown; a page counts once it has 5 seconds.
 * - Other files: time on screen, and reaching the end.
 */
export function applyReport(
  units: UnitsSeen,
  report: ProgressReport,
  allowance: number,
  facts: FileFacts,
): { units: UnitsSeen; credited: number; percent: number } {
  if (report.kind === 'VIDEO') {
    const duration = facts.durationSeconds ?? 0;
    const from = Math.min(report.from, duration);
    const to = Math.min(Math.max(report.to, from), duration, from + allowance);
    const ranges = mergeRanges([...(units.ranges ?? []), [round3(from), round3(to)]]);
    const percent = duration > 0 ? Math.min(100, Math.floor((covered(ranges) / duration) * 100)) : 0;
    return { units: { ranges }, credited: to - from, percent };
  }
  if (report.kind === 'PDF') {
    const pageCount = Math.max(1, facts.pageCount ?? 1);
    const pages = { ...(units.pages ?? {}) };
    if (report.page <= pageCount) pages[report.page] = round3((pages[report.page] ?? 0) + allowance);
    const read = Object.values(pages).filter((s) => s >= PAGE_SECONDS).length;
    const credited = report.page <= pageCount ? allowance : 0;
    return { units: { pages }, credited, percent: Math.min(100, Math.floor((read / pageCount) * 100)) };
  }
  const seconds = round3((units.seconds ?? 0) + allowance);
  const reachedEnd = !!units.reachedEnd || report.reachedEnd;
  const share = Math.min(1, seconds / facts.requiredSeconds);
  const percent = reachedEnd && share >= 1 ? 100 : reachedEnd ? 50 + Math.floor(share * 49) : Math.floor(share * 50);
  return { units: { seconds, reachedEnd }, credited: allowance, percent };
}

export interface ItemProgress {
  role: 'PRIMARY' | 'SUPPLEMENTAL';
  requiredPct: number;
  percent: number;
}

/** True when every main file reached its required percent. */
export const contentDone = (items: ItemProgress[]) => items.every((i) => i.role !== 'PRIMARY' || i.percent >= i.requiredPct);

/**
 * The enrollment's progress: the share of the main content done. With a test, the content is worth
 * 90% and passing the test gives the rest.
 */
export function enrollmentPercent(items: ItemProgress[], hasTest: boolean, passed: boolean): number {
  if (passed) return 100;
  const main = items.filter((i) => i.role === 'PRIMARY');
  const share = main.length === 0 ? 1 : main.reduce((s, i) => s + (i.requiredPct === 0 ? 1 : Math.min(1, i.percent / i.requiredPct)), 0) / main.length;
  return Math.floor(share * (hasTest ? 90 : 100));
}

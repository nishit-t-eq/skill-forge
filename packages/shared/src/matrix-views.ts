import { z } from 'zod';
import type { MatrixBlock, MatrixDay, MatrixMarker, PublicHoliday } from './api-types';
import { addDays, mondayOf, roundHours, summarizeWeek, weekDays, type MatrixSummary } from './matrix';
import { matrixQuerySchema } from './schemas';

/**
 * The Month view and the per-person overview of the matrix (ADR-035). Both are built from the same days as the
 * Week view (`MatrixDay`) and its `summarizeWeek`, so no hours are worked out a second time.
 */

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export const isMonth = (value: string | null | undefined): value is string => !!value && MONTH.test(value);

/** `2026-12` for any date in December 2026. */
export const monthOf = (date: string): string => date.slice(0, 7);

/** The month `n` months after (or before) `month`. */
export function addMonths(month: string, n: number): string {
  const d = new Date(`${month}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 7);
}

/** The month most working days of a week fall in (its Wednesday's month). */
export const monthOfWeek = (weekStart: string): string => monthOf(addDays(mondayOf(weekStart), 2));

/**
 * Mondays of the working weeks with at least one weekday in the month. A week across two months is in both, always
 * whole, so its figures match the Week view.
 */
export function monthWeeks(month: string): string[] {
  const out: string[] = [];
  const next = `${addMonths(month, 1)}-01`;
  let monday = mondayOf(`${month}-01`);
  if (addDays(monday, 4) < `${month}-01`) monday = addDays(monday, 7);
  for (; monday < next; monday = addDays(monday, 7)) out.push(monday);
  return out;
}

export const matrixMonthQuerySchema = matrixQuerySchema.omit({ weekStart: true }).extend({ month: z.string().regex(MONTH, 'Use YYYY-MM').optional() });
export type MatrixMonthQuery = z.infer<typeof matrixMonthQuerySchema>;

/** The period of the Course / Bundle filter's list: a month, else a week (default the current one). */
export const matrixOptionsQuerySchema = z.object({ weekStart: matrixQuerySchema.shape.weekStart, month: matrixMonthQuerySchema.shape.month }).strict();
export type MatrixOptionsQuery = z.infer<typeof matrixOptionsQuerySchema>;

/** Weeks in the overview: this week and the coming ones (as far as the tracker sync loads by default). */
export const OVERVIEW_WEEKS = 9;
export const personOverviewQuerySchema = z.object({ weeks: z.coerce.number().int().min(1).max(13).default(OVERVIEW_WEEKS) }).strict();
export type PersonOverviewQuery = z.infer<typeof personOverviewQuerySchema>;

/**
 * Why a person's work is unknown for a week although the tracker sync is on: the sync has not loaded that week, or
 * the person is not in the tracker. Free hours are then only an upper limit.
 */
export type WorkMissing = 'NOT_SYNCED' | 'NOT_IN_TRACKER';

/** The training of one person-week: none, done, past due and unfinished, or still planned. */
export type WeekTrainingState = 'NONE' | 'COMPLETED' | 'OVERDUE' | 'PLANNED';

export interface MatrixItem {
  title: string;
  hours: number;
}

/** One person and one week, in the Month view and the overview. */
export interface MatrixWeekCell {
  weekStart: string;
  summary: MatrixSummary;
  /** Project hours, most first. */
  work: MatrixItem[];
  /** Planned training by course, most first. */
  training: MatrixItem[];
  trainingState: WeekTrainingState;
  /** Approved leave in working days: 1 for a full day, 0.5 for a half day. */
  leaveDays: number;
  workMissing?: WorkMissing;
}

export interface MatrixMonthRow {
  user: { id: string; fullName: string; email: string; techStack: string | null; resourceModel: string };
  manager: { id: string; fullName: string } | null;
  weeks: MatrixWeekCell[];
  hasOverdue: boolean;
}

export interface MonthlyMatrixResponse {
  month: string;
  /** Mondays of the weeks shown. */
  weeks: string[];
  holidays: PublicHoliday[];
  rows: MatrixMonthRow[];
  filters: { stacks: string[]; managers: { id: string; fullName: string }[] };
  trackerSyncOn: boolean;
  trackerData?: { asOf: string | null; stale: boolean };
}

/** Courses and bundles assigned to people the viewer sees on the matrix, for the Course / Bundle filter. */
export interface MatrixFilterOptions {
  bundles: { id: string; title: string }[];
  courses: { id: string; title: string }[];
}

/** Something on consecutive or scattered days: total hours, first and last day. */
export interface OverviewItem extends MatrixItem {
  from: string;
  to: string;
  days: number;
}

export interface OverviewMarker extends OverviewItem {
  kind: MatrixMarker['kind'];
  note: string | null;
}

export interface OverviewTraining {
  enrollmentId: string;
  course: string;
  bundle: string;
  status: string;
  progressPct: number;
  dueDate: string | null;
  overdue: boolean;
  /** Hours planned in the period shown. */
  plannedHours: number;
}

export interface PersonOverview {
  user: MatrixMonthRow['user'];
  manager: MatrixMonthRow['manager'];
  from: string;
  to: string;
  weeks: MatrixWeekCell[];
  holidays: PublicHoliday[];
  projects: OverviewItem[];
  training: OverviewTraining[];
  leave: { date: string; portion: 'FULL' | 'HALF' }[];
  /** Holds, bookings that do not count, and leave not approved yet. */
  markers: OverviewMarker[];
  totals: MatrixSummary;
  trackerSyncOn: boolean;
  trackerData?: { asOf: string | null; stale: boolean };
}

function sumByTitle(days: readonly MatrixDay[], kind: 'PROJECT' | 'LEARNING'): MatrixItem[] {
  const hours = new Map<string, number>();
  for (const d of days) for (const b of d.blocks) if (b.kind === kind) hours.set(b.title, (hours.get(b.title) ?? 0) + b.hours);
  return [...hours].map(([title, h]) => ({ title, hours: roundHours(h) })).sort((a, b) => b.hours - a.hours || a.title.localeCompare(b.title));
}

/** Training that is marked done, or whose course has been passed. */
export const isBlockDone = (b: Pick<MatrixBlock, 'status' | 'completed'>): boolean => b.status === 'COMPLETED' || b.completed === true;

/** True when unfinished training on this day is past due, as the Week view colours it. */
export const isDayOverdue = (hasOverdue: boolean, date: string, today: string): boolean => hasOverdue && date < today;

export function weekTrainingState(days: readonly MatrixDay[], hasOverdue: boolean, today: string): WeekTrainingState {
  const training = days.flatMap((d) => d.blocks.filter((b) => b.kind === 'LEARNING').map((b) => ({ date: d.date, done: isBlockDone(b) })));
  if (training.length === 0) return 'NONE';
  const open = training.filter((t) => !t.done);
  if (open.length === 0) return 'COMPLETED';
  return open.some((t) => isDayOverdue(hasOverdue, t.date, today)) ? 'OVERDUE' : 'PLANNED';
}

/** One week cell from that week's days of the matrix. */
export function weekCell(weekStart: string, days: readonly MatrixDay[], hasOverdue: boolean, today: string): MatrixWeekCell {
  return {
    weekStart,
    summary: summarizeWeek(days),
    work: sumByTitle(days, 'PROJECT'),
    training: sumByTitle(days, 'LEARNING'),
    trainingState: weekTrainingState(days, hasOverdue, today),
    leaveDays: days.reduce((n, d) => n + (d.leave ? (d.leave.portion === 'FULL' ? 1 : 0.5) : 0), 0),
  };
}

/** Splits a person's days (whole working weeks) into week cells. */
export function weekCells(weekStarts: readonly string[], days: readonly MatrixDay[], hasOverdue: boolean, today: string): MatrixWeekCell[] {
  const byDate = new Map(days.map((d) => [d.date, d]));
  return weekStarts.map((w) => weekCell(w, weekDays(w).flatMap((d) => byDate.get(d) ?? []), hasOverdue, today));
}

function addTo(map: Map<string, OverviewItem>, key: string, title: string, date: string, hours: number): void {
  const item = map.get(key);
  if (!item) {
    map.set(key, { title, hours: roundHours(hours), from: date, to: date, days: 1 });
    return;
  }
  item.hours = roundHours(item.hours + hours);
  if (date !== item.to) item.days += 1;
  item.to = date;
}

/** Projects with hours and dates, leave, and markers over a person's days (in date order). */
export function overviewItems(days: readonly MatrixDay[]): Pick<PersonOverview, 'projects' | 'leave' | 'markers'> {
  const projects = new Map<string, OverviewItem>();
  const markers = new Map<string, OverviewItem>();
  const about = new Map<string, Pick<OverviewMarker, 'kind' | 'note'>>();
  const leave: PersonOverview['leave'] = [];
  for (const d of days) {
    for (const b of d.blocks) if (b.kind === 'PROJECT') addTo(projects, b.title, b.title, d.date, b.hours);
    for (const m of d.markers ?? []) {
      const key = JSON.stringify([m.kind, m.title, m.note]);
      about.set(key, { kind: m.kind, note: m.note });
      addTo(markers, key, m.title, d.date, m.hours);
    }
    if (d.leave) leave.push({ date: d.date, portion: d.leave.portion });
  }
  return {
    projects: [...projects.values()].sort((a, b) => a.from.localeCompare(b.from) || a.title.localeCompare(b.title)),
    markers: [...markers].map(([key, item]) => ({ ...item, ...about.get(key)! })),
    leave,
  };
}

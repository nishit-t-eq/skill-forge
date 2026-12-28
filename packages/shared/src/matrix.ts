/**
 * Capacity math for the Weekly Matrix Grid (ADR-007, ADR-008, ADR-009). Pure functions, shared by API and web.
 *
 * - Default working pattern: 8 hours a day, Monday to Friday, excluding public holidays.
 *   An admin may set other hours per weekday for one employee (a work pattern).
 * - Deployed: project hours. Training: skill-up hours, booked only into bench time.
 * - Bench: whatever is left of the day, never below 0.
 */

export const WORKING_DAYS = 5;
/** Standard working day in hours. */
export const HOURS_PER_DAY = 8;
/** Longest working day an employee pattern may have. */
export const MAX_DAY_HOURS = 12;
/** Smallest training block worth booking; days with less bench time are skipped. */
export const MIN_BLOCK_HOURS = 0.5;
/** Hours for Monday to Friday when an employee has no work pattern. */
export const DEFAULT_WORK_WEEK: readonly number[] = [8, 8, 8, 8, 8];

export type BlockKind = 'PROJECT' | 'LEARNING';

export interface DayBlockInput {
  kind: BlockKind;
  hours: number;
}

export interface DayInput {
  /** Working capacity for the day: 8, or 0 on a public holiday. */
  capacityHours: number;
  blocks: readonly DayBlockInput[];
  /** The public holiday's name, if any (for the label of a week without working time). */
  holiday?: string | null;
  /** Leave from the resource tracker, if any. */
  leave?: { portion: 'FULL' | 'HALF' } | null;
}

export interface MatrixSummary {
  capacityHours: number;
  deployedHours: number;
  trainingHours: number;
  benchHours: number;
  /** Hours booked beyond capacity, for example when a project lands on a day that already has training. */
  overbookedHours: number;
  label: string;
}

export function roundHours(value: number): number {
  return Math.round(value * 100) / 100;
}

/** 0 for Monday … 4 for Friday; -1 on a weekend. */
export function weekdayIndex(date: string): number {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  return dow === 0 || dow === 6 ? -1 : dow - 1;
}

/**
 * Working hours on one date: the employee's hours for that weekday (default 8),
 * or 0 on a weekend or public holiday.
 */
export function capacityForDay(date: string, opts: { isHoliday?: boolean; week?: readonly number[] | null } = {}): number {
  const i = weekdayIndex(date);
  if (i < 0 || opts.isHoliday) return 0;
  return roundHours((opts.week ?? DEFAULT_WORK_WEEK)[i] ?? 0);
}

/** True when a week matches the standard 8 hours Monday to Friday. */
export function isStandardWeek(week: readonly number[]): boolean {
  return week.length === WORKING_DAYS && week.every((h, i) => h === DEFAULT_WORK_WEEK[i]);
}

/** `40h/week` for the standard week, otherwise `Mon 4 · Tue 4 · … (20h/week)`. */
export function describeWeek(week: readonly number[]): string {
  const total = formatHours(week.reduce((a, b) => a + b, 0));
  if (isStandardWeek(week)) return `${total}/week (standard)`;
  const names = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
  return `${week.map((h, i) => `${names[i]} ${roundHours(h)}`).join(' · ')} (${total}/week)`;
}

export interface BenchBooking {
  date: string;
  hours: number;
}

export interface SkippedDay {
  date: string;
  reason: 'NO_BENCH_TIME';
  freeHours: number;
}

/**
 * Bench-only scheduling (ADR-009): each day gets min(requested, bench hours left).
 * A day with less than MIN_BLOCK_HOURS of bench time is skipped, so training lands on other days.
 */
export function planBenchBookings(
  days: readonly { date: string; freeHours: number }[],
  hoursPerDay: number,
): { booked: BenchBooking[]; skipped: SkippedDay[] } {
  const booked: BenchBooking[] = [];
  const skipped: SkippedDay[] = [];
  for (const d of days) {
    const hours = roundHours(Math.min(hoursPerDay, d.freeHours));
    if (hours < MIN_BLOCK_HOURS) skipped.push({ date: d.date, reason: 'NO_BENCH_TIME', freeHours: roundHours(Math.max(0, d.freeHours)) });
    else booked.push({ date: d.date, hours });
  }
  return { booked, skipped };
}

function usedHours(blocks: readonly DayBlockInput[]): number {
  return blocks.reduce((sum, b) => sum + b.hours, 0);
}

/** Bench (free) hours left on one day after project and learning blocks. Never negative. */
export function freeHoursForDay(capacityHours: number, blocks: readonly DayBlockInput[]): number {
  return Math.max(0, roundHours(capacityHours - usedHours(blocks)));
}

/** Hours booked beyond the day's capacity. 0 when the day fits. */
export function overbookedHoursForDay(capacityHours: number, blocks: readonly DayBlockInput[]): number {
  return Math.max(0, roundHours(usedHours(blocks) - capacityHours));
}

export function formatHours(value: number): string {
  const r = roundHours(value);
  return `${Number.isInteger(r) ? r : r.toFixed(1)}h`;
}

/** Weekly summary for one row: capacity versus deployed, training and bench hours. */
export function summarizeWeek(days: readonly DayInput[]): MatrixSummary {
  let capacity = 0;
  let deployed = 0;
  let training = 0;
  let bench = 0;
  let overbooked = 0;
  for (const day of days) {
    capacity += day.capacityHours;
    for (const b of day.blocks) {
      if (b.kind === 'PROJECT') deployed += b.hours;
      else training += b.hours;
    }
    bench += freeHoursForDay(day.capacityHours, day.blocks);
    overbooked += overbookedHoursForDay(day.capacityHours, day.blocks);
  }
  const capacityHours = roundHours(capacity);
  const deployedHours = roundHours(deployed);
  const trainingHours = roundHours(training);
  const benchHours = roundHours(bench);
  const overbookedHours = roundHours(overbooked);

  let label: string;
  if (capacityHours === 0 && deployedHours === 0 && trainingHours === 0) {
    // A week of leave is not a week of holidays (security review L12).
    const leave = days.some((d) => d.leave?.portion === 'FULL');
    const holidays = days.some((d) => Boolean(d.holiday));
    label = leave && holidays ? 'Leave and public holidays' : leave ? 'On leave' : 'Public holidays';
  }
  // No bench left: "Fully Deployed" when it is all project work, "Fully Scheduled" when training fills part of it.
  else if (benchHours === 0 && trainingHours === 0) label = `Fully Deployed (${formatHours(capacityHours)})`;
  else if (benchHours === 0) label = `Fully Scheduled (${formatHours(capacityHours)})`;
  else if (deployedHours === 0 && trainingHours === 0) label = `Bench: ${formatHours(benchHours)}`;
  else {
    const parts: string[] = [];
    if (deployedHours > 0) parts.push(`Deployed: ${formatHours(deployedHours)}`);
    if (trainingHours > 0) parts.push(`Training: ${formatHours(trainingHours)}`);
    parts.push(`Bench: ${formatHours(benchHours)}`);
    label = parts.join(' · ');
  }
  return { capacityHours, deployedHours, trainingHours, benchHours, overbookedHours, label };
}

/** Monday of the ISO week containing `date` (YYYY-MM-DD, UTC). */
export function mondayOf(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid date: ${date}`);
  const dow = d.getUTCDay(); // 0 = Sunday
  const diff = dow === 0 ? -6 : 1 - dow;
  d.setUTCDate(d.getUTCDate() + diff);
  return d.toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function weekDays(weekStart: string): string[] {
  const monday = mondayOf(weekStart);
  return Array.from({ length: WORKING_DAYS }, (_, i) => addDays(monday, i));
}

/** Working days (Monday to Friday, not a public holiday) between two dates, inclusive. */
export function workingDaysBetween(from: string, to: string, holidays: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (dow !== 0 && dow !== 6 && !holidays.has(d)) out.push(d);
    if (out.length > 366) break;
  }
  return out;
}

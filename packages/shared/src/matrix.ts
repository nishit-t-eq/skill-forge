/**
 * Capacity math for the Weekly Matrix Grid (ADR-007, ADR-008). Pure functions, shared by API and web.
 *
 * - Working pattern: 8 hours a day, Monday to Friday, excluding public holidays.
 * - Deployed: project hours. Training: skill-up hours, booked only into bench time.
 * - Bench: whatever is left of the day, never below 0.
 */

export const WORKING_DAYS = 5;
export const HOURS_PER_DAY = 8;

export type BlockKind = 'PROJECT' | 'LEARNING';

export interface DayBlockInput {
  kind: BlockKind;
  hours: number;
}

export interface DayInput {
  /** Working capacity for the day: 8, or 0 on a public holiday. */
  capacityHours: number;
  blocks: readonly DayBlockInput[];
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

/** Capacity of one weekday: the standard 8 hours, or 0 on a public holiday. */
export function capacityForDay(isHoliday: boolean): number {
  return isHoliday ? 0 : HOURS_PER_DAY;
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
  if (capacityHours === 0 && deployedHours === 0 && trainingHours === 0) label = 'Public holidays';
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

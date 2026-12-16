/** Capacity math for the Weekly Matrix Grid (ADR-007). Pure functions, shared by API and web. */

export const WORKING_DAYS = 5;

export type BlockKind = 'PROJECT' | 'LEARNING';

export interface DayBlockInput {
  kind: BlockKind;
  hours: number;
}

export interface MatrixSummary {
  capacityHours: number;
  deployedHours: number;
  trainingHours: number;
  benchHours: number;
  label: string;
}

export function roundHours(value: number): number {
  return Math.round(value * 100) / 100;
}

export function dailyCapacity(weeklyCapacityHours: number): number {
  return roundHours(weeklyCapacityHours / WORKING_DAYS);
}

/** Free hours left on one day after project and learning blocks. Never negative. */
export function freeHoursForDay(weeklyCapacityHours: number, blocks: readonly DayBlockInput[]): number {
  const used = blocks.reduce((sum, b) => sum + b.hours, 0);
  return Math.max(0, roundHours(dailyCapacity(weeklyCapacityHours) - used));
}

export function formatHours(value: number): string {
  const r = roundHours(value);
  return `${Number.isInteger(r) ? r : r.toFixed(1)}h`;
}

/** Weekly summary for one row: capacity versus deployed, training and bench hours. */
export function summarizeWeek(
  weeklyCapacityHours: number,
  days: readonly (readonly DayBlockInput[])[],
): MatrixSummary {
  let deployed = 0;
  let training = 0;
  let bench = 0;
  for (const blocks of days) {
    for (const b of blocks) {
      if (b.kind === 'PROJECT') deployed += b.hours;
      else training += b.hours;
    }
    bench += freeHoursForDay(weeklyCapacityHours, blocks);
  }
  const capacityHours = roundHours(weeklyCapacityHours);
  const deployedHours = roundHours(deployed);
  const trainingHours = roundHours(training);
  const benchHours = roundHours(bench);

  let label: string;
  if (benchHours === 0) label = `Fully Scheduled (${formatHours(capacityHours)})`;
  else if (deployedHours === 0 && trainingHours === 0) label = `Bench: ${formatHours(benchHours)}`;
  else {
    const parts: string[] = [];
    if (deployedHours > 0) parts.push(`Deployed: ${formatHours(deployedHours)}`);
    if (trainingHours > 0) parts.push(`Training: ${formatHours(trainingHours)}`);
    parts.push(`Bench: ${formatHours(benchHours)}`);
    label = parts.join(' · ');
  }
  return { capacityHours, deployedHours, trainingHours, benchHours, label };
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

/** Working days (Mon–Fri) between two dates, inclusive. */
export function workingDaysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (dow !== 0 && dow !== 6) out.push(d);
    if (out.length > 366) break;
  }
  return out;
}

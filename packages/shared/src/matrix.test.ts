import { describe, expect, it } from 'vitest';
import {
  capacityForDay,
  describeWeek,
  freeHoursForDay,
  HOURS_PER_DAY,
  mondayOf,
  overbookedHoursForDay,
  planBenchBookings,
  summarizeWeek,
  weekDays,
  workingDaysBetween,
  type DayBlockInput,
  type DayInput,
} from './matrix';

const P = (hours: number): DayBlockInput => ({ kind: 'PROJECT', hours });
const L = (hours: number): DayBlockInput => ({ kind: 'LEARNING', hours });
/** Five weekdays; `holidays` lists the zero-based indexes that are public holidays. */
const MON = weekDays('2026-12-14');
const week = (blocks: DayBlockInput[][], holidays: number[] = []): DayInput[] =>
  blocks.map((b, i) => ({ capacityHours: capacityForDay(MON[i]!, { isHoliday: holidays.includes(i) }), blocks: b }));

describe('matrix capacity math', () => {
  it('works an 8-hour day, 40 hours a week by default', () => {
    expect(HOURS_PER_DAY).toBe(8);
    expect(summarizeWeek(week([[], [], [], [], []]))).toMatchObject({ capacityHours: 40, benchHours: 40, label: 'Bench: 40h' });
  });

  it('reproduces the floating engineer row: 24h deployed, 16h bench', () => {
    const s = summarizeWeek(week([[P(4), P(4)], [P(5.5), P(2.5)], [P(8)], [], []]));
    expect(s).toMatchObject({ deployedHours: 24, benchHours: 16, overbookedHours: 0 });
    expect(s.label).toBe('Deployed: 24h · Bench: 16h');
  });

  it('takes training out of bench hours', () => {
    const s = summarizeWeek(week([[P(3), L(2)], [L(4)], [], [], []]));
    expect(s).toMatchObject({ deployedHours: 3, trainingHours: 6, benchHours: 31 });
    expect(s.label).toBe('Deployed: 3h · Training: 6h · Bench: 31h');
  });

  it('gives a public holiday no capacity and no bench', () => {
    const s = summarizeWeek(week([[], [], [], [], []], [4]));
    expect(s).toMatchObject({ capacityHours: 32, benchHours: 32 });
    const full = summarizeWeek(week([[P(8)], [P(8)], [P(8)], [P(8)], []], [4]));
    expect(full.label).toBe('Fully Deployed (32h)');
  });

  it('says Fully Deployed only when every hour is project work', () => {
    expect(summarizeWeek(week([[P(8)], [P(8)], [P(8)], [P(8)], [P(8)]])).label).toBe('Fully Deployed (40h)');
    expect(summarizeWeek(week([[P(6), L(2)], [P(8)], [P(8)], [P(8)], [P(8)]])).label).toBe('Fully Scheduled (40h)');
  });

  it('labels a week made only of public holidays', () => {
    expect(summarizeWeek(week([[], [], [], [], []], [0, 1, 2, 3, 4])).label).toBe('Public holidays');
  });

  it('reports overbooking instead of negative bench', () => {
    const s = summarizeWeek(week([[P(8), L(2)], [P(14)], [], [], []]));
    expect(s).toMatchObject({ deployedHours: 22, trainingHours: 2, benchHours: 24, overbookedHours: 8 });
    expect(overbookedHoursForDay(0, [L(2)])).toBe(2);
  });

  it('computes free hours per day without going negative', () => {
    expect(freeHoursForDay(8, [P(5.5)])).toBe(2.5);
    expect(freeHoursForDay(8, [P(10)])).toBe(0);
    expect(freeHoursForDay(0, [])).toBe(0);
  });

  it('normalises any date to the Monday of its week', () => {
    expect(mondayOf('2026-12-16')).toBe('2026-12-14');
    expect(mondayOf('2026-12-20')).toBe('2026-12-14');
    expect(mondayOf('2026-12-14')).toBe('2026-12-14');
    expect(weekDays('2026-12-17')).toEqual(['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18']);
  });

  it('lists working days only, skipping weekends and public holidays', () => {
    expect(workingDaysBetween('2026-12-18', '2026-12-22')).toEqual(['2026-12-18', '2026-12-21', '2026-12-22']);
    expect(workingDaysBetween('2026-12-24', '2026-12-29', new Set(['2026-12-25']))).toEqual(['2026-12-24', '2026-12-28', '2026-12-29']);
  });

  it('uses an employee work pattern, and 0 on weekends and holidays', () => {
    const partTime = [4, 4, 4, 4, 0];
    expect(capacityForDay('2026-12-14')).toBe(8);
    expect(capacityForDay('2026-12-14', { week: partTime })).toBe(4);
    expect(capacityForDay('2026-12-18', { week: partTime })).toBe(0);
    expect(capacityForDay('2026-12-19')).toBe(0);
    expect(capacityForDay('2026-12-25', { isHoliday: true })).toBe(0);
    expect(describeWeek([8, 8, 8, 8, 8])).toBe('40h/week (standard)');
    expect(describeWeek(partTime)).toBe('Mon 4 · Tue 4 · Wed 4 · Thu 4 · Fri 0 (16h/week)');
  });

  it('books training only into bench hours and skips days fully on projects', () => {
    const plan = planBenchBookings(
      [
        { date: '2026-12-14', freeHours: 0 },
        { date: '2026-12-15', freeHours: 3 },
        { date: '2026-12-16', freeHours: 8 },
        { date: '2026-12-17', freeHours: 0.25 },
      ],
      4,
    );
    expect(plan.booked).toEqual([
      { date: '2026-12-15', hours: 3 },
      { date: '2026-12-16', hours: 4 },
    ]);
    expect(plan.skipped.map((d) => d.date)).toEqual(['2026-12-14', '2026-12-17']);
  });
});

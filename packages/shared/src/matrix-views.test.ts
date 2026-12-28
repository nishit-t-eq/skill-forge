import { describe, expect, it } from 'vitest';
import type { MatrixDay } from './api-types';
import { summarizeWeek, weekDays } from './matrix';
import { addMonths, isMonth, matrixMonthQuerySchema, monthOfWeek, monthWeeks, overviewItems, personOverviewQuerySchema, weekCells, weekTrainingState } from './matrix-views';

const day = (date: string, over: Partial<MatrixDay> = {}): MatrixDay => ({ date, blocks: [], capacityHours: 8, holiday: null, freeHours: 8, overbookedHours: 0, ...over });
const work = (title: string, hours: number) => ({ kind: 'PROJECT' as const, title, hours });
const learn = (title: string, hours: number, over: object = {}) => ({ kind: 'LEARNING' as const, title, hours, ...over });

describe('months of the matrix', () => {
  it('lists every working week that touches the month, across year ends', () => {
    expect(monthWeeks('2026-12')).toEqual(['2026-11-30', '2026-12-07', '2026-12-14', '2026-12-21', '2026-12-28']);
    // January 2027 starts on a Friday, so the week of December 28 is in both months.
    expect(monthWeeks('2027-01')).toEqual(['2026-12-28', '2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25']);
    // August 2026 starts on a Saturday: that week has no weekday in the month.
    expect(monthWeeks('2026-08')[0]).toBe('2026-08-03');
    expect(monthWeeks('2027-02')).toHaveLength(4);
  });

  it('moves by month and finds the month of a week', () => {
    expect(addMonths('2026-12', 1)).toBe('2027-01');
    expect(addMonths('2026-01', -1)).toBe('2025-12');
    expect(monthOfWeek('2026-11-30')).toBe('2026-12');
    expect(monthOfWeek('2026-12-28')).toBe('2026-12');
    expect(isMonth('2026-12')).toBe(true);
    for (const bad of ['2026-13', '2026-1', '', null, 'x']) expect(isMonth(bad)).toBe(false);
  });

  it('checks the month and weeks asked for', () => {
    expect(matrixMonthQuerySchema.parse({ month: '2026-12' })).toMatchObject({ month: '2026-12', status: 'ALL' });
    expect(matrixMonthQuerySchema.safeParse({ month: '2026-00' }).success).toBe(false);
    expect(personOverviewQuerySchema.parse({})).toEqual({ weeks: 9 });
    expect(personOverviewQuerySchema.safeParse({ weeks: 14 }).success).toBe(false);
  });
});

describe('week cells', () => {
  const week = '2026-12-14';
  const [mon, tue, wed, thu, fri] = weekDays(week) as [string, string, string, string, string];

  it('add up work by project and training by course, and take their figures from summarizeWeek', () => {
    const days = [
      day(mon, { blocks: [work('Atlas', 4), learn('Security', 2)] }),
      day(tue, { blocks: [work('Cedar', 6), work('Atlas', 1)] }),
      day(wed, { leave: { portion: 'FULL' }, capacityHours: 0 }),
      day(thu, { leave: { portion: 'HALF' }, capacityHours: 4 }),
      day(fri),
    ];
    const [cell, empty] = weekCells([week, '2026-12-21'], days, false, wed);
    expect(cell).toMatchObject({ weekStart: week, leaveDays: 1.5, trainingState: 'PLANNED', work: [{ title: 'Cedar', hours: 6 }, { title: 'Atlas', hours: 5 }], training: [{ title: 'Security', hours: 2 }] });
    expect(cell!.summary).toEqual(summarizeWeek(days));
    expect(empty).toMatchObject({ work: [], training: [], trainingState: 'NONE' });
  });

  it('say whether the training is planned, overdue or done', () => {
    const open = [day(mon, { blocks: [learn('A', 2)] })];
    const done = [day(mon, { blocks: [learn('A', 2, { completed: true }), learn('B', 1, { status: 'COMPLETED' })] })];
    expect(weekTrainingState([day(mon, { blocks: [work('Atlas', 8)] })], true, wed)).toBe('NONE');
    expect(weekTrainingState(open, true, wed)).toBe('OVERDUE');
    expect(weekTrainingState(open, true, mon)).toBe('PLANNED');
    expect(weekTrainingState(open, false, wed)).toBe('PLANNED');
    expect(weekTrainingState(done, true, wed)).toBe('COMPLETED');
  });
});

describe('overview items', () => {
  it('give each project its hours and dates, and keep holds apart', () => {
    const hold = { kind: 'HELD' as const, title: 'Delta', hours: 8, note: 'Held until 2027-01-08' };
    const out = overviewItems([
      day('2026-12-14', { blocks: [work('Atlas', 4)], markers: [hold] }),
      day('2026-12-15', { blocks: [work('Atlas', 2), work('Atlas', 2)] }),
      day('2026-12-21', { blocks: [work('Atlas', 4), work('Cedar', 1)], leave: { portion: 'HALF' }, markers: [hold] }),
    ]);
    expect(out.projects).toEqual([
      { title: 'Atlas', hours: 12, from: '2026-12-14', to: '2026-12-21', days: 3 },
      { title: 'Cedar', hours: 1, from: '2026-12-21', to: '2026-12-21', days: 1 },
    ]);
    expect(out.markers).toEqual([{ kind: 'HELD', note: 'Held until 2027-01-08', title: 'Delta', hours: 16, from: '2026-12-14', to: '2026-12-21', days: 2 }]);
    expect(out.leave).toEqual([{ date: '2026-12-21', portion: 'HALF' }]);
  });
});

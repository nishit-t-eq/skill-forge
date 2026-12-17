import { describe, expect, it } from 'vitest';
import { planEffortSchedule } from './effort';

const days = (...free: number[]) => free.map((freeHours, i) => ({ date: `2027-01-${String(4 + i).padStart(2, '0')}`, freeHours }));

describe('planEffortSchedule', () => {
  it('fills courses in order and splits a day between two courses', () => {
    const plan = planEffortSchedule({
      courses: [
        { courseId: 'git', hours: 3 },
        { courseId: 'sec', hours: 1.5 },
      ],
      days: days(8, 8, 8),
      hoursPerDay: 2,
    });
    expect(plan.blocks).toEqual([
      { date: '2027-01-04', courseId: 'git', hours: 2 },
      { date: '2027-01-05', courseId: 'git', hours: 1 },
      { date: '2027-01-05', courseId: 'sec', hours: 1 },
      { date: '2027-01-06', courseId: 'sec', hours: 0.5 },
    ]);
    expect(plan).toMatchObject({ finishDate: '2027-01-06', requiredHours: 4.5, scheduledHours: 4.5, shortfallHours: 0 });
  });

  it('books only bench time and skips days with less than half an hour', () => {
    const plan = planEffortSchedule({ courses: [{ courseId: 'git', hours: 3 }], days: days(0, 0.25, 1.5, 8), hoursPerDay: 4 });
    expect(plan.blocks).toEqual([
      { date: '2027-01-06', courseId: 'git', hours: 1.5 },
      { date: '2027-01-07', courseId: 'git', hours: 1.5 },
    ]);
  });

  it('reports the shortfall when bench time runs out', () => {
    const plan = planEffortSchedule({ courses: [{ courseId: 'git', hours: 10 }], days: days(2, 0, 3), hoursPerDay: 4 });
    expect(plan).toMatchObject({ scheduledHours: 5, shortfallHours: 5, finishDate: '2027-01-06', searchedUntil: '2027-01-06' });
  });

  it('handles an empty bundle and no bench at all', () => {
    expect(planEffortSchedule({ courses: [], days: days(8), hoursPerDay: 2 })).toMatchObject({ blocks: [], finishDate: null, shortfallHours: 0 });
    expect(planEffortSchedule({ courses: [{ courseId: 'a', hours: 1 }], days: days(0, 0), hoursPerDay: 2 })).toMatchObject({
      finishDate: null,
      shortfallHours: 1,
    });
  });
});

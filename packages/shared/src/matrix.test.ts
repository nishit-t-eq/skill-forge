import { describe, expect, it } from 'vitest';
import { freeHoursForDay, mondayOf, summarizeWeek, weekDays, workingDaysBetween } from './matrix';

describe('matrix capacity math', () => {
  it('reproduces the floating engineer row: 24h deployed, 16h bench', () => {
    const days = [
      [{ kind: 'PROJECT' as const, hours: 4 }, { kind: 'PROJECT' as const, hours: 4 }],
      [{ kind: 'PROJECT' as const, hours: 5.5 }, { kind: 'PROJECT' as const, hours: 2.5 }],
      [{ kind: 'PROJECT' as const, hours: 8 }],
      [],
      [],
    ];
    const s = summarizeWeek(40, days);
    expect(s.deployedHours).toBe(24);
    expect(s.benchHours).toBe(16);
    expect(s.label).toBe('Deployed: 24h · Bench: 16h');
  });

  it('never reports negative bench when a day is over-allocated', () => {
    const s = summarizeWeek(40, [[{ kind: 'PROJECT', hours: 14 }], [], [], [], []]);
    expect(s.deployedHours).toBe(14);
    expect(s.benchHours).toBe(32);
  });

  it('labels a full week as Fully Scheduled', () => {
    const days = Array.from({ length: 5 }, () => [{ kind: 'PROJECT' as const, hours: 8 }]);
    expect(summarizeWeek(40, days).label).toBe('Fully Scheduled (40h)');
  });

  it('labels mixed rows with deployed, training and bench', () => {
    const days = [[{ kind: 'PROJECT' as const, hours: 3 }], [{ kind: 'LEARNING' as const, hours: 2 }], [], [], []];
    const s = summarizeWeek(40, days);
    expect(s).toMatchObject({ deployedHours: 3, trainingHours: 2, benchHours: 35 });
    expect(s.label).toBe('Deployed: 3h · Training: 2h · Bench: 35h');
  });

  it('computes free hours per day without going negative', () => {
    expect(freeHoursForDay(40, [{ kind: 'PROJECT', hours: 5.5 }])).toBe(2.5);
    expect(freeHoursForDay(40, [{ kind: 'PROJECT', hours: 10 }])).toBe(0);
  });

  it('normalises any date to the Monday of its week', () => {
    expect(mondayOf('2026-12-16')).toBe('2026-12-14');
    expect(mondayOf('2026-12-20')).toBe('2026-12-14');
    expect(mondayOf('2026-12-14')).toBe('2026-12-14');
    expect(weekDays('2026-12-17')).toEqual(['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18']);
  });

  it('lists working days only', () => {
    expect(workingDaysBetween('2026-12-18', '2026-12-22')).toEqual(['2026-12-18', '2026-12-21', '2026-12-22']);
  });
});

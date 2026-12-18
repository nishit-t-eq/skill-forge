import { describe, expect, it } from 'vitest';
import {
  benchFigures,
  benchUtilizationQuerySchema,
  courseStats,
  daysOverdue,
  employeeProgressQuerySchema,
  exportFileName,
  percent,
} from './reports';

describe('report rules (ADR-019)', () => {
  it('counts whole days past the due date, and none once passed', () => {
    expect(daysOverdue('2026-12-11', '2026-12-18', 'IN_PROGRESS')).toBe(7);
    expect(daysOverdue('2026-12-18', '2026-12-18', 'IN_PROGRESS')).toBe(0);
    expect(daysOverdue('2026-12-11', '2026-12-18', 'PASSED')).toBe(0);
    expect(daysOverdue(null, '2026-12-18', 'NOT_STARTED')).toBe(0);
  });

  it('rounds percentages to one decimal and gives null for nothing', () => {
    expect(percent(1, 3)).toBe(33.3);
    expect(percent(0, 0)).toBeNull();
  });

  it('works out bench utilization from the matrix rules', () => {
    // The floating engineer: 24h project, 16h bench; 4h of training booked, 2h of it done.
    const f = benchFigures([
      { capacityHours: 8, blocks: [{ kind: 'PROJECT', hours: 8 }] },
      { capacityHours: 8, blocks: [{ kind: 'PROJECT', hours: 8 }] },
      { capacityHours: 8, blocks: [{ kind: 'PROJECT', hours: 8 }] },
      { capacityHours: 8, blocks: [{ kind: 'LEARNING', hours: 2, completed: true }] },
      { capacityHours: 8, blocks: [{ kind: 'LEARNING', hours: 2 }] },
    ]);
    expect(f).toEqual({
      capacityHours: 40,
      projectHours: 24,
      benchAvailableHours: 16,
      trainingScheduledHours: 4,
      trainingCompletedHours: 2,
      benchUnusedHours: 12,
      utilizationPct: 25,
    });
  });

  it('never goes above 100% when a project lands on booked training, and is null without bench time', () => {
    const over = benchFigures([{ capacityHours: 8, blocks: [{ kind: 'PROJECT', hours: 6 }, { kind: 'LEARNING', hours: 4 }] }]);
    expect(over).toMatchObject({ benchAvailableHours: 2, trainingScheduledHours: 4, utilizationPct: 100, benchUnusedHours: 0 });
    expect(benchFigures([{ capacityHours: 0, blocks: [] }]).utilizationPct).toBeNull();
  });

  it('summarises course effectiveness', () => {
    const s = courseStats([
      { status: 'PASSED', started: true, attempts: [{ number: 1, status: 'PASSED', score: 90 }] },
      { status: 'PASSED', started: true, attempts: [{ number: 1, status: 'FAILED', score: 60 }, { number: 2, status: 'PASSED', score: 85 }] },
      { status: 'IN_PROGRESS', started: true, attempts: [{ number: 1, status: 'IN_PROGRESS', score: null }] },
      { status: 'NOT_STARTED', started: false, attempts: [] },
    ]);
    expect(s).toEqual({
      enrollments: 4,
      started: 3,
      completed: 2,
      completionRatePct: 50,
      averageAttempts: 1.3,
      firstAttemptPassRatePct: 50,
      averageBestScore: 87.5,
    });
    expect(courseStats([])).toMatchObject({ enrollments: 0, completionRatePct: null, averageAttempts: null, averageBestScore: null });
  });

  it('names export files after the report and range', () => {
    expect(exportFileName('employee-progress', 'csv', { from: '2026-12-14', to: '2026-12-18' }, '2026-12-18')).toBe('employee-progress-2026-12-14-to-2026-12-18.csv');
    expect(exportFileName('audit-log', 'xlsx', {}, '2026-12-18')).toBe('audit-log-as-of-2026-12-18.xlsx');
  });

  it('validates report filters', () => {
    expect(benchUtilizationQuerySchema.safeParse({ from: '2026-12-18', to: '2026-12-14' }).success).toBe(false);
    expect(benchUtilizationQuerySchema.safeParse({ from: '2026-01-01', to: '2027-06-01' }).success).toBe(false);
    expect(benchUtilizationQuerySchema.parse({ from: '2026-12-14', to: '2026-12-18', onlyUnassigned: 'true', stack: '' })).toMatchObject({ onlyUnassigned: true, stack: undefined });
    expect(employeeProgressQuerySchema.parse({ status: '', managerId: '' })).toEqual({});
    expect(employeeProgressQuerySchema.safeParse({ status: 'LATE' }).success).toBe(false);
  });
});

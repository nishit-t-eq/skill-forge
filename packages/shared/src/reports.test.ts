import { describe, expect, it } from 'vitest';
import {
  activityPeriods,
  activityQuerySchema,
  countSummary,
  courseTimeAndIntegrity,
  currentDecision,
  exportFormatSchema,
  integrityReviewQuerySchema,
  mainIntegrityReasons,
  measuredSeconds,
  pdfLayout,
  periodStart,
  reviewOutcome,
  secondsToHours,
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

describe('integrity, activity and PDF rules (ADR-028)', () => {
  it('measures time spent: SCORM reported time, tests from start to hand-in, homework not at all', () => {
    const start = '2026-12-14T10:00:00Z';
    expect(measuredSeconds({ moduleType: 'ASSET_QUIZ', startedAt: start, submittedAt: '2026-12-14T10:15:00Z', scormSeconds: null })).toBe(900);
    expect(measuredSeconds({ moduleType: 'ASSET_QUIZ', startedAt: start, submittedAt: null, scormSeconds: null })).toBeNull();
    expect(measuredSeconds({ moduleType: 'SCORM_2004', startedAt: start, submittedAt: '2026-12-20T10:00:00Z', scormSeconds: 1800 })).toBe(1800);
    expect(measuredSeconds({ moduleType: 'SCORM_12', startedAt: start, submittedAt: null, scormSeconds: 0 })).toBeNull();
    expect(measuredSeconds({ moduleType: 'HOMEWORK_HELPER', startedAt: start, submittedAt: '2026-12-16T10:00:00Z', scormSeconds: null })).toBeNull();
    expect(secondsToHours(900)).toBe(0.25);
  });

  it('averages time per person and counts flagged proctored attempts', () => {
    const r = courseTimeAndIntegrity([
      { enrollmentId: 'a', seconds: 1800, verdict: 'CLEAN' },
      { enrollmentId: 'a', seconds: 1800, verdict: 'REVIEW' },
      { enrollmentId: 'b', seconds: 1800, verdict: 'INVALID' },
      { enrollmentId: 'c', seconds: null, verdict: 'CLEAN' },
      { enrollmentId: 'd', seconds: 900, verdict: null },
    ]);
    // a: 1h, b: 0.5h, d: 0.25h → 0.58h. Flagged 2 of 4 proctored.
    expect(r).toEqual({ averageTimeSpentHours: 0.58, proctoredAttempts: 4, integrityFlagRatePct: 50 });
    expect(courseTimeAndIntegrity([])).toEqual({ averageTimeSpentHours: null, proctoredAttempts: 0, integrityFlagRatePct: null });
  });

  it('takes the latest decision that is not a note as the outcome', () => {
    const d = [{ action: 'APPROVE_PASS' }, { action: 'VOID' }, { action: 'NOTE' }];
    expect(currentDecision(d)).toEqual({ action: 'VOID' });
    expect(reviewOutcome(currentDecision(d))).toBe('VOID');
    expect(reviewOutcome(currentDecision([{ action: 'NOTE' }]))).toBe('WAITING');
  });

  it('names the main integrity reasons, most points first', () => {
    const reasons = mainIntegrityReasons([
      { rule: 'FOCUS_LOST', label: 'x', count: 3, pointsLost: 10 },
      { rule: 'PASTE_DETECTED', label: 'x', count: 1, pointsLost: 25 },
      { rule: 'TAB_AWAY_TOTAL_SECONDS', label: 'x', count: 15, pointsLost: 0 },
      { rule: 'COPY_DETECTED', label: 'x', count: 1, pointsLost: 5 },
      { rule: 'BLOCKED_ACTION', label: 'x', count: 2, pointsLost: 4 },
    ]);
    expect(reasons).toEqual(['Tried to paste (1×)', 'Left the exam window (3×)', 'Tried to copy or cut (1×)']);
    expect(mainIntegrityReasons([{ rule: 'TAB_AWAY_TOTAL_SECONDS', label: 'x', count: 15, pointsLost: 0 }])).toEqual(['Time away from the exam (15 s)']);
    expect(countSummary(['REVIEW', 'INVALID', 'REVIEW'], ['REVIEW', 'INVALID', 'CLEAN'], { REVIEW: 'Review', INVALID: 'Invalid' })).toBe('Review 2, Invalid 1');
    expect(countSummary([], ['REVIEW'], {})).toBe('none');
  });

  it('splits a range into days, weeks from Monday and calendar months, clipped to the range', () => {
    expect(activityPeriods('2026-12-16', '2026-12-18', 'day').map((p) => p.from)).toEqual(['2026-12-16', '2026-12-17', '2026-12-18']);
    expect(activityPeriods('2026-12-16', '2026-12-29', 'week')).toEqual([
      { from: '2026-12-16', to: '2026-12-20', label: 'Week of 2026-12-14' },
      { from: '2026-12-21', to: '2026-12-27', label: 'Week of 2026-12-21' },
      { from: '2026-12-28', to: '2026-12-29', label: 'Week of 2026-12-28' },
    ]);
    expect(activityPeriods('2026-11-15', '2027-01-10', 'month')).toEqual([
      { from: '2026-11-15', to: '2026-11-30', label: 'November 2026' },
      { from: '2026-12-01', to: '2026-12-31', label: 'December 2026' },
      { from: '2027-01-01', to: '2027-01-10', label: 'January 2027' },
    ]);
    expect(periodStart('2026-12-18', 'week')).toBe('2026-12-14');
    expect(periodStart('2026-12-18', 'month')).toBe('2026-12-01');
  });

  it('picks the PDF columns and page orientation', () => {
    const c = (key: string, pdf?: boolean) => ({ key, label: key, kind: 'text' as const, ...(pdf ? { pdf } : {}) });
    expect(pdfLayout([c('a'), c('b')])).toMatchObject({ landscape: false, omitted: 0 });
    const wide = pdfLayout([c('a', true), c('b', true), c('c', true), c('d', true), c('e', true), c('f', true), c('g', true), c('h')]);
    expect(wide).toMatchObject({ landscape: true, omitted: 1 });
    expect(wide.columns.map((x) => x.key)).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
  });

  it('validates the integrity and activity filters', () => {
    expect(activityQuerySchema.parse({ from: '2026-12-01', to: '2026-12-31' }).groupBy).toBe('week');
    expect(activityQuerySchema.safeParse({ from: '2026-01-01', to: '2027-06-01', groupBy: 'day' }).success).toBe(false);
    expect(activityQuerySchema.safeParse({ from: '2026-12-01', to: '2026-12-31', groupBy: 'year' }).success).toBe(false);
    expect(integrityReviewQuerySchema.safeParse({ from: '2026-12-01' }).success).toBe(false);
    expect(integrityReviewQuerySchema.parse({ from: '2026-12-01', to: '2026-12-31', verdict: '', outcome: 'WAITING' })).toMatchObject({ verdict: undefined, outcome: 'WAITING' });
    expect(exportFormatSchema.parse({ format: 'pdf' })).toEqual({ format: 'pdf' });
  });
});

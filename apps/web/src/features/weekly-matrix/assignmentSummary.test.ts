import { assignmentSummary } from './AssignBundleDrawer';

describe('assignmentSummary', () => {
  it('reports booked hours and skipped days for one employee', () => {
    const text = assignmentSummary('AI-TOOL-USAGE', [
      {
        userId: 'u1',
        fullName: 'RAVI KUMAR SHAH',
        assignmentId: 'a1',
        bookedDays: 2,
        bookedHours: 8,
        skipped: [
          { date: '2026-12-14', reason: 'NO_BENCH_TIME', freeHours: 0 },
          { date: '2026-12-15', reason: 'NO_BENCH_TIME', freeHours: 0 },
        ],
      },
    ]);
    expect(text).toBe('Assigned “AI-TOOL-USAGE” to RAVI KUMAR SHAH: 8h over 2 days. 2 days without bench time skipped.');
  });

  it('totals several employees', () => {
    const r = { assignmentId: 'a', bookedDays: 1, bookedHours: 2, skipped: [] };
    expect(assignmentSummary('X', [{ ...r, userId: 'a', fullName: 'A' }, { ...r, userId: 'b', fullName: 'B' }])).toBe(
      'Assigned “X” to 2 employees: 4h in total.',
    );
  });
});

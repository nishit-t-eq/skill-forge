import type { AssignmentResult } from '@skillforge/shared';
import { assignmentSummary } from './AssignBundleDrawer';

const result = (over: Partial<AssignmentResult>): AssignmentResult => ({
  userId: 'u1',
  fullName: 'RAVI KUMAR SHAH',
  assignmentId: 'a1',
  requiredHours: 6,
  scheduledHours: 6,
  shortfallHours: 0,
  finishDate: '2026-12-18',
  searchedUntil: '2027-06-13',
  bookedDays: 2,
  lateForDue: false,
  ...over,
});

describe('assignmentSummary', () => {
  it('reports hours and the finish date for one employee', () => {
    expect(assignmentSummary('ENG-ONBOARD-01', [result({})])).toBe(
      'Assigned “ENG-ONBOARD-01” to RAVI KUMAR SHAH: 6h of training, finishing Fri, Dec 18.',
    );
    expect(assignmentSummary('X', [result({ lateForDue: true })])).toMatch(/This is after the due date\.$/);
  });

  it('gives the last finish date for several employees and counts late ones', () => {
    const text = assignmentSummary('X', [
      result({ userId: 'a', fullName: 'A', finishDate: '2026-12-18' }),
      result({ userId: 'b', fullName: 'B', finishDate: '2027-01-05', lateForDue: true }),
    ]);
    expect(text).toBe('Assigned “X” to 2 employees. The last one finishes Tue, Jan 5. 1 of them finishes after the due date.');
  });
});

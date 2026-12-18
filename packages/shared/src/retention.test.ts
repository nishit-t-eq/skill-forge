import { describe, expect, it } from 'vitest';
import { auditLogFloor, monthsBefore, purgePhrase, retentionCutoff, retentionPurgeSchema, retentionWindowsFor } from './index';

describe('retention cutoffs', () => {
  it('counts whole months back from today, in UTC dates', () => {
    expect(retentionCutoff('5y', '2026-12-18')).toBe('2021-12-18');
    expect(retentionCutoff('1y', '2026-12-18')).toBe('2025-12-18');
    expect(retentionCutoff('6m', '2026-12-18')).toBe('2026-06-18');
    expect(retentionCutoff('3m', '2027-01-15')).toBe('2026-10-15');
  });
  it('uses the last day of a shorter month', () => {
    expect(monthsBefore('2026-05-31', 3)).toBe('2026-02-28');
    expect(monthsBefore('2028-02-29', 12)).toBe('2027-02-28');
  });
  it('never offers less than a year for the audit log', () => {
    expect(retentionWindowsFor('audit_logs')).toEqual(['5y', '3y', '1y']);
    expect(retentionWindowsFor('domain_events')).toContain('3m');
    expect(auditLogFloor('2026-12-18')).toBe('2025-12-18');
  });
});

describe('purge confirmation', () => {
  it('builds the exact phrase to type', () => {
    expect(purgePhrase('attempt_events', '2021-12-18')).toBe('PURGE ATTEMPT_EVENTS BEFORE 2021-12-18');
  });
  it('needs the tick box and a password; archive is on unless turned off', () => {
    const base = { dataClass: 'audit_logs', window: '1y', cutoffDate: '2025-12-18', phrase: 'x', password: 'secret' };
    expect(retentionPurgeSchema.safeParse(base).success).toBe(false);
    expect(retentionPurgeSchema.parse({ ...base, acknowledged: true }).archive).toBe(true);
    expect(retentionPurgeSchema.safeParse({ ...base, acknowledged: true, password: '' }).success).toBe(false);
  });
});

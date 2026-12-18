import { describe, expect, it } from 'vitest';
import {
  apiKeyStatus,
  createApiKeySchema,
  resourceSyncRecordProblems,
  resourceSyncRecordSchema,
  resourceSyncRecordWarnings,
  updateWebhookSchema,
  webhookRetryDelayMinutes,
  webhookUrlProblem,
} from './integrations';

const record = (over: Record<string, unknown> = {}) =>
  resourceSyncRecordSchema.parse({ employee_email: 'ravi@skillforge.test', week_start: '2026-12-14', model: 'FLOATING', daily_allocations: [], ...over });

describe('integration rules (ADR-023)', () => {
  it('retries webhooks after 1m, 5m, 30m, 2h and 6h, then gives up', () => {
    expect([1, 2, 3, 4, 5, 6].map(webhookRetryDelayMinutes)).toEqual([1, 5, 30, 120, 360, null]);
    expect(webhookRetryDelayMinutes(0)).toBeNull();
  });

  it('accepts https addresses only, and http://localhost only when allowed', () => {
    const prod = { allowHttpLocalhost: false };
    expect(webhookUrlProblem('https://hooks.skillforge.test/skillforge', prod)).toBeNull();
    expect(webhookUrlProblem('http://hooks.skillforge.test/', prod)).toMatch(/https/);
    expect(webhookUrlProblem('http://localhost:4000/hook', prod)).toMatch(/https/);
    expect(webhookUrlProblem('http://localhost:4000/hook', { allowHttpLocalhost: true })).toBeNull();
    expect(webhookUrlProblem('https://user:secret@hooks.skillforge.test/', prod)).toMatch(/user name/);
    expect(webhookUrlProblem('not a url', prod)).toMatch(/full address/);
  });

  it('works out an API key status', () => {
    const now = new Date('2026-12-18T12:00:00Z');
    expect(apiKeyStatus(null, null, now)).toBe('ACTIVE');
    expect(apiKeyStatus(null, '2026-12-18T11:59:59Z', now)).toBe('EXPIRED');
    expect(apiKeyStatus('2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z', now)).toBe('REVOKED');
    expect(createApiKeySchema.safeParse({ name: 'HR', scopes: ['payroll:write'] }).success).toBe(false);
    expect(createApiKeySchema.parse({ name: ' HR ', scopes: ['training-status:read'], expiresOn: '2027-06-30' }).name).toBe('HR');
    expect(updateWebhookSchema.safeParse({}).success).toBe(false);
  });

  it('checks a resource-sync record against its week', () => {
    expect(resourceSyncRecordProblems(record({ daily_allocations: [{ date: '2026-12-20', project: 'Northwind', hours: 4 }] }))).toEqual([]);
    expect(resourceSyncRecordProblems(record({ week_start: '2026-12-16' }))).toEqual(['week_start 2026-12-16 is not a Monday']);
    expect(resourceSyncRecordProblems(record({ daily_allocations: [{ date: '2026-12-21', project: 'Northwind', hours: 4 }] }))[0]).toMatch(/outside the week/);
    expect(resourceSyncRecordProblems(record({ daily_allocations: [{ date: '2026-12-14', project: 'A', hours: 16 }, { date: '2026-12-14', project: 'B', hours: 9 }] }))[0]).toMatch(/25 hours/);
    expect(resourceSyncRecordSchema.safeParse({ employee_email: 'ravi@skillforge.test', week_start: '2026-02-30', model: 'BENCH', daily_allocations: [] }).success).toBe(false);
    expect(resourceSyncRecordSchema.safeParse({ employee_email: 'ravi@skillforge.test', week_start: '2026-12-14', model: 'BENCH', daily_allocations: [], note: 'x' }).success).toBe(false);
  });

  it('warns when deployed_hours does not match the allocations, and that bench_hours is worked out', () => {
    const rec = record({ deployed_hours: 10, bench_hours: 30, daily_allocations: [{ date: '2026-12-14', project: 'Northwind', hours: 6 }] });
    const warnings = resourceSyncRecordWarnings(rec);
    expect(warnings[0]).toMatch(/deployed_hours is 10 but the daily allocations add up to 6/);
    expect(warnings[1]).toMatch(/bench_hours is not stored/);
    expect(resourceSyncRecordWarnings(record({ deployed_hours: 6, daily_allocations: [{ date: '2026-12-14', project: 'Northwind', hours: 6 }] }))).toEqual([]);
  });
});

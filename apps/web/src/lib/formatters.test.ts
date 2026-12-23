import { afterEach, describe, expect, it } from 'vitest';
import { makeUser } from '@/test/session';
import { useAuthStore } from './authStore';
import { formatInstantDate, todayIso } from './formatters';

/** Business dates in the browser follow the company time zone from the session (ADR-030). */
describe('company dates in the browser', () => {
  afterEach(() => useAuthStore.getState().clear());
  const lateEveningUtc = new Date('2026-12-22T20:00:00Z');

  it('uses the company zone for today once signed in', () => {
    useAuthStore.getState().setSession('t', makeUser('MANAGER', { companyTimeZone: 'Asia/Kolkata' }));
    expect(todayIso(lateEveningUtc)).toBe('2026-12-23');
    useAuthStore.getState().setSession('t', makeUser('MANAGER', { companyTimeZone: 'Europe/London' }));
    expect(todayIso(lateEveningUtc)).toBe('2026-12-22');
    expect(todayIso(lateEveningUtc, 'Asia/Kolkata')).toBe('2026-12-23');
  });

  it('shows the company date of a timestamp', () => {
    expect(formatInstantDate('2026-12-22T20:00:00Z', 'Asia/Kolkata')).toBe('Dec 23, 2026');
    expect(formatInstantDate('2026-12-22T20:00:00Z', 'UTC')).toBe('Dec 22, 2026');
  });
});

describe('report default range', () => {
  afterEach(() => useAuthStore.getState().clear());

  it('counts the last 30 days back from the company date', async () => {
    const { last30Days } = await import('@/features/reports/ReportsPage');
    useAuthStore.getState().setSession('t', makeUser('LND_ADMIN', { companyTimeZone: 'Asia/Kolkata' }));
    expect(last30Days(new Date('2026-12-22T20:00:00Z'))).toEqual({ from: '2026-11-24', to: '2026-12-23' });
  });
});

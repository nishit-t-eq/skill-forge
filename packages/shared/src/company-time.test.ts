import { describe, expect, it } from 'vitest';
import { companyTimeZoneSchema, dateInZone, endOfDayInZone, isValidTimeZone, startOfDayInZone, timeZoneNames, zoneOffsetMs } from './company-time';

describe('company time zone helpers (ADR-030)', () => {
  describe('Asia/Kolkata (UTC+5:30, no DST)', () => {
    const tz = 'Asia/Kolkata';
    it('moves to the next date at 18:30 UTC, not at UTC midnight', () => {
      expect(dateInZone('2026-12-22T18:29:59Z', tz)).toBe('2026-12-22');
      expect(dateInZone('2026-12-22T18:30:00Z', tz)).toBe('2026-12-23');
      expect(dateInZone('2026-12-22T20:00:00Z', tz)).toBe('2026-12-23');
      // Between midnight and 05:30 in India UTC is still on the previous date.
      expect(dateInZone('2026-12-22T23:59:00Z', tz)).toBe('2026-12-23');
      expect(dateInZone('2026-12-23T00:00:00Z', tz)).toBe('2026-12-23');
    });

    it('gives the start and end of a company day as UTC instants', () => {
      expect(startOfDayInZone('2026-12-23', tz).toISOString()).toBe('2026-12-22T18:30:00.000Z');
      expect(endOfDayInZone('2026-12-23', tz).toISOString()).toBe('2026-12-23T18:30:00.000Z');
      expect(endOfDayInZone('2026-12-31', tz).toISOString()).toBe('2026-12-31T18:30:00.000Z');
      expect(zoneOffsetMs(new Date('2026-06-01T00:00:00Z'), tz)).toBe(5.5 * 3600_000);
    });
  });

  describe('Europe/London (DST)', () => {
    const tz = 'Europe/London';
    it('follows GMT in winter and BST in summer', () => {
      expect(dateInZone('2026-12-22T23:30:00Z', tz)).toBe('2026-12-22');
      expect(dateInZone('2026-07-01T23:30:00Z', tz)).toBe('2026-07-02');
      expect(startOfDayInZone('2026-12-23', tz).toISOString()).toBe('2026-12-23T00:00:00.000Z');
      expect(startOfDayInZone('2026-07-02', tz).toISOString()).toBe('2026-07-01T23:00:00.000Z');
    });

    it('handles the days the clocks change (23 and 25 hour days)', () => {
      // 2026-03-29: clocks go forward at 01:00 GMT. 2026-10-25: back at 02:00 BST.
      expect(startOfDayInZone('2026-03-29', tz).toISOString()).toBe('2026-03-29T00:00:00.000Z');
      expect(endOfDayInZone('2026-03-29', tz).toISOString()).toBe('2026-03-29T23:00:00.000Z');
      expect(startOfDayInZone('2026-10-25', tz).toISOString()).toBe('2026-10-24T23:00:00.000Z');
      expect(endOfDayInZone('2026-10-25', tz).toISOString()).toBe('2026-10-26T00:00:00.000Z');
    });
  });

  it('starts a day whose midnight does not exist at its first moment (America/Santiago)', () => {
    // Chile moves clocks forward at 00:00 on 2026-09-06: the day starts at 01:00 local (04:00 UTC).
    const start = startOfDayInZone('2026-09-06', 'America/Santiago');
    expect(dateInZone(start, 'America/Santiago')).toBe('2026-09-06');
    expect(dateInZone(start.getTime() - 1, 'America/Santiago')).toBe('2026-09-05');
  });

  it('starts and ends every day of a year in a DST zone on that day', () => {
    for (const tz of ['Europe/London', 'America/New_York', 'Australia/Sydney', 'Asia/Kolkata', 'UTC']) {
      let day = '2026-01-01';
      for (let i = 0; i < 365; i++) {
        const start = startOfDayInZone(day, tz);
        const end = endOfDayInZone(day, tz);
        expect(dateInZone(start, tz)).toBe(day);
        expect(dateInZone(start.getTime() - 1, tz) < day).toBe(true);
        expect(dateInZone(end.getTime() - 1, tz)).toBe(day);
        day = dateInZone(end, tz);
      }
    }
  });

  it('accepts IANA names only', () => {
    expect(isValidTimeZone('Asia/Kolkata')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus_Mons')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
    expect(companyTimeZoneSchema.safeParse({ timeZone: ' Europe/London ' })).toEqual({ success: true, data: { timeZone: 'Europe/London' } });
    expect(companyTimeZoneSchema.safeParse({ timeZone: 'Nowhere/Town' }).success).toBe(false);
    const names = timeZoneNames();
    expect(names[0]).toBe('UTC');
    expect(names).toContain('Asia/Kolkata');
    expect(names).toContain('Europe/London');
  });
});

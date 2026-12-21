import { afterEach, describe, expect, it } from 'vitest';
import { TEST_NOW } from '../test/setup-clock';
import { clock } from './clock';

describe('server clock', () => {
  afterEach(() => clock.pin(TEST_NOW));

  it('is pinned inside the demo week for every test', () => {
    expect(clock.isPinned()).toBe(true);
    expect(clock.todayUtc()).toBe('2026-12-16');
  });

  it('keeps moving forward from the pinned moment', async () => {
    clock.pin('2027-03-01T00:00:00Z');
    const a = clock.ms();
    await new Promise((r) => setTimeout(r, 20));
    expect(clock.ms()).toBeGreaterThan(a);
    expect(clock.now().toISOString().slice(0, 10)).toBe('2027-03-01');
  });

  it('goes back to the real time on reset and refuses an invalid pin', () => {
    clock.reset();
    expect(clock.isPinned()).toBe(false);
    expect(Math.abs(clock.ms() - Date.now())).toBeLessThan(5);
    expect(() => clock.pin('not a date')).toThrow(/invalid time/);
  });
});

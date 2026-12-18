import { describe, expect, it } from 'vitest';
import { EMAIL_MAX_TRIES, emailRetryDelayMinutes, notificationSettingsSchema } from './index';

describe('emailRetryDelayMinutes', () => {
  it('backs off over about an hour, then gives up', () => {
    const delays = [1, 2, 3, 4].map(emailRetryDelayMinutes);
    expect(delays).toEqual([1, 5, 15, 40]);
    expect(delays.reduce((a, b) => (a ?? 0) + (b ?? 0), 0)).toBeGreaterThanOrEqual(60);
    expect(emailRetryDelayMinutes(EMAIL_MAX_TRIES)).toBeNull();
    expect(emailRetryDelayMinutes(0)).toBeNull();
  });
});

describe('notificationSettingsSchema', () => {
  it('takes one yes or no choice and nothing else', () => {
    expect(notificationSettingsSchema.parse({ emailTraining: false })).toEqual({ emailTraining: false });
    expect(notificationSettingsSchema.safeParse({ emailTraining: 'no' }).success).toBe(false);
    expect(notificationSettingsSchema.safeParse({ emailTraining: true, other: 1 }).success).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { exceedsQuota, storageUsageLabel } from './content';

const GB = 1024 ** 3;

describe('company storage quota', () => {
  it('allows uploads up to the quota and refuses past it', () => {
    expect(exceedsQuota(49 * GB, GB, 50 * GB)).toBe(false);
    expect(exceedsQuota(49 * GB, GB + 1, 50 * GB)).toBe(true);
  });

  it('has no limit when the quota is zero or not set', () => {
    expect(exceedsQuota(500 * GB, GB, 0)).toBe(false);
    expect(exceedsQuota(500 * GB, GB, null)).toBe(false);
  });

  it('shows used space in plain words', () => {
    expect(storageUsageLabel({ usedBytes: 12.44 * GB, quotaBytes: 50 * GB })).toBe('12.4 GB of 50 GB used');
    expect(storageUsageLabel({ usedBytes: 0, quotaBytes: 50 * GB })).toBe('0 GB of 50 GB used');
    expect(storageUsageLabel({ usedBytes: 1024, quotaBytes: 50 * GB })).toBe('< 0.1 GB of 50 GB used');
    expect(storageUsageLabel({ usedBytes: 250.4 * GB, quotaBytes: null })).toBe('250 GB used');
  });
});

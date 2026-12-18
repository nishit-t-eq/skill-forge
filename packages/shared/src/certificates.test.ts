import { describe, expect, it } from 'vitest';
import {
  addMonthsUtc,
  canIssueCertificate,
  certificateConfigSchema,
  certificateSettingLabel,
  certificateStatus,
  courseConfigSchema,
  defaultCertificateFor,
  DEFAULT_ROLE_PERMISSIONS,
  revokeCertificateSchema,
} from './index';

describe('certificate setting', () => {
  it('is on for a new Quiz and off for other types', () => {
    expect(defaultCertificateFor('ASSET_QUIZ')).toEqual({ enabled: true, validMonths: null });
    expect(defaultCertificateFor('PRACTICE_TEST')).toBeNull();
    expect(defaultCertificateFor('FLASHCARDS')).toBeNull();
    expect(defaultCertificateFor('GUIDED_LEARNING')).toBeNull();
  });

  it('cannot be used by a Practice Test', () => {
    expect(canIssueCertificate('PRACTICE_TEST')).toBe(false);
    expect(canIssueCertificate('ASSET_QUIZ')).toBe(true);
    expect(canIssueCertificate('FLASHCARDS')).toBe(true);
  });

  it('allows 1 to 120 months, or never expires', () => {
    expect(certificateConfigSchema.safeParse({ enabled: true, validMonths: null }).success).toBe(true);
    expect(certificateConfigSchema.safeParse({ enabled: true, validMonths: 1 }).success).toBe(true);
    expect(certificateConfigSchema.safeParse({ enabled: true, validMonths: 120 }).success).toBe(true);
    expect(certificateConfigSchema.safeParse({ enabled: true, validMonths: 0 }).success).toBe(false);
    expect(certificateConfigSchema.safeParse({ enabled: true, validMonths: 121 }).success).toBe(false);
    expect(certificateConfigSchema.safeParse({ enabled: true, validMonths: 1.5 }).success).toBe(false);
  });

  it('defaults to off in a course configuration saved by an older screen', () => {
    expect(courseConfigSchema.parse({ contentItems: [] }).certificate).toBeNull();
  });

  it('reads as plain words', () => {
    expect(certificateSettingLabel(null)).toBe('Off');
    expect(certificateSettingLabel({ enabled: false, validMonths: 12 })).toBe('Off');
    expect(certificateSettingLabel({ enabled: true, validMonths: null })).toBe('On, never expires');
    expect(certificateSettingLabel({ enabled: true, validMonths: 1 })).toBe('On, valid for 1 month');
    expect(certificateSettingLabel({ enabled: true, validMonths: 24 })).toBe('On, valid for 24 months');
  });
});

describe('addMonthsUtc', () => {
  it('keeps the day and time', () => {
    expect(addMonthsUtc(new Date('2026-12-16T10:00:00Z'), 12).toISOString()).toBe('2027-12-16T10:00:00.000Z');
    expect(addMonthsUtc(new Date('2026-11-30T08:00:00Z'), 3).toISOString()).toBe('2027-02-28T08:00:00.000Z');
  });

  it('uses the last day of a shorter month', () => {
    expect(addMonthsUtc(new Date('2027-01-31T00:00:00Z'), 1).toISOString()).toBe('2027-02-28T00:00:00.000Z');
    expect(addMonthsUtc(new Date('2028-01-31T00:00:00Z'), 1).toISOString()).toBe('2028-02-29T00:00:00.000Z');
  });
});

describe('certificateStatus', () => {
  const now = new Date('2026-12-18T12:00:00Z');
  it('is valid, expired or revoked', () => {
    expect(certificateStatus(null, null, now)).toBe('VALID');
    expect(certificateStatus(null, '2027-01-01T00:00:00Z', now)).toBe('VALID');
    expect(certificateStatus(null, '2026-12-18T12:00:00Z', now)).toBe('EXPIRED');
    expect(certificateStatus('2026-12-17T00:00:00Z', '2026-01-01T00:00:00Z', now)).toBe('REVOKED');
  });
});

describe('revokeCertificateSchema', () => {
  it('needs a reason of 5 to 255 characters', () => {
    expect(revokeCertificateSchema.safeParse({ reason: 'oops' }).success).toBe(false);
    expect(revokeCertificateSchema.safeParse({ reason: '   no   ' }).success).toBe(false);
    expect(revokeCertificateSchema.safeParse({ reason: 'Passed by mistake' }).success).toBe(true);
    expect(revokeCertificateSchema.safeParse({ reason: 'x'.repeat(256) }).success).toBe(false);
  });
});

describe('certificate permissions', () => {
  it('gives the register to admins, managers and auditors, and revoking to admins only', () => {
    for (const role of ['SUPER_ADMIN', 'LND_ADMIN', 'MANAGER', 'AUDITOR'] as const)
      expect(DEFAULT_ROLE_PERMISSIONS[role]).toContain('certificate:register');
    expect(DEFAULT_ROLE_PERMISSIONS.EMPLOYEE).not.toContain('certificate:register');
    expect(DEFAULT_ROLE_PERMISSIONS.EMPLOYEE).toContain('certificate:read');
    for (const role of ['MANAGER', 'AUDITOR', 'EMPLOYEE'] as const)
      expect(DEFAULT_ROLE_PERMISSIONS[role]).not.toContain('certificate:revoke');
    expect(DEFAULT_ROLE_PERMISSIONS.LND_ADMIN).toContain('certificate:revoke');
  });
});

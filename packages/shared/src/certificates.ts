import { z } from 'zod';
import type { ModuleTypeCode } from './content';

/** Certificates (master spec section 12, ADR-018). */

export const CERTIFICATE_MIN_MONTHS = 1;
export const CERTIFICATE_MAX_MONTHS = 120;

/**
 * Per-course setting "Issue a certificate when passed", frozen into each published version.
 * `validMonths` null means the certificate never expires.
 */
export const certificateConfigSchema = z.object({
  enabled: z.boolean(),
  validMonths: z.number().int().min(CERTIFICATE_MIN_MONTHS).max(CERTIFICATE_MAX_MONTHS).nullable(),
});
export type CertificateConfig = z.infer<typeof certificateConfigSchema>;

/** Course types that can issue a certificate. A Practice Test is for practice only. */
export const canIssueCertificate = (moduleType: ModuleTypeCode | string): boolean => moduleType !== 'PRACTICE_TEST';

/** The setting a new course starts with: on for a Quiz, off for every other type. */
export const defaultCertificateFor = (moduleType: ModuleTypeCode | string): CertificateConfig | null =>
  moduleType === 'ASSET_QUIZ' ? { enabled: true, validMonths: null } : null;

/** "Off", "On, never expires" or "On, valid for 24 months", for the change summary and screens. */
export function certificateSettingLabel(c: CertificateConfig | null | undefined): string {
  if (!c?.enabled) return 'Off';
  if (c.validMonths == null) return 'On, never expires';
  return `On, valid for ${c.validMonths} month${c.validMonths === 1 ? '' : 's'}`;
}

/** The same calendar day `months` later in UTC; a day the month lacks becomes its last day (Jan 31 + 1 = Feb 28). */
export function addMonthsUtc(from: Date, months: number): Date {
  const d = new Date(from.getTime());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

export const CERTIFICATE_STATUSES = ['VALID', 'EXPIRED', 'REVOKED'] as const;
export type CertificateStatus = (typeof CERTIFICATE_STATUSES)[number];

export const CERTIFICATE_STATUS_LABELS: Record<CertificateStatus, string> = {
  VALID: 'Valid',
  EXPIRED: 'Expired',
  REVOKED: 'Revoked',
};

/** Revoked wins over expired; a certificate expires at the start of its expiry moment. */
export function certificateStatus(revokedAt: Date | string | null, expiresAt: Date | string | null, now: Date = new Date()): CertificateStatus {
  if (revokedAt) return 'REVOKED';
  if (expiresAt && new Date(expiresAt).getTime() <= now.getTime()) return 'EXPIRED';
  return 'VALID';
}

/**
 * Whether the stored signature still matches the certificate: VALID; MISMATCH when the record was
 * changed after it was signed; UNKNOWN_KEY when it was signed with a signing secret this server no
 * longer has, so it cannot be checked.
 */
export type SignatureCheck = 'VALID' | 'MISMATCH' | 'UNKNOWN_KEY';

export const revokeCertificateSchema = z.object({
  reason: z.string().trim().min(5, 'Give a reason of at least 5 characters').max(255),
});
export type RevokeCertificateInput = z.infer<typeof revokeCertificateSchema>;

export const certificateListQuerySchema = z.object({
  status: z.enum(CERTIFICATE_STATUSES).optional(),
  courseId: z.string().uuid().optional(),
  /** Part of a name or employee code. */
  q: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export type CertificateListQuery = z.infer<typeof certificateListQuerySchema>;

/** The signed record (spec 12.1, without the email address). */
export interface CertificatePayload {
  version: '1.0';
  credential_uuid: string;
  issued_at: string;
  expires_at: string | null;
  recipient: { user_id: string; full_name: string; employee_code: string | null };
  achievement: {
    course_id: string;
    course_title: string;
    course_version: number;
    module_type: string;
    score: number | null;
    passing_score: number | null;
    hours_earned: number;
  };
  /** The exam integrity verdict of the passing attempt (CLEAN, or REVIEW when a reviewer approved it); null when not proctored. */
  evidence: { enrollment_id: string; attempt_id: string | null; integrity_verdict: string | null };
  issuer: { tenant_id: string; name: string; verification_base_url: string };
}

// ---------- Response types ----------

/** A certificate as the owner, managers in scope, L&D, Super Admins and Auditors see it. */
export interface CertificateItem {
  id: string;
  credentialUuid: string;
  recipient: { id: string; fullName: string };
  course: { id: string; title: string };
  versionNumber: number;
  issuedAt: string;
  expiresAt: string | null;
  status: CertificateStatus;
  revokedAt: string | null;
  revokeReason: string | null;
  /** Path of the public verification page, e.g. /verify/<uuid>. */
  verifyPath: string;
  /** The course was marked complete by hand by L&D (completion source MANUAL), not passed by the learner. */
  completedByHand: boolean;
}

export interface CertificateListResponse {
  items: CertificateItem[];
  total: number;
  /** Courses that have certificates the viewer can see, for the course filter. */
  courses: { id: string; title: string }[];
}

/** What anyone with the link sees on the public verification page. Nothing more. */
export interface PublicCertificate {
  credentialUuid: string;
  fullName: string;
  courseTitle: string;
  courseVersion: number;
  issuedAt: string;
  expiresAt: string | null;
  status: CertificateStatus;
  revokedAt: string | null;
  issuerName: string;
  signature: SignatureCheck;
  /** The course was marked complete by L&D rather than through the course's own assessment. */
  completedByHand: boolean;
}

/** How a hand-marked completion is described: on the register (short) and on the certificate pages. */
export const COMPLETED_BY_HAND_LABEL = 'Completed by hand';
export const MARKED_COMPLETE_BY_LND = 'Marked complete by L&D';
export const MARKED_COMPLETE_BY_LND_DETAIL =
  "The company's Learning & Development team recorded this course as complete, rather than it being completed through the course's own assessment.";

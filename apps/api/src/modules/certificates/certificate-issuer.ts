import { addMonthsUtc, canIssueCertificate, type CertificateConfig, type CertificatePayload } from '@skillforge/shared';
import { randomUUID } from 'node:crypto';
import type { UowContext } from '../../common/unit-of-work';
import type { AppConfig } from '../../config/config';
import { newId } from '../../db/ids';
import { signingKeyId, signPayload } from './certificate-signing';

/** What the issuer needs to know about the enrollment that was just passed. */
export interface IssueInput {
  enrollmentId: string;
  tenantId: string;
  userId: string;
  course: { id: string; title: string };
  version: {
    id: string;
    number: number;
    moduleType: string;
    passingScore: number | null;
    estimatedHours: number;
    /** The setting frozen into the version the employee took (ADR-018). */
    certificate: CertificateConfig | null;
  };
  /** The passing attempt, for a course with a test. */
  attemptId: string | null;
  now: Date;
}

export interface IssuedCertificate {
  id: string;
  credentialUuid: string;
}

export interface CertificateIssuerOptions {
  secret: string;
  /** The app address, e.g. https://skillforge.example.com (from SERVER_NAME). */
  appBaseUrl: string;
}

/** The public verification page of a certificate. */
export const verifyPathFor = (credentialUuid: string) => `/verify/${credentialUuid}`;

/**
 * Issues a certificate when an enrollment is passed (master spec 12.1, ADR-018). Runs inside the unit of
 * work that marks the enrollment PASSED, so the certificate exists exactly when the pass does.
 */
export class CertificateIssuer {
  constructor(private readonly opts: CertificateIssuerOptions) {}

  static fromConfig(config: Pick<AppConfig, 'CERT_SIGNING_SECRET' | 'APP_BASE_URL'>): CertificateIssuer {
    return new CertificateIssuer({ secret: config.CERT_SIGNING_SECRET, appBaseUrl: config.APP_BASE_URL });
  }

  get appBaseUrl(): string {
    return this.opts.appBaseUrl;
  }

  /**
   * Returns the new certificate, or null when the version issues none or this enrollment already has one
   * that is not revoked. A revoked one does not block a new one: an L&D Admin can change a review decision
   * back to pass after the certificate was revoked (TD-47); the revoked one stays as history.
   */
  async issue(ctx: UowContext, input: IssueInput): Promise<IssuedCertificate | null> {
    const setting = input.version.certificate;
    if (!setting?.enabled || !canIssueCertificate(input.version.moduleType)) return null;
    // Exam integrity (ADR-024): only a PASSED attempt completes the enrollment, so an attempt under review
    // or voided never reaches this point; an approved one does, from the review decision. The verdict
    // (CLEAN, or REVIEW for an approved attempt) is recorded in the evidence.
    const existing = await ctx.tx.selectFrom('certificates').select('id').where('enrollment_id', '=', input.enrollmentId).where('revoked_at', 'is', null).executeTakeFirst();
    if (existing) return null;

    const [user, tenant, attempt] = await Promise.all([
      ctx.tx.selectFrom('users').select(['full_name', 'employee_code']).where('id', '=', input.userId).executeTakeFirstOrThrow(),
      ctx.tx.selectFrom('tenants').select('name').where('id', '=', input.tenantId).executeTakeFirstOrThrow(),
      input.attemptId
        ? ctx.tx.selectFrom('attempts').select(['score', 'integrity_verdict']).where('id', '=', input.attemptId).executeTakeFirst()
        : Promise.resolve(undefined),
    ]);
    const id = newId();
    // Random (version 4), so certificate numbers cannot be guessed from one another.
    const credentialUuid = randomUUID();
    const issuedAt = new Date(Math.floor(input.now.getTime() / 1000) * 1000);
    const expiresAt = setting.validMonths == null ? null : addMonthsUtc(issuedAt, setting.validMonths);
    const verificationBase = `${this.opts.appBaseUrl}/verify`;
    // The email address is left out on purpose (privacy); the verification page never shows it either.
    const payload: CertificatePayload = {
      version: '1.0',
      credential_uuid: credentialUuid,
      issued_at: issuedAt.toISOString(),
      expires_at: expiresAt ? expiresAt.toISOString() : null,
      recipient: { user_id: input.userId, full_name: user.full_name, employee_code: user.employee_code },
      achievement: {
        course_id: input.course.id,
        course_title: input.course.title,
        course_version: input.version.number,
        module_type: input.version.moduleType,
        score: attempt?.score == null ? null : Number(attempt.score),
        passing_score: input.version.passingScore,
        hours_earned: input.version.estimatedHours,
      },
      evidence: { enrollment_id: input.enrollmentId, attempt_id: input.attemptId, integrity_verdict: attempt?.integrity_verdict ?? null },
      issuer: { tenant_id: input.tenantId, name: tenant.name, verification_base_url: verificationBase },
    };
    await ctx.tx
      .insertInto('certificates')
      .values({
        id,
        tenant_id: input.tenantId,
        user_id: input.userId,
        course_id: input.course.id,
        course_version_id: input.version.id,
        enrollment_id: input.enrollmentId,
        issued_at: issuedAt,
        expires_at: expiresAt,
        credential_uuid: credentialUuid,
        payload_json: JSON.stringify(payload),
        signature_hash: signPayload(payload, this.opts.secret),
        signing_key_id: signingKeyId(this.opts.secret),
        verification_url: `${verificationBase}/${credentialUuid}`,
      })
      .execute();
    await ctx.audit({
      action: 'certificate.issue',
      resourceType: 'certificate',
      resourceId: id,
      details: {
        credentialUuid,
        userId: input.userId,
        enrollmentId: input.enrollmentId,
        courseId: input.course.id,
        versionNumber: input.version.number,
        attemptId: input.attemptId,
        expiresAt: payload.expires_at,
      },
    });
    await ctx.emit({
      aggregateType: 'certificate',
      aggregateId: id,
      eventType: 'certificate.issued',
      payload: { certificateId: id, credentialUuid, userId: input.userId, courseId: input.course.id, enrollmentId: input.enrollmentId },
    });
    return { id, credentialUuid };
  }
}

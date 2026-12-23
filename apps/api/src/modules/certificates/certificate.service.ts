import { Inject, Injectable } from '@nestjs/common';
import {
  certificateStatus,
  type CertificateStatus,
  type CertificateItem,
  type CertificateListQuery,
  type CertificateListResponse,
  type CertificatePayload,
  type PublicCertificate,
  type RevokeCertificateInput,
} from '@skillforge/shared';
import { sql, type Kysely } from 'kysely';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork, type UowContext } from '../../common/unit-of-work';
import { CONFIG, type AppConfig } from '../../config/config';
import { DB } from '../../db/database';
import type { Database } from '../../db/types';
import { ScopeService } from '../iam/scope.service';
import { verifyPathFor } from './certificate-issuer';
import { checkSignature } from './certificate-signing';
import { InternalPdfExporter, type CertificateEntity, type CertificateExporter, type ExportedCertificate } from './exporters';
import { clock } from '../../common/clock';
import { companyTimeZone } from '../../common/company-time';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const COLUMNS = [
  'cert.id',
  'cert.tenant_id',
  'cert.user_id',
  'cert.course_id',
  'cert.credential_uuid',
  'cert.issued_at',
  'cert.expires_at',
  'cert.revoked_at',
  'cert.revoke_reason',
  'cert.payload_json',
  'cert.signature_hash',
  'cert.signing_key_id',
] as const;

/**
 * Whether the course behind the certificate was marked complete by hand by L&D (ADR-030, completion source
 * MANUAL), shown on the register, the certificate and the public check (security review L5). Fixed text.
 */
const COMPLETED_BY_HAND = sql<number>`EXISTS (SELECT 1 FROM enrollments en WHERE en.id = cert.enrollment_id AND en.completion_source = 'MANUAL')`.as(
  'completed_by_hand',
);

interface Row {
  id: string;
  tenant_id: string;
  user_id: string;
  course_id: string;
  credential_uuid: string;
  issued_at: Date;
  expires_at: Date | null;
  revoked_at: Date | null;
  revoke_reason: string | null;
  payload_json: Record<string, unknown>;
  signature_hash: string;
  signing_key_id: string;
  completed_by_hand: number | string | boolean;
}

const byHand = (row: Row) => Number(row.completed_by_hand) === 1 || row.completed_by_hand === true;
const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);

/** The certificate register, the owner's list, the PDF, revoking and the public check (ADR-018). */
@Injectable()
export class CertificateService {
  private readonly pdf: CertificateExporter = new InternalPdfExporter();

  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly scope: ScopeService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /** Everyone's certificates in the viewer's scope: all for tenant-wide roles, the team for managers. */
  async list(actor: Actor, query: CertificateListQuery): Promise<CertificateListResponse> {
    const now = clock.now();
    const scoped = await this.registerQuery(actor, query, now);
    if (!scoped) return { items: [], total: 0, courses: [] };
    const [courses, count, rows] = await Promise.all([
      scoped.courses(),
      scoped.filtered.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirst(),
      scoped.filtered
        .select([...COLUMNS, COMPLETED_BY_HAND])
        .orderBy('cert.issued_at', 'desc')
        .orderBy('cert.id', 'desc')
        .limit(query.limit)
        .offset(query.offset)
        .execute(),
    ]);
    return { items: rows.map((r) => this.toItem(r as Row, now)), total: Number(count?.n ?? 0), courses };
  }

  /**
   * The register as the Certificate register report reads it (ADR-019): the same people, filters and
   * statuses as the Certificates page, plus "expiring within N days". Newest first; `limit` for a preview.
   */
  async registerReport(
    actor: Actor,
    query: { status?: CertificateStatus | 'EXPIRING'; expiringWithinDays?: number; courseId?: string; q?: string },
    limit?: number,
  ): Promise<{ total: number; courses: { id: string; title: string }[]; items: (CertificateItem & { employeeCode: string | null; verifyUrl: string })[] }> {
    const now = clock.now();
    const scoped = await this.registerQuery(actor, query, now);
    if (!scoped) return { total: 0, courses: [], items: [] };
    let rowsQ = scoped.filtered
      .select([...COLUMNS, COMPLETED_BY_HAND, 'u.employee_code'])
      .orderBy('cert.issued_at', 'desc')
      .orderBy('cert.id', 'desc');
    if (limit !== undefined) rowsQ = rowsQ.limit(limit);
    const [courses, count, rows] = await Promise.all([
      scoped.courses(),
      scoped.filtered.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirst(),
      rowsQ.execute(),
    ]);
    return {
      total: Number(count?.n ?? 0),
      courses,
      items: rows.map((r) => {
        const item = this.toItem(r as unknown as Row, now);
        return { ...item, employeeCode: r.employee_code, verifyUrl: `${this.config.APP_BASE_URL}${item.verifyPath}` };
      }),
    };
  }

  private async registerQuery(
    actor: Actor,
    query: { status?: CertificateStatus | 'EXPIRING'; expiringWithinDays?: number; courseId?: string; q?: string },
    now: Date,
  ) {
    const visibility = await this.scope.visibility(actor);
    if (!visibility.all && visibility.userIds.length === 0) return null;
    let base = this.db
      .selectFrom('certificates as cert')
      .innerJoin('users as u', 'u.id', 'cert.user_id')
      .where('cert.tenant_id', '=', actor.tenantId);
    if (!visibility.all) base = base.where('cert.user_id', 'in', visibility.userIds);
    const scopedBase = base;
    const courses = () =>
      scopedBase.innerJoin('courses as c', 'c.id', 'cert.course_id').select(['c.id', 'c.title']).distinct().orderBy('c.title').execute();

    let filtered = base;
    if (query.courseId) filtered = filtered.where('cert.course_id', '=', query.courseId);
    if (query.q) {
      const like = `%${query.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
      filtered = filtered.where((eb) => eb.or([eb('u.full_name', 'like', like), eb('u.employee_code', 'like', like)]));
    }
    const status = query.status;
    if (status === 'REVOKED') filtered = filtered.where('cert.revoked_at', 'is not', null);
    else if (status === 'EXPIRED') filtered = filtered.where('cert.revoked_at', 'is', null).where('cert.expires_at', '<=', now);
    else if (status === 'VALID')
      filtered = filtered.where('cert.revoked_at', 'is', null).where((eb) => eb.or([eb('cert.expires_at', 'is', null), eb('cert.expires_at', '>', now)]));
    else if (status === 'EXPIRING') {
      const until = new Date(now.getTime() + (query.expiringWithinDays ?? 30) * 86_400_000);
      filtered = filtered.where('cert.revoked_at', 'is', null).where('cert.expires_at', '>', now).where('cert.expires_at', '<=', until);
    }
    return { filtered, courses };
  }

  /** The signed-in person's own certificates, newest first. */
  async mine(actor: Actor): Promise<CertificateItem[]> {
    const rows = await this.db
      .selectFrom('certificates as cert')
      .select([...COLUMNS, COMPLETED_BY_HAND])
      .where('cert.tenant_id', '=', actor.tenantId)
      .where('cert.user_id', '=', actor.userId)
      .orderBy('cert.issued_at', 'desc')
      .execute();
    const now = clock.now();
    return rows.map((r) => this.toItem(r as Row, now));
  }

  /** The certificate an enrollment earned, for the course details drawer (the caller checks scope). */
  async forEnrollment(enrollmentId: string, db: Kysely<Database> = this.db): Promise<CertificateItem | null> {
    // The one in force, else the latest revoked one (a re-issue after a review decision leaves both).
    const row = await db
      .selectFrom('certificates as cert')
      .select([...COLUMNS, COMPLETED_BY_HAND])
      .where('cert.enrollment_id', '=', enrollmentId)
      .orderBy(sql`cert.revoked_at IS NULL`, 'desc')
      .orderBy('cert.issued_at', 'desc')
      .executeTakeFirst();
    return row ? this.toItem(row as Row, clock.now()) : null;
  }

  /** The PDF, for the owner, managers in scope, L&D Admins, Super Admins and Auditors; anyone else gets 404. */
  async exportPdf(actor: Actor, id: string): Promise<ExportedCertificate & { filename: string }> {
    const row = await this.accessible(actor, id);
    const entity = { ...this.entity(row), timeZone: await companyTimeZone(this.db, actor.tenantId) };
    const out = await this.pdf.generate(entity);
    const slug = entity.payload.achievement.course_title.replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'course';
    return { ...out, filename: `certificate-${slug}-${row.credential_uuid.slice(0, 8)}.${out.extension}` };
  }

  /** Revokes a certificate (L&D Admin, Super Admin). The verification page then shows it as revoked. */
  async revoke(actor: Actor, meta: RequestMeta, id: string, input: RevokeCertificateInput): Promise<CertificateItem> {
    await this.accessible(actor, id);
    return this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const item = await this.revokeWithin(ctx, actor.userId, id, input.reason);
      if (!item) throw AppError.conflict('ALREADY_REVOKED', 'This certificate is already revoked.');
      return item;
    });
  }

  /**
   * The revoke rules inside a caller's transaction (also used when an L&D override takes back an
   * approved pass, ADR-024): audited, an outbox event, and null when it was already revoked.
   */
  async revokeWithin(ctx: UowContext, actorUserId: string, id: string, reason: string): Promise<CertificateItem | null> {
    const row = (await ctx.tx.selectFrom('certificates as cert').select([...COLUMNS, COMPLETED_BY_HAND]).where('cert.id', '=', id).forUpdate().executeTakeFirstOrThrow()) as Row;
    if (row.revoked_at) return null;
    const now = clock.now();
    await ctx.tx.updateTable('certificates').set({ revoked_at: now, revoked_by: actorUserId, revoke_reason: reason }).where('id', '=', id).execute();
    const payload = row.payload_json as unknown as CertificatePayload;
    await ctx.audit({
      action: 'certificate.revoke',
      resourceType: 'certificate',
      resourceId: id,
      details: {
        credentialUuid: row.credential_uuid,
        userId: row.user_id,
        courseId: row.course_id,
        courseTitle: payload.achievement?.course_title ?? null,
        reason,
        statusBefore: certificateStatus(null, row.expires_at, now),
      },
    });
    await ctx.emit({
      aggregateType: 'certificate',
      aggregateId: id,
      eventType: 'certificate.revoked',
      payload: { certificateId: id, credentialUuid: row.credential_uuid, userId: row.user_id },
    });
    return this.toItem({ ...row, revoked_at: now, revoke_reason: reason }, now);
  }

  /**
   * The public check: anyone with the certificate number sees the name, course, dates, status and issuer,
   * and whether the signature matches. Never the email, employee code, score or user id.
   */
  async publicView(credentialUuid: string): Promise<PublicCertificate> {
    if (!UUID.test(credentialUuid)) throw AppError.notFound('Certificate');
    const row = (await this.db
      .selectFrom('certificates as cert')
      .select([...COLUMNS, COMPLETED_BY_HAND])
      .where('cert.credential_uuid', '=', credentialUuid.toLowerCase())
      .executeTakeFirst()) as Row | undefined;
    if (!row) throw AppError.notFound('Certificate');
    const p = row.payload_json as unknown as CertificatePayload;
    return {
      credentialUuid: row.credential_uuid,
      fullName: p.recipient.full_name,
      courseTitle: p.achievement.course_title,
      courseVersion: p.achievement.course_version,
      issuedAt: iso(row.issued_at)!,
      expiresAt: iso(row.expires_at),
      status: certificateStatus(row.revoked_at, row.expires_at, clock.now()),
      revokedAt: iso(row.revoked_at),
      issuerName: p.issuer.name,
      signature: this.signatureOf(row),
      completedByHand: byHand(row),
    };
  }

  private signatureOf(row: Row) {
    const p = row.payload_json as unknown as CertificatePayload;
    // The stored columns must agree with the signed record too, so a changed date is caught.
    const columnsAgree =
      p.credential_uuid === row.credential_uuid &&
      p.issued_at === iso(row.issued_at) &&
      p.expires_at === iso(row.expires_at) &&
      p.recipient?.user_id === row.user_id &&
      p.achievement?.course_id === row.course_id;
    const check = checkSignature(row.payload_json, row.signature_hash, row.signing_key_id, this.config.CERT_SIGNING_SECRET);
    return check === 'VALID' && !columnsAgree ? 'MISMATCH' : check;
  }

  /** A certificate the actor may see: their own, or one in their scope with the register permission. */
  private async accessible(actor: Actor, id: string): Promise<Row> {
    const row = (await this.db
      .selectFrom('certificates as cert')
      .select([...COLUMNS, COMPLETED_BY_HAND])
      .where('cert.id', '=', id)
      .where('cert.tenant_id', '=', actor.tenantId)
      .executeTakeFirst()) as Row | undefined;
    if (!row) throw AppError.notFound('Certificate');
    if (row.user_id === actor.userId) return row;
    if (actor.permissions.includes('certificate:register') && (await this.scope.canActOnUser(actor, row.user_id))) return row;
    throw AppError.notFound('Certificate');
  }

  private entity(row: Row): CertificateEntity {
    return {
      id: row.id,
      credentialUuid: row.credential_uuid,
      payload: row.payload_json as unknown as CertificatePayload,
      issuedAt: new Date(row.issued_at),
      expiresAt: row.expires_at ? new Date(row.expires_at) : null,
      revokedAt: row.revoked_at ? new Date(row.revoked_at) : null,
      verificationUrl: `${this.config.APP_BASE_URL}${verifyPathFor(row.credential_uuid)}`,
    };
  }

  private toItem(row: Row, now: Date): CertificateItem {
    const p = row.payload_json as unknown as CertificatePayload;
    return {
      id: row.id,
      credentialUuid: row.credential_uuid,
      recipient: { id: row.user_id, fullName: p.recipient.full_name },
      course: { id: row.course_id, title: p.achievement.course_title },
      versionNumber: p.achievement.course_version,
      issuedAt: iso(row.issued_at)!,
      expiresAt: iso(row.expires_at),
      status: certificateStatus(row.revoked_at, row.expires_at, now),
      revokedAt: iso(row.revoked_at),
      revokeReason: row.revoke_reason,
      verifyPath: verifyPathFor(row.credential_uuid),
      completedByHand: byHand(row),
    };
  }
}

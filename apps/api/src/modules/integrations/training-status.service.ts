import { Inject, Injectable } from '@nestjs/common';
import { certificateStatus, type TrainingStatusResponse } from '@skillforge/shared';
import { AppError } from '../../common/errors';
import { DB } from '../../db/database';
import { companyToday } from '../../common/company-time';
import { clock } from '../../common/clock';

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Outbound training status for the attendance or resource system (master spec 13.2, ADR-023): active
 * assignments, training hours scheduled today, certificates. flaggedExams stays empty until the exam
 * integrity engine is built.
 */
@Injectable()
export class TrainingStatusService {
  constructor(@Inject(DB) private readonly db: DB) {}

  async forEmail(tenantId: string, rawEmail: string, today?: string): Promise<TrainingStatusResponse> {
    today ??= await companyToday(this.db, tenantId);
    const email = rawEmail.trim().toLowerCase();
    if (!email || email.length > 190) throw AppError.notFound('Person');
    const user = await this.db
      .selectFrom('users')
      .select(['id', 'email', 'full_name', 'status', 'resource_model'])
      .where('tenant_id', '=', tenantId)
      .where('email', '=', email)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!user) throw AppError.notFound('Person');

    const [assignments, blocks, certificates] = await Promise.all([
      this.db
        .selectFrom('assignments as a')
        .innerJoin('bundles as b', 'b.id', 'a.bundle_id')
        .innerJoin('enrollments as e', 'e.assignment_id', 'a.id')
        .innerJoin('courses as c', 'c.id', 'e.course_id')
        .select(['a.id', 'a.reason', 'a.start_date', 'a.due_date', 'b.id as bundle_id', 'b.title as bundle_title', 'c.id as course_id', 'c.title as course_title', 'e.status', 'e.progress_pct'])
        .where('a.tenant_id', '=', tenantId)
        .where('a.assignee_id', '=', user.id)
        .where('a.status', '=', 'ACTIVE')
        .where('a.deleted_at', 'is', null)
        .orderBy('a.due_date')
        .orderBy('a.id')
        .orderBy('c.title')
        .execute(),
      this.db
        .selectFrom('learning_schedule_blocks as s')
        .innerJoin('courses as c', 'c.id', 's.course_id')
        .select(['c.title', 's.planned_hours', 's.block_type', 's.status'])
        .where('s.tenant_id', '=', tenantId)
        .where('s.user_id', '=', user.id)
        .where('s.schedule_date', '=', today)
        .where('s.status', '<>', 'SKIPPED')
        .orderBy('c.title')
        .execute(),
      this.db
        .selectFrom('certificates as cert')
        .innerJoin('courses as c', 'c.id', 'cert.course_id')
        .select(['cert.credential_uuid', 'cert.issued_at', 'cert.expires_at', 'cert.revoked_at', 'cert.verification_url', 'c.id as course_id', 'c.title'])
        .where('cert.tenant_id', '=', tenantId)
        .where('cert.user_id', '=', user.id)
        .orderBy('cert.issued_at', 'desc')
        .execute(),
    ]);

    const byAssignment = new Map<string, TrainingStatusResponse['activeAssignments'][number]>();
    for (const r of assignments) {
      let a = byAssignment.get(r.id);
      if (!a) {
        a = {
          id: r.id,
          bundle: { id: r.bundle_id, title: r.bundle_title },
          reason: r.reason,
          startDate: r.start_date,
          dueDate: r.due_date,
          status: 'ACTIVE',
          progressPct: 0,
          courses: [],
        };
        byAssignment.set(r.id, a);
      }
      a.courses.push({ id: r.course_id, title: r.course_title, status: r.status ?? 'NOT_STARTED', progressPct: Number(r.progress_pct) });
    }
    for (const a of byAssignment.values()) {
      a.progressPct = round1(a.courses.reduce((s, c) => s + c.progressPct, 0) / Math.max(1, a.courses.length));
      if (a.dueDate && a.dueDate < today && a.courses.some((c) => c.status !== 'PASSED')) a.status = 'OVERDUE';
    }

    const now = clock.now();
    return {
      employee: { email: user.email, fullName: user.full_name, status: user.status, resourceModel: user.resource_model },
      date: today,
      activeAssignments: [...byAssignment.values()],
      scheduledToday: {
        hours: round1(blocks.reduce((s, b) => s + Number(b.planned_hours), 0)),
        blocks: blocks.map((b) => ({ course: b.title, hours: Number(b.planned_hours), type: b.block_type, status: b.status })),
      },
      certificates: certificates.map((c) => ({
        number: c.credential_uuid,
        course: { id: c.course_id, title: c.title },
        issuedAt: new Date(c.issued_at).toISOString(),
        expiresAt: c.expires_at ? new Date(c.expires_at).toISOString() : null,
        status: certificateStatus(c.revoked_at, c.expires_at, now),
        verificationUrl: c.verification_url,
      })),
      flaggedExams: [],
    };
  }
}

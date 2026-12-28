import { Inject, Injectable } from '@nestjs/common';
import { CERTIFICATE_STATUS_LABELS, certificateStatus, daysOverdue, MODULE_TYPE_LABELS, PROGRESS_STATUS_LABELS, roundHours, type ModuleTypeCode } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { clock } from '../../common/clock';
import { companyTimeZone, todayInZone } from '../../common/company-time';
import { AppError } from '../../common/errors';
import { fileNamePart, pdfDate, PdfSheet, type PdfFile, type SheetCell, type SheetColumn } from '../../common/pdf/pdf-sheet';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { ScopeService } from '../iam/scope.service';
import { REPORT_EXPORT_AUDIT_ACTION } from './reports.service';

const TITLE = 'Training transcript';
const hours = (n: number) => `${roundHours(n)}h`;

const COLUMNS: SheetColumn[] = [
  { label: 'Course', width: 230 },
  { label: 'Status', width: 110 },
  { label: 'Due', width: 64 },
  { label: 'Started', width: 64 },
  { label: 'Completed', width: 64 },
  { label: 'Score', width: 46, align: 'right' },
  { label: 'Hours', width: 46, align: 'right' },
  { label: 'Certificate number', width: 146 },
];

/**
 * One person's training record as a PDF (spec 10.3). Everyone may download their own; anyone who may
 * download reports may download it for the people in their scope (managers their team, L&D Admins, Super
 * Admins and Auditors everyone). Audited like the other exports.
 */
@Injectable()
export class TranscriptService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly scope: ScopeService,
  ) {}

  /** Someone else's transcript. A person outside the actor's scope looks the same as one who does not exist. */
  async forPerson(actor: Actor, meta: RequestMeta, personId: string): Promise<PdfFile> {
    if (!(await this.scope.canActOnUser(actor, personId))) throw AppError.notFound('Person');
    return this.make(actor, meta, personId);
  }

  mine(actor: Actor, meta: RequestMeta): Promise<PdfFile> {
    return this.make(actor, meta, actor.userId);
  }

  private async make(actor: Actor, meta: RequestMeta, personId: string): Promise<PdfFile> {
    const person = await this.db
      .selectFrom('users as u')
      .innerJoin('tenants as t', 't.id', 'u.tenant_id')
      .leftJoin('departments as d', 'd.id', 'u.department_id')
      .select(['u.full_name', 'u.employee_code', 'u.job_title', 'd.name as department', 't.name as company'])
      .where('u.id', '=', personId)
      .where('u.tenant_id', '=', actor.tenantId)
      .where('u.deleted_at', 'is', null)
      .executeTakeFirst();
    if (!person) throw AppError.notFound('Person');
    const [rows, zone, me] = await Promise.all([
      this.rows(actor.tenantId, personId),
      companyTimeZone(this.db, actor.tenantId),
      this.db.selectFrom('users').select('full_name').where('id', '=', actor.userId).executeTakeFirst(),
    ]);
    await this.uow.run(toUowActor(actor), meta, (ctx) =>
      ctx.audit({
        action: REPORT_EXPORT_AUDIT_ACTION,
        resourceType: 'report',
        resourceId: 'transcript',
        details: { report: 'transcript', title: TITLE, format: 'pdf', filters: { personId, person: person.full_name }, rowCount: rows.length },
      }),
    );

    const now = clock.now();
    const today = todayInZone(zone, now);
    const passed = rows.filter((r) => r.status === 'PASSED');
    const open = rows.filter((r) => r.status !== 'PASSED');
    const sheet = new PdfSheet({
      title: TITLE,
      about: [person.company, `Made on ${pdfDate(now, zone)} by ${me?.full_name ?? actor.email}. Dates are in the company time zone (${zone}).`],
      footer: `SkillForge  ·  ${TITLE}  ·  ${person.full_name}`,
      landscape: true,
      createdAt: now,
    });
    sheet.facts([
      ['Name', person.full_name],
      ...(person.employee_code ? [['Employee code', person.employee_code] as const] : []),
      ...(person.job_title ? [['Job title', person.job_title] as const] : []),
      ...(person.department ? [['Department', person.department] as const] : []),
      ['Courses passed', `${passed.length} of ${rows.length}, ${hours(passed.reduce((s, r) => s + Number(r.estimated_hours), 0))} of training`],
    ]);

    const line = (r: (typeof rows)[number]): SheetCell[] => {
      const status = certificateStatus(r.revoked_at, r.expires_at, now);
      const overdue = daysOverdue(r.due_date, today, r.status) ? 'Overdue' : undefined;
      return [
        { text: r.title, note: `${MODULE_TYPE_LABELS[r.module_type as ModuleTypeCode] ?? r.module_type}, version ${r.version_number}` },
        { text: PROGRESS_STATUS_LABELS[r.status] ?? r.status, note: r.completion_source === 'MANUAL' ? 'Marked complete by L&D' : overdue },
        pdfDate(r.due_date, zone),
        pdfDate(r.started_at, zone),
        pdfDate(r.completed_at, zone),
        r.best == null ? '' : `${Number(r.best)}%`,
        hours(Number(r.estimated_hours)),
        {
          text: r.credential_uuid ?? '',
          note: !r.credential_uuid ? undefined : status !== 'VALID' ? CERTIFICATE_STATUS_LABELS[status] : r.expires_at ? `Valid until ${pdfDate(r.expires_at, zone)}` : undefined,
        },
      ];
    };
    if (rows.length === 0) sheet.paragraph('No courses have been assigned yet.');
    if (passed.length > 0) {
      sheet.heading('Courses passed');
      sheet.table(COLUMNS, passed.map(line));
    }
    if (open.length > 0) {
      sheet.heading('Courses not passed yet');
      sheet.table(COLUMNS, open.map(line));
    }
    sheet.note(
      'Score is the best result of the tests taken; it is blank for courses without a test and while a result is waiting for review. Hours are the planned length of the course. A certificate can be checked with its number on the verification page.',
    );
    const name = fileNamePart(person.full_name, fileNamePart(person.employee_code ?? '', 'employee'));
    return { buffer: await sheet.finish(), filename: `training-transcript-${name}-${today}.pdf` };
  }

  /** Every assigned course. Courses of a cancelled assignment stay on the record only when they were passed. */
  private rows(tenantId: string, personId: string) {
    return this.db
      .selectFrom('enrollments as e')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .innerJoin('courses as c', 'c.id', 'e.course_id')
      .innerJoin('course_versions as cv', 'cv.id', 'e.course_version_id')
      .leftJoin(
        (eb) =>
          eb
            .selectFrom('attempts as t')
            .select((s) => ['t.enrollment_id', s.fn.max('t.score').as('best')])
            // Decided results only: nobody sees a score here that the person cannot see yet (Q7.5).
            .where('t.status', 'in', ['PASSED', 'FAILED'])
            .groupBy('t.enrollment_id')
            .as('att'),
        (j) => j.onRef('att.enrollment_id', '=', 'e.id'),
      )
      // The certificate in force, else the latest revoked one.
      .leftJoin('certificates as cert', (j) =>
        j.on('cert.id', '=', (eb) =>
          eb
            .selectFrom('certificates as x')
            .select('x.id')
            .whereRef('x.enrollment_id', '=', 'e.id')
            .orderBy((o) => o.case().when('x.revoked_at', 'is', null).then(0).else(1).end())
            .orderBy('x.issued_at', 'desc')
            .limit(1),
        ),
      )
      .select([
        'c.title',
        'cv.module_type',
        'cv.version_number',
        'cv.estimated_hours',
        'e.status',
        'e.started_at',
        'e.completed_at',
        'e.completion_source',
        'a.due_date',
        'att.best',
        'cert.credential_uuid',
        'cert.expires_at',
        'cert.revoked_at',
      ])
      .where('a.tenant_id', '=', tenantId)
      .where('a.assignee_id', '=', personId)
      .where('a.deleted_at', 'is', null)
      .where((eb) => eb.or([eb('a.status', '<>', 'CANCELLED'), eb('e.status', '=', 'PASSED')]))
      .orderBy('e.completed_at')
      .orderBy('a.due_date')
      .orderBy('c.title')
      .orderBy('e.id')
      .execute();
  }
}

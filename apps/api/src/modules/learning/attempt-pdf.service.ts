import { Inject, Injectable } from '@nestjs/common';
import { MODULE_TYPE_LABELS, RETURNED_NOTE, type LearnerAttempt, type ModuleTypeCode } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { clock } from '../../common/clock';
import { companyTimeZone } from '../../common/company-time';
import { AppError } from '../../common/errors';
import { pdfExportAudit } from '../../common/export-audit';
import { fileNamePart, pdfDate, pdfDateTime, PdfSheet, type PdfFile } from '../../common/pdf/pdf-sheet';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { AttemptService } from './attempt.service';

export const ATTEMPT_SUMMARY_REPORT = 'attempt-summary';
export const ATTEMPT_SUMMARY_TITLE = 'Attempt summary';

/** What the page around an attempt summary needs besides the attempt itself. */
export interface AttemptSheet {
  sheet: PdfSheet;
  zone: string;
  /** Name, course and type, for the top of the page. */
  facts: [string, string][];
  /** Records the download and finishes the file. */
  finish(): Promise<PdfFile>;
}

/**
 * The attempt summary PDF (spec 10.3). The learner's version is made from `AttemptService.get` and the
 * reviewer's from `ReviewService.detail`, so each says at most what that person's screen says. Neither
 * holds questions, answers, correct answers or model answers.
 */
@Injectable()
export class AttemptPdfService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly attempts: AttemptService,
  ) {}

  /** The learner's own finished attempt. */
  async mine(actor: Actor, meta: RequestMeta, attemptId: string): Promise<PdfFile> {
    const row = await this.db.selectFrom('attempts as t').innerJoin('course_versions as v', 'v.id', 't.course_version_id').select('v.module_type').where('t.id', '=', attemptId).executeTakeFirst();
    // A SCORM attempt has no attempt screen of its own.
    if (!row || row.module_type.startsWith('SCORM')) throw AppError.notFound('Attempt');
    const a = await this.attempts.get(actor, attemptId);
    if (a.status === 'IN_PROGRESS') throw AppError.conflict('ATTEMPT_NOT_FINISHED', 'Hand in this attempt first. Its summary is ready after that.');
    const { sheet, zone, facts, finish } = await this.open(actor, meta, attemptId);
    sheet.facts([
      ...facts,
      ['Attempt', `Number ${a.attemptNumber}`],
      ['Started', pdfDateTime(a.startedAt, zone)],
      ['Handed in', `${pdfDateTime(a.submittedAt, zone)}${a.autoSubmitted ? ' (the time ran out)' : ''}`],
      ['Result', learnerResult(a)],
      ...(a.score == null ? [] : [['Score', `${a.score}%`] as const]),
      ...(a.result ? [['Points', `${a.result.pointsEarned} of ${a.result.pointsPossible}`] as const] : []),
    ]);
    if (a.grading) {
      if (a.grading.items.length > 0) {
        sheet.heading('Points');
        sheet.table(RUBRIC_COLUMNS, a.grading.items.map((i) => [i.label, `${i.points} of ${i.maxPoints}`]));
      }
      if (a.grading.feedback) {
        sheet.heading('Feedback');
        sheet.paragraph(a.grading.feedback);
      }
    }
    return finish();
  }

  /** Starts the page for an attempt the caller has already checked the actor may see. */
  async open(actor: Actor, meta: RequestMeta, attemptId: string): Promise<AttemptSheet> {
    const [about, zone] = await Promise.all([
      this.db
        .selectFrom('attempts as t')
        .innerJoin('enrollments as e', 'e.id', 't.enrollment_id')
        .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
        .innerJoin('users as u', 'u.id', 'a.assignee_id')
        .innerJoin('tenants as n', 'n.id', 'a.tenant_id')
        .innerJoin('courses as c', 'c.id', 'e.course_id')
        .innerJoin('course_versions as v', 'v.id', 't.course_version_id')
        .select(['u.id as personId', 'u.full_name', 'n.name as company', 'c.title', 'v.version_number', 'v.module_type', 't.attempt_number'])
        .where('t.id', '=', attemptId)
        .where('a.tenant_id', '=', actor.tenantId)
        .executeTakeFirst(),
      companyTimeZone(this.db, actor.tenantId),
    ]);
    if (!about) throw AppError.notFound('Attempt');
    const now = clock.now();
    const sheet = new PdfSheet({
      title: ATTEMPT_SUMMARY_TITLE,
      about: [about.company, `Made on ${pdfDate(now, zone)}. Times are in the company time zone (${zone}).`],
      footer: `SkillForge  ·  ${ATTEMPT_SUMMARY_TITLE}  ·  ${about.full_name}`,
      createdAt: now,
    });
    return {
      sheet,
      zone,
      facts: [
        ['Name', about.full_name],
        ['Course', `${about.title}, version ${about.version_number}`],
        ['Type', MODULE_TYPE_LABELS[about.module_type as ModuleTypeCode] ?? about.module_type],
      ],
      finish: async () => {
        sheet.note('Questions and answers are not part of this summary.');
        const buffer = await sheet.finish();
        await this.uow.run(toUowActor(actor), meta, (ctx) =>
          ctx.audit(pdfExportAudit(ATTEMPT_SUMMARY_REPORT, ATTEMPT_SUMMARY_TITLE, { attemptId, personId: about.personId, person: about.full_name }, 1)),
        );
        return { buffer, filename: `attempt-summary-${fileNamePart(about.full_name, 'employee')}-${fileNamePart(about.title, 'course')}-${about.attempt_number}.pdf` };
      },
    };
  }
}

export const RUBRIC_COLUMNS = [
  { label: 'Graded on', width: 4 },
  { label: 'Points', width: 1, align: 'right' as const },
];

/** The result in the words of the learner's result page. */
function learnerResult(a: LearnerAttempt): string {
  if (a.status === 'GRADING') return 'Handed in, waiting to be graded';
  if (a.status === 'NEEDS_REVIEW') return 'Under review';
  if (a.status === 'VOIDED') return a.givenBack ? 'Voided and given back: it does not count as an attempt' : 'Voided';
  if (a.passed) return 'Passed';
  return a.resultNote === RETURNED_NOTE ? 'Returned for changes' : 'Not passed';
}

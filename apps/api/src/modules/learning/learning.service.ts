import { Inject, Injectable } from '@nestjs/common';
import {
  assetKindFromMime,
  deckPercent,
  deckSummary,
  guidedPercent,
  progressKindFor,
  stepStatuses,
  type ContentItem,
  type FlashcardDeck,
  type FlashcardState,
  type FrozenGuidedStep,
  type LearnerFlashcardSummary,
  type LearnerGuidedStep,
  type FrozenTest,
  type LearnerAttemptSummary,
  type LearnerContentItem,
  type LearnerEnrollment,
  type LearnerTestInfo,
  type ProgressReport,
  type ProgressResult,
  type CertificateConfig,
  type HomeworkConfig,
  type LearnerHomeworkInfo,
  type ScormPackageRef,
} from '@skillforge/shared';
import type { Kysely } from 'kysely';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork, type UowContext } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import type { Database, EnrollmentStatus } from '../../db/types';
import { CertificateIssuer } from '../certificates/certificate-issuer';
import { LEARNER_ATTEMPT_STATUSES, usedOf } from './attempt-count';
import { scormInfo } from '../scorm/scorm-info';
import { allowanceSeconds, applyReport, contentDone, enrollmentPercent, markdownSeconds, type UnitsSeen } from './progress';
import { clock } from '../../common/clock';

/** An enrollment as the learning screens need it, always one of the signed-in employee's own. */
export interface EnrollmentRow {
  id: string;
  tenantId: string;
  userId: string;
  assignmentId: string;
  status: EnrollmentStatus;
  progressPct: number;
  allowedAttempts: number | null;
  startedAt: Date | null;
  course: { id: string; title: string; description: string | null };
  version: {
    id: string;
    number: number;
    moduleType: string;
    estimatedHours: number;
    passingScore: number | null;
    timeLimitMinutes: number | null;
    /** Proctored exam (ADR-024): integrity checks, review queue, desktop only. */
    isProctored: boolean;
    items: ContentItem[];
    test: FrozenTest | null;
    /** Flashcards courses only. */
    flashcards: FlashcardDeck | null;
    /** Guided Learning courses only, with frozen checkpoint questions. */
    steps: FrozenGuidedStep[] | null;
    /** Whether passing issues a certificate, as frozen at publish (ADR-018). */
    certificate: CertificateConfig | null;
    /** Homework courses only (ADR-025); its test is the single written question built from it. */
    homework: HomeworkConfig | null;
    /** SCORM courses only: the package frozen at publish (ADR-026). */
    scorm: ScormPackageRef | null;
  };
}

/** A Guided Learning step's stored progress. */
export interface StepRow {
  stepKey: string;
  status: 'IN_PROGRESS' | 'DONE';
  completedAt: Date | null;
  tries: number;
  bestScore: number | null;
  reflection: string | null;
}

/** What `settle` decided for an enrollment. */
export interface Settled {
  status: EnrollmentStatus;
  progressPct: number;
  /** True when this call passed the course. */
  completed: boolean;
}

interface FileRow {
  id: string;
  name: string;
  kind: string;
  sizeBytes: number;
  pageCount: number | null;
  durationSeconds: number | null;
}

const OPEN_ASSIGNMENT = ['ACTIVE', 'COMPLETED'] as const;

/** Questions an attempt asks: the whole fixed list, or the sum of the pool rule counts. */
export const questionCount = (t: FrozenTest) =>
  t.selection.mode === 'POOL' ? t.selection.rules.reduce((s, r) => s + r.count, 0) : t.questions.length;

/** My Learning (spec 5.4): an employee's own course, its files and its viewing progress. */
@Injectable()
export class LearningService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly certificates: CertificateIssuer,
  ) {}

  /**
   * Loads one of the actor's own enrollments; anyone else's is reported as not found. With no actor
   * (the worker's auto-submit) the enrollment is loaded whoever owns it.
   */
  async enrollment(actor: Actor | null, id: string, db: Kysely<Database> = this.db, lock = false): Promise<EnrollmentRow> {
    let qb = db
      .selectFrom('enrollments as e')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .innerJoin('courses as c', 'c.id', 'e.course_id')
      .innerJoin('course_versions as v', 'v.id', 'e.course_version_id')
      .select([
        'e.id',
        'a.tenant_id',
        'a.assignee_id',
        'e.assignment_id',
        'e.status',
        'e.progress_pct',
        'e.allowed_attempts',
        'e.started_at',
        'c.id as course_id',
        'c.title',
        'c.description',
        'v.id as version_id',
        'v.version_number',
        'v.module_type',
        'v.estimated_hours',
        'v.passing_score',
        'v.time_limit_minutes',
        'v.is_proctored',
        'v.config',
      ])
      .where('e.id', '=', id);
    if (actor) {
      qb = qb
        .where('a.assignee_id', '=', actor.userId)
        .where('a.tenant_id', '=', actor.tenantId)
        .where('a.deleted_at', 'is', null)
        .where('a.status', 'in', [...OPEN_ASSIGNMENT]);
    }
    if (lock) qb = qb.forUpdate('e');
    const r = await qb.executeTakeFirst();
    if (!r) throw AppError.notFound('Course');
    const config = (r.config ?? {}) as {
      contentItems?: ContentItem[];
      test?: FrozenTest | null;
      flashcards?: FlashcardDeck | null;
      guided?: { steps?: FrozenGuidedStep[] } | null;
      certificate?: CertificateConfig | null;
      homework?: HomeworkConfig | null;
      scorm?: ScormPackageRef | null;
    };
    return {
      id: r.id,
      tenantId: r.tenant_id,
      userId: r.assignee_id,
      assignmentId: r.assignment_id,
      status: r.status,
      progressPct: Number(r.progress_pct),
      allowedAttempts: r.allowed_attempts,
      startedAt: r.started_at ? new Date(r.started_at) : null,
      course: { id: r.course_id, title: r.title, description: r.description },
      version: {
        id: r.version_id,
        number: r.version_number,
        moduleType: r.module_type,
        estimatedHours: Number(r.estimated_hours),
        passingScore: r.passing_score == null ? null : Number(r.passing_score),
        timeLimitMinutes: r.time_limit_minutes,
        isProctored: !!r.is_proctored,
        items: Array.isArray(config.contentItems) ? config.contentItems : [],
        test: config.test && Array.isArray(config.test.questions) ? config.test : null,
        flashcards: config.flashcards && Array.isArray(config.flashcards.cards) ? config.flashcards : null,
        steps: config.guided && Array.isArray(config.guided.steps) ? config.guided.steps : null,
        certificate: config.certificate?.enabled ? config.certificate : null,
        homework: config.homework ?? null,
        scorm: config.scorm && typeof config.scorm.packageId === 'string' ? config.scorm : null,
      },
    };
  }

  async view(actor: Actor, id: string): Promise<LearnerEnrollment> {
    const e = await this.enrollment(actor, id);
    const [items, attempts] = await Promise.all([this.items(e, this.db), this.attemptSummaries(e.id, this.db)]);
    return {
      id: e.id,
      course: { id: e.course.id, title: e.course.title, moduleType: e.version.moduleType, description: e.course.description },
      versionNumber: e.version.number,
      estimatedHours: e.version.estimatedHours,
      status: e.status,
      progressPct: e.progressPct,
      contentItems: items,
      test: e.version.test ? this.testInfo(e, items, attempts) : null,
      attempts,
      flashcards: e.version.flashcards ? this.flashcardSummary(e, items, await this.cardStates(e.id, this.db)) : null,
      steps: e.version.steps ? this.stepList(e, await this.stepRows(e.id, this.db)) : null,
      homework: e.version.homework ? await this.homeworkInfo(e.version.homework) : null,
      scorm: await scormInfo(this.db, e, attempts),
    };
  }

  /** The homework as the learner sees it: no model answer, no keywords (ADR-025). */
  private async homeworkInfo(hw: HomeworkConfig): Promise<LearnerHomeworkInfo> {
    const files = await this.files(hw.starterAssetIds, this.db);
    return {
      instructions: hw.instructions,
      starterFiles: hw.starterAssetIds.flatMap((id) => {
        const f = files.find((x) => x.id === id);
        return f ? [{ assetId: f.id, name: f.name, kind: f.kind }] : [];
      }),
      rubric: hw.written.items.map((i) => ({ label: i.label, maxPoints: i.maxPoints })),
      minWords: hw.written.minWords,
    };
  }

  /** Records viewing (spec 5.5 point 7). The server decides the credit; the report only says what was on screen. */
  async report(actor: Actor, meta: RequestMeta, id: string, report: ProgressReport): Promise<ProgressResult> {
    return this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const e = await this.enrollment(actor, id, ctx.tx, true);
      if (report.stepKey) return this.reportStepFile(ctx, e, report, report.stepKey);
      const item = e.version.items.find((i) => i.assetId === report.assetId);
      if (!item) throw AppError.notFound('File');
      const file = await this.fileFor(ctx.tx, item.assetId, report);

      const before = await this.items(e, ctx.tx);
      const now = clock.now();
      const percent = await this.recordView(ctx.tx, e, file, report, now);
      const items = before.map((i) => (i.assetId === file.id ? { ...i, percent } : i));
      const wasDone = contentDone(before);
      const done = contentDone(items);
      const finished = e.status === 'PASSED' || e.status === 'FAILED';
      let status = e.status;
      let progressPct = e.progressPct;
      if (e.version.flashcards) {
        // The deck decides when a Flashcards course is passed; files only unlock it.
        ({ status, progressPct } = await this.settle(ctx, e, now));
      } else if (!finished) {
        progressPct = enrollmentPercent(items, !!e.version.test, false);
        status = 'IN_PROGRESS';
        if (!e.version.test && done) {
          status = 'PASSED';
          progressPct = 100;
        }
        await ctx.tx
          .updateTable('enrollments')
          .set({ status, progress_pct: progressPct, ...(e.startedAt ? {} : { started_at: now }), ...(status === 'PASSED' ? { completed_at: now } : {}) })
          .where('id', '=', e.id)
          .execute();
        if (status === 'PASSED') await this.completed(ctx, e, null);
      }
      return {
        item: items.find((i) => i.assetId === file.id)!,
        status,
        progressPct,
        testUnlocked: (!!e.version.test || !!e.version.flashcards) && done && !wasDone,
      };
    });
  }

  /** Viewing of a Reading step's file. The step is done once the required share is reached (spec 5.1). */
  private async reportStepFile(ctx: UowContext, e: EnrollmentRow, report: ProgressReport, stepKey: string): Promise<ProgressResult> {
    const steps = e.version.steps ?? [];
    const index = steps.findIndex((s) => s.key === stepKey);
    const step = steps[index];
    if (!step || step.type !== 'READING' || step.assetId !== report.assetId) throw AppError.notFound('File');
    const rows = await this.stepRows(e.id, ctx.tx);
    this.assertOpen(e, rows, index);
    const file = await this.fileFor(ctx.tx, step.assetId, report);
    const now = clock.now();
    const percent = await this.recordView(ctx.tx, e, file, report, now);
    const row = rows.find((r) => r.stepKey === stepKey);
    if (percent >= step.requiredPct && row?.status !== 'DONE') {
      await this.markStepDone(ctx, e, step, now, {});
    }
    const settled = await this.settle(ctx, e, now);
    return {
      item: {
        assetId: file.id,
        name: file.name,
        kind: file.kind,
        role: 'PRIMARY',
        requiredPct: step.requiredPct,
        percent,
        pageCount: file.pageCount,
        durationSeconds: file.durationSeconds,
      },
      status: settled.status,
      progressPct: settled.progressPct,
      testUnlocked: false,
    };
  }

  private async fileFor(db: Kysely<Database>, assetId: string, report: ProgressReport): Promise<FileRow> {
    const file = (await this.files([assetId], db))[0];
    if (!file) throw AppError.notFound('File');
    if (progressKindFor(file.kind) !== report.kind) {
      throw AppError.unprocessable('WRONG_PROGRESS_KIND', 'This kind of progress does not fit this file.');
    }
    return file;
  }

  /** Applies one viewing report to `asset_progress` and returns the file's percent, which never goes down. */
  private async recordView(db: Kysely<Database>, e: EnrollmentRow, file: FileRow, report: ProgressReport, now: Date): Promise<number> {
    const row = await db
      .selectFrom('asset_progress')
      .selectAll()
      .where('enrollment_id', '=', e.id)
      .where('asset_id', '=', file.id)
      .forUpdate()
      .executeTakeFirst();
    const allowance = allowanceSeconds(row?.last_report_at ? new Date(row.last_report_at) : null, now);
    const applied = applyReport((row?.units_seen ?? {}) as UnitsSeen, report, allowance, {
      durationSeconds: file.durationSeconds,
      pageCount: file.pageCount,
      requiredSeconds: file.kind === 'MARKDOWN' ? markdownSeconds(file.sizeBytes) : 5,
    });
    // Percent never goes down: a viewer cannot undo progress by sending odd reports.
    const percent = Math.max(Number(row?.percent ?? 0), applied.percent);
    const values = {
      seconds_credited: Number(row?.seconds_credited ?? 0) + Math.round(applied.credited),
      units_seen: JSON.stringify(applied.units),
      percent,
      last_report_at: now,
    };
    if (row) {
      await db.updateTable('asset_progress').set(values).where('enrollment_id', '=', e.id).where('asset_id', '=', file.id).execute();
    } else {
      await db
        .insertInto('asset_progress')
        .values({ enrollment_id: e.id, asset_id: file.id, ...values })
        .execute();
    }
    return percent;
  }

  // ---- Flashcards and Guided Learning (ADR-017) ----

  async cardStates(enrollmentId: string, db: Kysely<Database>, lock = false): Promise<Map<string, FlashcardState>> {
    let qb = db.selectFrom('flashcard_progress').selectAll().where('enrollment_id', '=', enrollmentId);
    if (lock) qb = qb.forUpdate();
    const rows = await qb.execute();
    return new Map(
      rows.map((r) => [
        r.card_key,
        {
          cardKey: r.card_key,
          box: r.box,
          streak: r.streak,
          learned: !!r.learned,
          timesAnswered: r.times_answered,
          timesKnown: r.times_known,
          lastAnswer: r.last_answer,
          lastAnsweredAt: r.last_answered_at ? new Date(r.last_answered_at).toISOString() : null,
        },
      ]),
    );
  }

  /** The deck's progress for the learner, with why a session cannot start yet if it cannot. */
  flashcardSummary(e: EnrollmentRow, items: LearnerContentItem[], states: ReadonlyMap<string, FlashcardState>): LearnerFlashcardSummary {
    const deck = e.version.flashcards!;
    const learned = deck.cards.filter((c) => states.get(c.key)?.learned).length;
    const left = items.filter((i) => i.role === 'PRIMARY' && i.percent < i.requiredPct);
    return {
      ...deckSummary(deck.cards.length, learned, deck.masteryPct),
      cardsPerSession: deck.cardsPerSession,
      masteryPct: deck.masteryPct,
      lockedReason:
        left.length > 0
          ? `Finish the main content first: ${left.map((i) => `${i.name} (${i.percent}% of ${i.requiredPct}%)`).join(', ')}.`
          : null,
    };
  }

  async stepRows(enrollmentId: string, db: Kysely<Database>, lock = false): Promise<StepRow[]> {
    let qb = db.selectFrom('guided_step_progress').selectAll().where('enrollment_id', '=', enrollmentId);
    if (lock) qb = qb.forUpdate();
    const rows = await qb.execute();
    return rows.map((r) => ({
      stepKey: r.step_key,
      status: r.status,
      completedAt: r.completed_at ? new Date(r.completed_at) : null,
      tries: r.tries,
      bestScore: r.best_score == null ? null : Number(r.best_score),
      reflection: r.reflection_text,
    }));
  }

  stepList(e: EnrollmentRow, rows: StepRow[]): LearnerGuidedStep[] {
    const steps = e.version.steps ?? [];
    const done = new Map(rows.filter((r) => r.status === 'DONE').map((r) => [r.stepKey, r]));
    const statuses = stepStatuses(
      steps.map((s) => s.key),
      new Set(done.keys()),
    );
    return steps.map((s, i) => ({
      key: s.key,
      type: s.type,
      title: s.title,
      status: statuses[i]!,
      completedAt: done.get(s.key)?.completedAt?.toISOString() ?? null,
    }));
  }

  /** Refuses work on a step whose turn has not come (spec 5.1: the server enforces the order). */
  assertOpen(e: EnrollmentRow, rows: StepRow[], index: number): void {
    const status = this.stepList(e, rows)[index]?.status;
    if (status === 'LOCKED') {
      throw AppError.conflict('STEP_LOCKED', `Finish step ${index} first.`);
    }
  }

  /** Records a step as done and audits it. `extra` adds checkpoint or reflection columns. */
  async markStepDone(
    ctx: UowContext,
    e: EnrollmentRow,
    step: FrozenGuidedStep,
    now: Date,
    extra: { reflection_text?: string },
  ): Promise<void> {
    await ctx.tx
      .insertInto('guided_step_progress')
      .values({ tenant_id: e.tenantId, enrollment_id: e.id, step_key: step.key, status: 'DONE', completed_at: now, ...extra })
      .onDuplicateKeyUpdate({ status: 'DONE', completed_at: now, ...extra })
      .execute();
    await ctx.audit({
      action: 'guided.step_done',
      resourceType: 'enrollment',
      resourceId: e.id,
      details: { stepKey: step.key, stepTitle: step.title, stepType: step.type, courseId: e.course.id },
    });
  }

  /**
   * Works out the progress and status of a Flashcards or Guided Learning enrollment from what is stored,
   * saves them, and runs the completion path the first time the course is passed.
   */
  async settle(ctx: UowContext, e: EnrollmentRow, now: Date): Promise<Settled> {
    let percent = 0;
    let passed = false;
    if (e.version.flashcards) {
      const items = await this.items(e, ctx.tx);
      const summary = this.flashcardSummary(e, items, await this.cardStates(e.id, ctx.tx));
      const deck = deckPercent(summary);
      const hasMain = items.some((i) => i.role === 'PRIMARY');
      // With main files, files are worth 20% and cards 80% (spec 4.2).
      percent = hasMain ? Math.floor(enrollmentPercent(items, false, false) * 0.2 + deck * 0.8) : deck;
      passed = summary.mastered && summary.lockedReason == null;
    } else if (e.version.steps) {
      const steps = this.stepList(e, await this.stepRows(e.id, ctx.tx));
      const done = steps.filter((s) => s.status === 'DONE').length;
      percent = guidedPercent(done, steps.length);
      passed = steps.length > 0 && done === steps.length;
    }
    if (e.status === 'PASSED' || e.status === 'FAILED') return { status: e.status, progressPct: e.progressPct, completed: false };
    const status: EnrollmentStatus = passed ? 'PASSED' : 'IN_PROGRESS';
    const progressPct = passed ? 100 : Math.min(99, percent);
    await ctx.tx
      .updateTable('enrollments')
      .set({ status, progress_pct: progressPct, ...(e.startedAt ? {} : { started_at: now }), ...(passed ? { completed_at: now } : {}) })
      .where('id', '=', e.id)
      .execute();
    if (passed) await this.completed(ctx, e, null);
    return { status, progressPct, completed: passed };
  }

  /**
   * Called when an enrollment is passed: audits it, issues its certificate when the version has one
   * (ADR-018), and completes the assignment once every one of its enrollments is passed.
   */
  async completed(ctx: UowContext, e: EnrollmentRow, attemptId: string | null): Promise<void> {
    await ctx.audit({
      action: 'enrollment.completed',
      resourceType: 'enrollment',
      resourceId: e.id,
      details: { courseId: e.course.id, courseTitle: e.course.title, versionNumber: e.version.number, attemptId },
    });
    await ctx.emit({ aggregateType: 'enrollment', aggregateId: e.id, eventType: 'enrollment.completed', payload: { enrollmentId: e.id, courseId: e.course.id } });
    await this.certificates.issue(ctx, {
      enrollmentId: e.id,
      tenantId: e.tenantId,
      userId: e.userId,
      course: { id: e.course.id, title: e.course.title },
      version: {
        id: e.version.id,
        number: e.version.number,
        moduleType: e.version.moduleType,
        passingScore: e.version.passingScore,
        estimatedHours: e.version.estimatedHours,
        certificate: e.version.certificate,
      },
      attemptId,
      now: clock.now(),
    });
    const open = await ctx.tx
      .selectFrom('enrollments')
      .select('id')
      .where('assignment_id', '=', e.assignmentId)
      .where('status', '!=', 'PASSED')
      .executeTakeFirst();
    if (!open) {
      const done = await ctx.tx.updateTable('assignments').set({ status: 'COMPLETED' }).where('id', '=', e.assignmentId).where('status', '=', 'ACTIVE').executeTakeFirst();
      await ctx.audit({ action: 'assignment.completed', resourceType: 'assignment', resourceId: e.assignmentId, details: { lastCourseId: e.course.id } });
      // Outbox event for webhooks (ADR-023); only when the assignment actually changed to COMPLETED.
      if (Number(done.numUpdatedRows) > 0) {
        await ctx.emit({ aggregateType: 'assignment', aggregateId: e.assignmentId, eventType: 'assignment.completed', payload: { assignmentId: e.assignmentId, userId: e.userId } });
      }
    }
  }

  async items(e: EnrollmentRow, db: Kysely<Database>): Promise<LearnerContentItem[]> {
    const ids = e.version.items.map((i) => i.assetId);
    if (ids.length === 0) return [];
    const [files, progress] = await Promise.all([
      this.files(ids, db),
      db.selectFrom('asset_progress').select(['asset_id', 'percent']).where('enrollment_id', '=', e.id).where('asset_id', 'in', ids).execute(),
    ]);
    return e.version.items.flatMap((i) => {
      const f = files.find((x) => x.id === i.assetId);
      if (!f) return [];
      return [
        {
          assetId: f.id,
          name: f.name,
          kind: f.kind,
          role: i.role,
          requiredPct: i.requiredPct,
          percent: Number(progress.find((p) => p.asset_id === f.id)?.percent ?? 0),
          pageCount: f.pageCount,
          durationSeconds: f.durationSeconds,
        },
      ];
    });
  }

  async attemptSummaries(enrollmentId: string, db: Kysely<Database>): Promise<LearnerAttemptSummary[]> {
    const rows = await db
      .selectFrom('attempts')
      .select(['id', 'attempt_number', 'status', 'started_at', 'submitted_at', 'score', 'passed', 'attempt_given_back', 'result_note'])
      .where('enrollment_id', '=', enrollmentId)
      .where('status', 'in', [...LEARNER_ATTEMPT_STATUSES])
      .orderBy('attempt_number')
      .execute();
    const auto = rows.length
      ? await db
          .selectFrom('attempt_events')
          .select('attempt_id')
          .where(
            'attempt_id',
            'in',
            rows.map((r) => r.id),
          )
          .where('event_type', '=', 'attempt.auto_submitted')
          .execute()
      : [];
    return rows.map((r) => {
      // Status only while under review, voided or waiting to be graded (Q7.5): no score until a person decides.
      const held = r.status === 'NEEDS_REVIEW' || r.status === 'VOIDED' || r.status === 'GRADING';
      return {
        id: r.id,
        attemptNumber: r.attempt_number,
        status: r.status as LearnerAttemptSummary['status'],
        startedAt: new Date(r.started_at).toISOString(),
        submittedAt: r.submitted_at ? new Date(r.submitted_at).toISOString() : null,
        autoSubmitted: auto.some((a) => a.attempt_id === r.id),
        score: held || r.score == null ? null : Number(r.score),
        passed: held || r.passed == null ? null : !!r.passed,
        givenBack: !!r.attempt_given_back,
        resultNote: r.result_note,
      };
    });
  }

  /** Test facts for the course screen, with why it is locked if it is (spec 5.4). */
  testInfo(e: EnrollmentRow, items: LearnerContentItem[], attempts: LearnerAttemptSummary[]): LearnerTestInfo {
    const test = e.version.test!;
    const open = attempts.find((a) => a.status === 'IN_PROGRESS');
    const used = usedOf(attempts);
    return {
      questionCount: questionCount(test),
      passingScore: e.version.passingScore ?? 0,
      timeLimitMinutes: e.version.timeLimitMinutes,
      hintsAllowed: e.version.moduleType === 'PRACTICE_TEST' && test.hintsAllowed,
      proctored: e.version.isProctored,
      attemptsUsed: used,
      allowedAttempts: e.allowedAttempts,
      lockedReason: open
        ? null
        : this.lockedReason(e, items, used, attempts.some((a) => a.status === 'GRADING') ? 'GRADING' : attempts.some((a) => a.status === 'NEEDS_REVIEW')),
      openAttemptId: open?.id ?? null,
    };
  }

  /** Why a new attempt cannot start, in plain words; null when it can. */
  lockedReason(e: EnrollmentRow, items: LearnerContentItem[], attemptsUsed: number, underReview: boolean | 'GRADING' = false): string | null {
    const left = items.filter((i) => i.role === 'PRIMARY' && i.percent < i.requiredPct);
    if (left.length > 0) {
      return `Finish the main content first: ${left.map((i) => `${i.name} (${i.percent}% of ${i.requiredPct}%)`).join(', ')}.`;
    }
    if (e.status === 'PASSED' && e.version.moduleType !== 'PRACTICE_TEST') return 'You have passed this course.';
    if (underReview === 'GRADING') return 'Your last attempt is waiting to be graded. You can try again once it has been graded.';
    if (underReview) return 'Your last attempt is under review. You can try again once your manager has decided.';
    if (e.allowedAttempts != null && attemptsUsed >= e.allowedAttempts) {
      return 'No attempts left. Your manager or an admin can allow more attempts.';
    }
    return null;
  }

  private async files(ids: string[], db: Kysely<Database>): Promise<FileRow[]> {
    if (ids.length === 0) return [];
    const rows = await db
      .selectFrom('content_assets')
      .select(['id', 'original_filename', 'mime_type', 'size_bytes', 'page_count', 'duration_seconds'])
      .where('id', 'in', ids)
      .execute();
    return rows.map((r) => ({
      id: r.id,
      name: r.original_filename,
      kind: assetKindFromMime(r.mime_type) ?? 'FILE',
      sizeBytes: Number(r.size_bytes),
      pageCount: r.page_count,
      durationSeconds: r.duration_seconds == null ? null : Number(r.duration_seconds),
    }));
  }
}

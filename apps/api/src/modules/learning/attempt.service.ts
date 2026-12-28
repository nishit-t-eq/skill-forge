import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  DEADLINE_GRACE_SECONDS,
  DESKTOP_ONLY_MESSAGE,
  draftRubricScore,
  drawAttempt,
  HOMEWORK_QUESTION_KEY,
  isMobileUserAgent,
  isWrittenModule,
  RETURNED_NOTE,
  SUBMISSION_MAX_FILES,
  gradeAttempt,
  isPassingScore,
  mayReveal,
  type AttemptAnswers,
  type AttemptDraw,
  type LearnerAttempt,
  type LearnerAttemptSummary,
  type SaveAnswerInput,
  type StartAttemptInput,
} from '@skillforge/shared';
import type Redis from 'ioredis';
import type { Kysely } from 'kysely';
import { randomBytes } from 'node:crypto';
import type { Actor, RequestMeta } from '../../common/actor';
import { markNothingToAudit } from '../../common/audit-context';
import { AppError } from '../../common/errors';
import { REDIS } from '../../common/redis';
import { toUowActor, UnitOfWork, type UowActor, type UowContext } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import type { AttemptStatus, Database } from '../../db/types';
import type { CertificateIssuer } from '../certificates/certificate-issuer';
import { currentPolicy } from '../integrity/integrity-policy';
import { scoreAtSubmit } from '../integrity/integrity-scoring';
import { appendEvent } from './attempt-events';
import { attemptFiles, learnerGrading, rubricScores } from './attempt-files';
import { attemptsUsed, LEARNER_ATTEMPT_STATUSES } from './attempt-count';
import { ProctoringService } from './proctoring.service';
import { LearningService, type EnrollmentRow } from './learning.service';
import { contentDone } from './progress';
import { clock } from '../../common/clock';

/** Answer saves allowed per attempt per minute (spec 5.5). */
export const ANSWER_SAVES_PER_MINUTE = 120;

interface AttemptRow {
  id: string;
  enrollment_id: string;
  course_version_id: string;
  attempt_number: number;
  status: string;
  started_at: Date;
  deadline_at: Date | null;
  submitted_at: Date | null;
  score: number | null;
  passed: number | null;
  draw: AttemptDraw | null;
  answers_json: AttemptAnswers | null;
  integrity_policy_id: string | null;
  attempt_given_back: number;
  result_note: string | null;
  grader_notes: string | null;
}

const ATTEMPT_COLUMNS = [
  'id',
  'enrollment_id',
  'course_version_id',
  'attempt_number',
  'status',
  'started_at',
  'deadline_at',
  'submitted_at',
  'score',
  'passed',
  'draw',
  'answers_json',
  'integrity_policy_id',
  'attempt_given_back',
  'result_note',
  'grader_notes',
] as const;

/** Under review, voided or waiting to be graded: the learner sees the status only (Q7.5, ADR-025). */
const HELD: readonly string[] = ['NEEDS_REVIEW', 'VOIDED', 'GRADING'];
/** An earlier attempt waiting for a person blocks a new start. */
const PENDING: readonly ('NEEDS_REVIEW' | 'GRADING')[] = ['NEEDS_REVIEW', 'GRADING'];

/** What the start route knows about the device, besides the user agent in the request meta. */
export interface DeviceHints {
  /** The `Sec-CH-UA-Mobile` client hint: `?1` on phones and tablets. */
  chUaMobile?: string | null;
}

const expired = (a: Pick<AttemptRow, 'deadline_at'>, now: Date) =>
  !!a.deadline_at && now.getTime() > new Date(a.deadline_at).getTime() + DEADLINE_GRACE_SECONDS * 1000;

const ownerActor = (e: EnrollmentRow): UowActor => ({ tenantId: e.tenantId, userId: e.userId, email: null });

/**
 * Test attempts (spec 5.5, ADR-013): start, save answers, submit, read. The answer key never leaves
 * the server: learner responses are built field by field from the frozen questions.
 */
@Injectable()
export class AttemptService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly learning: LearningService,
    @Optional() @Inject(REDIS) private readonly redis: Redis | null = null,
    @Optional() @Inject(ProctoringService) private readonly proctoring: ProctoringService | null = null,
  ) {}

  /**
   * Starts an attempt, or returns the one already open (a reload continues it). A proctored exam
   * (ADR-024) also needs a desktop or laptop, the tab's session id, and the second-tab lock: another
   * live tab gets 409 and the attempt records DUPLICATE_SESSION; without Redis the start answers 503.
   */
  async start(actor: Actor, meta: RequestMeta, enrollmentId: string, input: StartAttemptInput = {}, device: DeviceHints = {}): Promise<LearnerAttempt> {
    const pre = await this.learning.enrollment(actor, enrollmentId);
    const proctored = isProctored(pre);
    if (proctored) {
      if (input.mobile || device.chUaMobile === '?1' || isMobileUserAgent(meta.userAgent)) {
        throw AppError.unprocessable('DESKTOP_REQUIRED', DESKTOP_ONLY_MESSAGE);
      }
      if (!input.sessionId) throw AppError.unprocessable('SESSION_REQUIRED', 'This exam page is out of date. Reload the page to continue.');
      if (!this.proctoring) throw new AppError(503, 'EXAM_LOCK_UNAVAILABLE', 'Proctored exams cannot start right now. Please try again in a few minutes.');
      const open = await this.db.selectFrom('attempts').select('id').where('enrollment_id', '=', pre.id).where('status', '=', 'IN_PROGRESS').executeTakeFirst();
      if (open) await this.proctoring.claim(open.id, input.sessionId, meta);
    }
    const attemptId = await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const e = await this.learning.enrollment(actor, enrollmentId, ctx.tx, true);
      const test = e.version.test;
      if (!test) throw AppError.unprocessable('NO_TEST', 'This course has no test.');
      const now = clock.now();
      let open = await this.openAttempt(ctx.tx, e.id);
      if (open && expired(open, now)) {
        await this.finish(ctx, e, open, true, now);
        open = undefined;
      }
      if (open) {
        // A second tab continues the open attempt: nothing changes, so there is nothing to audit.
        markNothingToAudit();
        return open.id;
      }

      const fresh = await this.learning.enrollment(actor, enrollmentId, ctx.tx);
      const items = await this.learning.items(fresh, ctx.tx);
      const used = await attemptsUsed(ctx.tx, e.id);
      const pendingRow = await ctx.tx.selectFrom('attempts').select('status').where('enrollment_id', '=', e.id).where('status', 'in', [...PENDING]).executeTakeFirst();
      const underReview = pendingRow ? (pendingRow.status === 'GRADING' ? 'GRADING' : true) : false;
      const locked = this.learning.lockedReason(fresh, items, used, underReview);
      if (locked) {
        const code = !contentDone(items)
          ? 'CONTENT_NOT_DONE'
          : fresh.status === 'PASSED' && fresh.version.moduleType !== 'PRACTICE_TEST'
            ? 'ALREADY_PASSED'
            : underReview === 'GRADING'
              ? 'WAITING_FOR_GRADE'
              : underReview
                ? 'UNDER_REVIEW'
                : 'NO_ATTEMPTS_LEFT';
        throw AppError.unprocessable(code, locked);
      }
      const policy = proctored ? await currentPolicy(ctx.tx, e.tenantId) : null;

      const seed = randomBytes(8).toString('hex');
      const draw = drawAttempt(test, seed);
      const id = newId();
      const deadline = e.version.timeLimitMinutes ? new Date(now.getTime() + e.version.timeLimitMinutes * 60_000) : null;
      const attemptNumber = (await this.maxAttemptNumber(ctx.tx, e.id)) + 1;
      // Homework returned for changes: the next attempt starts with the previous answer and files (Q7.13).
      const prefill = e.version.moduleType === 'HOMEWORK_HELPER' ? await this.returnedAttempt(ctx.tx, e.id) : null;
      await ctx.tx
        .insertInto('attempts')
        .values({
          id,
          enrollment_id: e.id,
          course_version_id: e.version.id,
          attempt_number: attemptNumber,
          status: 'IN_PROGRESS',
          started_at: now,
          deadline_at: deadline,
          randomization_seed: seed,
          question_order: JSON.stringify(draw.questionKeys),
          draw: JSON.stringify(draw),
          answers_json: JSON.stringify(prefill?.answers ?? {}),
          ...(policy
            ? { integrity_policy_id: policy.id, client_device: 'DESKTOP', client_ip: meta.ip ?? null, client_user_agent: meta.userAgent ?? null }
            : {}),
        })
        .execute();
      if (prefill && prefill.assetIds.length > 0) {
        // Linked, not copied on disk (ADR-025): files are never changed once handed in.
        await ctx.tx
          .insertInto('attempt_files')
          .values(prefill.assetIds.map((assetId, i) => ({ id: newId(), tenant_id: e.tenantId, attempt_id: id, asset_id: assetId, sort_order: i, created_at: now })))
          .execute();
      }
      // The new tab takes the lock before the attempt exists for anyone; no Redis rolls the start back (503).
      if (policy) await this.proctoring!.claim(id, input.sessionId!, meta);
      if (fresh.status === 'NOT_STARTED') {
        await ctx.tx.updateTable('enrollments').set({ status: 'IN_PROGRESS', started_at: now }).where('id', '=', e.id).execute();
      }
      await appendEvent(
        ctx.tx,
        id,
        'attempt.started',
        {
          attemptNumber,
          questionKeys: draw.questionKeys,
          deadlineAt: deadline?.toISOString() ?? null,
          ...(policy ? { proctored: true, policyVersion: policy.version, sessionId: input.sessionId, clientDevice: 'DESKTOP' } : {}),
        },
        now,
      );
      await ctx.audit({
        action: 'attempt.start',
        resourceType: 'attempt',
        resourceId: id,
        details: {
          enrollmentId: e.id,
          courseId: e.course.id,
          versionNumber: e.version.number,
          attemptNumber,
          attemptsUsed: used + 1,
          allowedAttempts: e.allowedAttempts,
          deadlineAt: deadline?.toISOString() ?? null,
          proctored: !!policy,
          ...(prefill ? { prefilledFromAttemptId: prefill.attemptId, filesLinked: prefill.assetIds.length } : {}),
          ...(policy ? { integrityPolicyVersion: policy.version, clientDevice: 'DESKTOP' } : {}),
        },
      });
      return id;
    });
    return this.get(actor, attemptId);
  }

  /** Saves one answer while the attempt is open (spec 5.5 point 3). */
  async saveAnswer(actor: Actor, attemptId: string, questionKey: string, input: SaveAnswerInput, sessionId?: string, meta: RequestMeta | null = null): Promise<{ savedAt: string }> {
    await this.rateLimit(attemptId);
    await this.checkProctoredSession(actor, attemptId, sessionId, meta);
    return this.uow.run(toUowActor(actor), null, async (ctx) => {
      const { attempt, enrollmentId } = await this.attemptFor(actor, attemptId, ctx.tx, true);
      const e = await this.learning.enrollment(actor, enrollmentId, ctx.tx);
      const now = clock.now();
      if (attempt.status !== 'IN_PROGRESS') throw AppError.conflict('ATTEMPT_CLOSED', 'This attempt has been submitted.');
      if (expired(attempt, now)) throw AppError.conflict('ATTEMPT_TIME_UP', 'The time for this attempt is up. Your saved answers will be submitted.');
      const draw = attempt.draw!;
      const q = draw.questionKeys.includes(questionKey) ? e.version.test!.questions.find((x) => x.key === questionKey) : undefined;
      if (!q) throw AppError.notFound('Question');
      const answers: AttemptAnswers = { ...(attempt.answers_json ?? {}) };
      if (q.type === 'WRITTEN') {
        // A written answer is saved as you type (ADR-025). The event records its length, not the text.
        if (!('text' in input)) throw AppError.unprocessable('TEXT_REQUIRED', 'Send the answer as text.');
        if (input.text.trim()) answers[questionKey] = input.text;
        else delete answers[questionKey];
        await ctx.tx.updateTable('attempts').set({ answers_json: JSON.stringify(answers) }).where('id', '=', attempt.id).execute();
        await appendEvent(ctx.tx, attempt.id, 'answer.saved', { questionKey, chars: input.text.length }, now);
        return { savedAt: now.toISOString() };
      }
      if (!('optionIds' in input)) throw AppError.unprocessable('INVALID_OPTION', 'Choose options from this question only.');
      const ids = input.optionIds;
      const known = new Set(q.options.map((o) => o.id));
      if (new Set(ids).size !== ids.length || ids.some((id) => !known.has(id))) {
        throw AppError.unprocessable('INVALID_OPTION', 'Choose options from this question only.');
      }
      if (q.type !== 'MCQ_MULTI' && ids.length > 1) throw AppError.unprocessable('INVALID_OPTION', 'Choose one option.');
      answers[questionKey] = ids;
      if (ids.length === 0) delete answers[questionKey];
      await ctx.tx.updateTable('attempts').set({ answers_json: JSON.stringify(answers) }).where('id', '=', attempt.id).execute();
      await appendEvent(ctx.tx, attempt.id, 'answer.saved', { questionKey, optionIds: ids }, now);
      return { savedAt: now.toISOString() };
    });
  }

  async submit(actor: Actor, meta: RequestMeta, attemptId: string, sessionId?: string): Promise<LearnerAttempt> {
    await this.checkProctoredSession(actor, attemptId, sessionId, meta);
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const owned = await this.attemptFor(actor, attemptId, ctx.tx, false);
      // Lock order: enrollment, then attempt (as in start), so the two cannot deadlock.
      const e = await this.learning.enrollment(actor, owned.enrollmentId, ctx.tx, true);
      const { attempt } = await this.attemptFor(actor, attemptId, ctx.tx, true);
      if (attempt.status !== 'IN_PROGRESS') throw AppError.conflict('ATTEMPT_CLOSED', 'This attempt has been submitted.');
      if (e.version.moduleType === 'HOMEWORK_HELPER') {
        const text = attempt.answers_json?.[HOMEWORK_QUESTION_KEY];
        const files = (await attemptFiles(ctx.tx, [attempt.id])).get(attempt.id) ?? [];
        if ((typeof text !== 'string' || !text.trim()) && files.length === 0) {
          throw AppError.unprocessable('EMPTY_HAND_IN', 'Write your answer or add a file before handing in.');
        }
      }
      const now = clock.now();
      await this.finish(ctx, e, attempt, expired(attempt, now), now);
    });
    await this.proctoring?.release(attemptId);
    return this.get(actor, attemptId);
  }

  /** A proctored attempt's answers and submit must come from the tab that holds the lock (ADR-024). */
  private async checkProctoredSession(actor: Actor, attemptId: string, sessionId: string | undefined, meta: RequestMeta | null): Promise<void> {
    const { attempt } = await this.attemptFor(actor, attemptId, this.db, false);
    if (!attempt.integrity_policy_id || attempt.status !== 'IN_PROGRESS' || !this.proctoring) return;
    await this.proctoring.checkSession(attemptId, sessionId, meta);
  }

  async get(actor: Actor, attemptId: string): Promise<LearnerAttempt> {
    const { attempt, enrollmentId } = await this.attemptFor(actor, attemptId, this.db, false);
    const e = await this.learning.enrollment(actor, enrollmentId, this.db);
    const used = await attemptsUsed(this.db, e.id);
    const summary = (await this.learning.attemptSummaries(e.id, this.db)).find((s) => s.id === attempt.id);
    const written = isWrittenModule(e.version.moduleType);
    const files = written ? ((await attemptFiles(this.db, [attempt.id])).get(attempt.id) ?? []) : [];
    const finalized = written && (attempt.status === 'PASSED' || attempt.status === 'FAILED');
    const grading = finalized
      ? learnerGrading(e.version.test!, attempt.draw!.questionKeys, await rubricScores(this.db, attempt.id), attempt.grader_notes, attempt.result_note)
      : null;
    return this.toLearner(e, attempt, used, summary?.autoSubmitted ?? false, files, grading);
  }

  /** Submits every open attempt whose deadline and grace have passed (worker, every minute). */
  async submitExpired(now = clock.now()): Promise<number> {
    const due = await this.db
      .selectFrom('attempts')
      .select(['id', 'enrollment_id'])
      .where('status', '=', 'IN_PROGRESS')
      .where('deadline_at', '<', new Date(now.getTime() - DEADLINE_GRACE_SECONDS * 1000))
      .orderBy('deadline_at')
      .limit(100)
      .execute();
    let done = 0;
    for (const d of due) {
      const owner = await this.learning.enrollment(null, d.enrollment_id);
      const submitted = await this.uow.run(ownerActor(owner), null, async (ctx) => {
        const e = await this.learning.enrollment(null, d.enrollment_id, ctx.tx, true);
        const attempt = (await ctx.tx.selectFrom('attempts').select(ATTEMPT_COLUMNS).where('id', '=', d.id).forUpdate().executeTakeFirst()) as
          | AttemptRow
          | undefined;
        // Someone may have submitted it between the query and the lock.
        if (!attempt || attempt.status !== 'IN_PROGRESS' || !expired(attempt, now)) return false;
        await this.finish(ctx, e, attempt, true, now);
        return true;
      });
      if (submitted) {
        done++;
        await this.proctoring?.release(d.id);
      }
    }
    return done;
  }

  /**
   * Grades and closes an attempt, then moves the enrollment on (spec 5.2 completion). A proctored attempt
   * is also scored for integrity (ADR-024): clean keeps the graded result, review holds it as
   * NEEDS_REVIEW, invalid makes it VOIDED. Only PASSED completes the course and issues a certificate.
   */
  private async finish(ctx: UowContext, e: EnrollmentRow, attempt: AttemptRow, auto: boolean, now: Date): Promise<void> {
    if (isWrittenModule(e.version.moduleType)) return this.finishWritten(ctx, e, attempt, auto, now);
    const test = e.version.test!;
    const grade = gradeAttempt(test, attempt.draw!, attempt.answers_json ?? {});
    const graded = isPassingScore(grade.score, e.version.passingScore);
    let status: AttemptStatus = graded ? 'PASSED' : 'FAILED';
    const integrity = attempt.integrity_policy_id
      ? await scoreAtSubmit(
          ctx.tx,
          {
            attemptId: attempt.id,
            tenantId: e.tenantId,
            courseVersionId: attempt.course_version_id,
            policyId: attempt.integrity_policy_id,
            startedAt: new Date(attempt.started_at),
            questionKeys: attempt.draw!.questionKeys,
          },
          now,
        )
      : null;
    if (integrity?.verdict === 'REVIEW') status = 'NEEDS_REVIEW';
    else if (integrity?.verdict === 'INVALID') status = 'VOIDED';
    // Under review the outcome is not known yet; a reviewer's decision sets it.
    const passed = status === 'PASSED' ? true : status === 'NEEDS_REVIEW' ? null : false;
    await ctx.tx
      .updateTable('attempts')
      .set({
        status,
        submitted_at: now,
        score: grade.score,
        passed,
        ...(integrity ? { integrity_score: integrity.score, integrity_verdict: integrity.verdict } : {}),
      })
      .where('id', '=', attempt.id)
      .execute();
    const used = await attemptsUsed(ctx.tx, e.id);
    const result = { score: grade.score, passed, pointsEarned: grade.pointsEarned, pointsPossible: grade.pointsPossible };
    const integrityFacts = integrity
      ? { attemptStatus: status, integrityScore: integrity.score, integrityVerdict: integrity.verdict, integrityPolicyVersion: integrity.policyVersion }
      : {};
    await appendEvent(ctx.tx, attempt.id, auto ? 'attempt.auto_submitted' : 'attempt.submitted', { ...result, ...integrityFacts }, now);

    const status0 = e.status;
    const next = nextEnrollmentStatus(e, status, used);
    if (next !== status0 || status === 'PASSED') {
      await ctx.tx
        .updateTable('enrollments')
        .set({ status: next, ...(next === 'PASSED' && status0 !== 'PASSED' ? { progress_pct: 100, completed_at: now } : {}) })
        .where('id', '=', e.id)
        .execute();
    }
    await ctx.audit({
      action: auto ? 'attempt.auto_submitted' : 'attempt.submit',
      resourceType: 'attempt',
      resourceId: attempt.id,
      details: {
        enrollmentId: e.id,
        courseId: e.course.id,
        attemptNumber: attempt.attempt_number,
        attemptsUsed: used,
        allowedAttempts: e.allowedAttempts,
        ...result,
        ...integrityFacts,
        enrollmentStatus: next,
      },
    });
    await ctx.emit({ aggregateType: 'attempt', aggregateId: attempt.id, eventType: 'attempt.submitted', payload: { attemptId: attempt.id, enrollmentId: e.id, status } });
    if (status === 'NEEDS_REVIEW' || status === 'VOIDED') {
      // The review queue item; the email worker tells the person's manager (ADR-024, Q7.7).
      await ctx.emit({ aggregateType: 'attempt', aggregateId: attempt.id, eventType: 'attempt.flagged', payload: { attemptId: attempt.id, enrollmentId: e.id, status } });
    }
    if (next === 'PASSED' && status0 !== 'PASSED') await this.learning.completed(ctx, e, attempt.id);
  }

  /**
   * Hands in written work (ADR-025): the server suggests draft points per rubric item, then the attempt
   * waits for a person as GRADING. A proctored Descriptive Exam is also scored for integrity; invalid
   * makes it VOIDED (decided like any voided attempt); a review flag is settled with the grade.
   */
  private async finishWritten(ctx: UowContext, e: EnrollmentRow, attempt: AttemptRow, auto: boolean, now: Date): Promise<void> {
    const test = e.version.test!;
    const keys = attempt.draw!.questionKeys;
    const answers = attempt.answers_json ?? {};
    const integrity = attempt.integrity_policy_id
      ? await scoreAtSubmit(
          ctx.tx,
          {
            attemptId: attempt.id,
            tenantId: e.tenantId,
            courseVersionId: attempt.course_version_id,
            policyId: attempt.integrity_policy_id,
            startedAt: new Date(attempt.started_at),
            // Written answers are saved as you type, so answer timing says nothing: no fast-answer check.
            questionKeys: [],
          },
          now,
        )
      : null;
    const status: AttemptStatus = integrity?.verdict === 'INVALID' ? 'VOIDED' : 'GRADING';
    const rows = keys.flatMap((key) => {
      const q = test.questions.find((x) => x.key === key);
      if (!q?.written) return [];
      const text = answers[key];
      return draftRubricScore(typeof text === 'string' ? text : '', q.written).map((d) => ({
        attempt_id: attempt.id,
        question_key: key,
        item_key: d.itemKey,
        draft_points: d.draftPoints,
      }));
    });
    if (rows.length > 0) await ctx.tx.insertInto('attempt_rubric_scores').values(rows).execute();
    const draftTotal = Math.round(rows.reduce((s, r) => s + r.draft_points, 0) * 100) / 100;
    await ctx.tx
      .updateTable('attempts')
      .set({
        status,
        submitted_at: now,
        score: null,
        passed: status === 'VOIDED' ? false : null,
        ...(integrity ? { integrity_score: integrity.score, integrity_verdict: integrity.verdict } : {}),
      })
      .where('id', '=', attempt.id)
      .execute();
    const used = await attemptsUsed(ctx.tx, e.id);
    const files = (await attemptFiles(ctx.tx, [attempt.id])).get(attempt.id) ?? [];
    const integrityFacts = integrity
      ? { integrityScore: integrity.score, integrityVerdict: integrity.verdict, integrityPolicyVersion: integrity.policyVersion }
      : {};
    const facts = { attemptStatus: status, draftPoints: draftTotal, files: files.length, ...integrityFacts };
    await appendEvent(ctx.tx, attempt.id, auto ? 'attempt.auto_submitted' : 'attempt.submitted', facts, now);
    const next = nextEnrollmentStatus(e, status, used);
    if (next !== e.status) await ctx.tx.updateTable('enrollments').set({ status: next }).where('id', '=', e.id).execute();
    await ctx.audit({
      action: auto ? 'attempt.auto_submitted' : 'attempt.submit',
      resourceType: 'attempt',
      resourceId: attempt.id,
      details: {
        enrollmentId: e.id,
        courseId: e.course.id,
        attemptNumber: attempt.attempt_number,
        attemptsUsed: used,
        allowedAttempts: e.allowedAttempts,
        ...facts,
        fileIds: files.map((f) => f.id),
        enrollmentStatus: next,
      },
    });
    await ctx.emit({ aggregateType: 'attempt', aggregateId: attempt.id, eventType: 'attempt.submitted', payload: { attemptId: attempt.id, enrollmentId: e.id, status } });
    // The queue item; the email worker tells the person's manager (ADR-024 for voided, ADR-025 for grading).
    await ctx.emit({
      aggregateType: 'attempt',
      aggregateId: attempt.id,
      eventType: status === 'GRADING' ? 'attempt.grading' : 'attempt.flagged',
      payload: { attemptId: attempt.id, enrollmentId: e.id, status },
    });
  }

  /** The latest attempt, when it was Homework returned for changes: its answer and files start the next one. */
  private async returnedAttempt(db: Kysely<Database>, enrollmentId: string): Promise<{ attemptId: string; answers: AttemptAnswers; assetIds: string[] } | null> {
    const last = await db
      .selectFrom('attempts')
      .select(['id', 'answers_json', 'result_note'])
      .where('enrollment_id', '=', enrollmentId)
      .orderBy('attempt_number', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (!last || last.result_note !== RETURNED_NOTE) return null;
    const files = (await attemptFiles(db, [last.id])).get(last.id) ?? [];
    const text = (last.answers_json ?? {})[HOMEWORK_QUESTION_KEY];
    return {
      attemptId: last.id,
      answers: typeof text === 'string' ? { [HOMEWORK_QUESTION_KEY]: text } : {},
      assetIds: files.slice(0, SUBMISSION_MAX_FILES).map((f) => f.id),
    };
  }

  private toLearner(
    e: EnrollmentRow,
    a: AttemptRow,
    attemptsUsed: number,
    autoSubmitted: boolean,
    files: LearnerAttempt['files'] = [],
    grading: LearnerAttempt['grading'] = null,
  ): LearnerAttempt {
    const test = e.version.test!;
    const draw = a.draw!;
    const byKey = new Map(test.questions.map((q) => [q.key, q]));
    const hints = e.version.moduleType === 'PRACTICE_TEST' && test.hintsAllowed;
    const held = HELD.includes(a.status);
    const submitted = a.status !== 'IN_PROGRESS';
    const answers = a.answers_json ?? {};
    const written = isWrittenModule(e.version.moduleType);
    // Written work is graded by a person: its result is the grading, never the choice-question grade.
    const grade = submitted && !held && !written ? gradeAttempt(test, draw, answers) : null;
    const reveal =
      !!grade &&
      mayReveal(test.revealRule, { passed: !!a.passed || e.status === 'PASSED', attemptsUsed, allowedAttempts: e.allowedAttempts });
    return {
      id: a.id,
      attemptNumber: a.attempt_number,
      status: a.status as LearnerAttemptSummary['status'],
      startedAt: new Date(a.started_at).toISOString(),
      submittedAt: a.submitted_at ? new Date(a.submitted_at).toISOString() : null,
      autoSubmitted,
      score: held || a.score == null ? null : Number(a.score),
      passed: held || a.passed == null ? null : !!a.passed,
      givenBack: !!a.attempt_given_back,
      resultNote: a.result_note,
      proctored: !!a.integrity_policy_id,
      deadlineAt: a.deadline_at ? new Date(a.deadline_at).toISOString() : null,
      serverNow: clock.now().toISOString(),
      // Built field by field: a frozen question also holds the answer key, explanation and tags.
      questions: draw.questionKeys.map((key) => {
        const q = byKey.get(key)!;
        const order = draw.optionOrder[key] ?? q.options.map((o) => o.id);
        return {
          key,
          type: q.type,
          prompt: q.prompt,
          points: q.points,
          options: order.map((id) => {
            const o = q.options.find((x) => x.id === id)!;
            return { id: o.id, text: o.text };
          }),
          ...(hints && q.hint ? { hint: q.hint } : {}),
          // Box size and minimum words only: the model answer and keywords stay on the server.
          ...(q.written ? { answerSize: q.written.answerSize, minWords: q.written.minWords } : {}),
        };
      }),
      answers,
      result: grade
        ? { pointsEarned: grade.pointsEarned, pointsPossible: grade.pointsPossible }
        : grading && grading.items.length > 0
          ? { pointsEarned: grading.pointsEarned, pointsPossible: grading.pointsPossible }
          : null,
      review:
        reveal && grade
          ? grade.questions.map((g) => {
              const q = byKey.get(g.key)!;
              return { key: g.key, correctOptionIds: q.options.filter((o) => o.isCorrect).map((o) => o.id), explanation: q.explanation, earned: g.pointsEarned };
            })
          : null,
      attemptsUsed,
      allowedAttempts: e.allowedAttempts,
      files,
      grading,
    };
  }

  /** One of the actor's own attempts; anyone else's is reported as not found. */
  private async attemptFor(actor: Actor, attemptId: string, db: Kysely<Database>, lock: boolean): Promise<{ attempt: AttemptRow; enrollmentId: string }> {
    let qb = db
      .selectFrom('attempts as t')
      .innerJoin('enrollments as e', 'e.id', 't.enrollment_id')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .select(ATTEMPT_COLUMNS.map((c) => `t.${c}` as const))
      .where('t.id', '=', attemptId)
      .where('a.assignee_id', '=', actor.userId)
      .where('a.tenant_id', '=', actor.tenantId)
      .where('a.deleted_at', 'is', null)
      .where('t.status', 'in', [...LEARNER_ATTEMPT_STATUSES]);
    if (lock) qb = qb.forUpdate('t');
    const attempt = (await qb.executeTakeFirst()) as AttemptRow | undefined;
    if (!attempt) throw AppError.notFound('Attempt');
    return { attempt, enrollmentId: attempt.enrollment_id };
  }

  private async openAttempt(db: Kysely<Database>, enrollmentId: string): Promise<AttemptRow | undefined> {
    return (await db
      .selectFrom('attempts')
      .select(ATTEMPT_COLUMNS)
      .where('enrollment_id', '=', enrollmentId)
      .where('status', '=', 'IN_PROGRESS')
      .forUpdate()
      .executeTakeFirst()) as AttemptRow | undefined;
  }

  private async maxAttemptNumber(db: Kysely<Database>, enrollmentId: string): Promise<number> {
    const r = await db
      .selectFrom('attempts')
      .select((eb) => eb.fn.max('attempt_number').as('n'))
      .where('enrollment_id', '=', enrollmentId)
      .executeTakeFirst();
    return Number(r?.n ?? 0);
  }

  /** Per attempt, not per address: a whole office can share one address. */
  private async rateLimit(attemptId: string): Promise<void> {
    if (!this.redis) return;
    const key = `rl:answer:${attemptId}:${Math.floor(Date.now() / 60000)}`;
    const count = await this.redis.incr(key);
    if (count === 1) await this.redis.expire(key, 61);
    if (count > ANSWER_SAVES_PER_MINUTE) throw new AppError(429, 'RATE_LIMITED', 'Answers are being saved too quickly. Please wait a moment.');
  }
}

/** Proctored exam: Quiz and Descriptive Exam courses with Proctored ticked. A Practice Test and Homework are never proctored. */
export const isProctored = (e: EnrollmentRow) =>
  e.version.isProctored && !!e.version.test && e.version.moduleType !== 'PRACTICE_TEST' && e.version.moduleType !== 'HOMEWORK_HELPER';

/**
 * Where the enrollment goes after an attempt ends with `attemptStatus` (also used by review decisions).
 * A pass elsewhere stays a pass; under review holds it open; otherwise it fails once no attempts are left.
 */
export function nextEnrollmentStatus(e: Pick<EnrollmentRow, 'status' | 'allowedAttempts'>, attemptStatus: string, used: number, otherPending = false): EnrollmentRow['status'] {
  if (e.status === 'PASSED') return 'PASSED';
  if (attemptStatus === 'PASSED') return 'PASSED';
  if (attemptStatus === 'NEEDS_REVIEW' || attemptStatus === 'GRADING' || attemptStatus === 'IN_PROGRESS' || otherPending) return 'IN_PROGRESS';
  if (e.allowedAttempts != null && used >= e.allowedAttempts) return 'FAILED';
  return 'IN_PROGRESS';
}

/** For the worker process, which runs without Nest: submits expired attempts. */
export function autoSubmitter(db: DB, certificates: CertificateIssuer): AttemptService {
  const uow = new UnitOfWork(db);
  return new AttemptService(db, uow, new LearningService(db, uow, certificates), null);
}

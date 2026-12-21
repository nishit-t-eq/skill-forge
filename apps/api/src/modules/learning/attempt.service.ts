import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  DEADLINE_GRACE_SECONDS,
  drawAttempt,
  gradeAttempt,
  isPassingScore,
  mayReveal,
  type AttemptAnswers,
  type AttemptDraw,
  type LearnerAttempt,
  type LearnerAttemptSummary,
  type SaveAnswerInput,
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
import type { Database } from '../../db/types';
import type { CertificateIssuer } from '../certificates/certificate-issuer';
import { appendEvent } from './attempt-events';
import { LearningService, type EnrollmentRow } from './learning.service';
import { contentDone } from './progress';
import { clock } from '../../common/clock';

/** Answer saves allowed per attempt per minute (spec 5.5). */
export const ANSWER_SAVES_PER_MINUTE = 120;

interface AttemptRow {
  id: string;
  enrollment_id: string;
  attempt_number: number;
  status: string;
  started_at: Date;
  deadline_at: Date | null;
  submitted_at: Date | null;
  score: number | null;
  passed: number | null;
  draw: AttemptDraw | null;
  answers_json: AttemptAnswers | null;
}

const ATTEMPT_COLUMNS = [
  'id',
  'enrollment_id',
  'attempt_number',
  'status',
  'started_at',
  'deadline_at',
  'submitted_at',
  'score',
  'passed',
  'draw',
  'answers_json',
] as const;

const COUNTED = ['IN_PROGRESS', 'PASSED', 'FAILED'] as const;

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
  ) {}

  /** Starts an attempt, or returns the one already open (a second tab continues it). */
  async start(actor: Actor, meta: RequestMeta, enrollmentId: string): Promise<LearnerAttempt> {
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
      const used = await this.countAttempts(ctx.tx, e.id);
      const locked = this.learning.lockedReason(fresh, items, used);
      if (locked) {
        const code = !contentDone(items) ? 'CONTENT_NOT_DONE' : fresh.status === 'PASSED' ? 'ALREADY_PASSED' : 'NO_ATTEMPTS_LEFT';
        throw AppError.unprocessable(code, locked);
      }

      const seed = randomBytes(8).toString('hex');
      const draw = drawAttempt(test, seed);
      const id = newId();
      const deadline = e.version.timeLimitMinutes ? new Date(now.getTime() + e.version.timeLimitMinutes * 60_000) : null;
      const attemptNumber = (await this.maxAttemptNumber(ctx.tx, e.id)) + 1;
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
          answers_json: JSON.stringify({}),
        })
        .execute();
      if (fresh.status === 'NOT_STARTED') {
        await ctx.tx.updateTable('enrollments').set({ status: 'IN_PROGRESS', started_at: now }).where('id', '=', e.id).execute();
      }
      await appendEvent(ctx.tx, id, 'attempt.started', { attemptNumber, questionKeys: draw.questionKeys, deadlineAt: deadline?.toISOString() ?? null }, now);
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
        },
      });
      return id;
    });
    return this.get(actor, attemptId);
  }

  /** Saves one answer while the attempt is open (spec 5.5 point 3). */
  async saveAnswer(actor: Actor, attemptId: string, questionKey: string, input: SaveAnswerInput): Promise<{ savedAt: string }> {
    await this.rateLimit(attemptId);
    return this.uow.run(toUowActor(actor), null, async (ctx) => {
      const { attempt, enrollmentId } = await this.attemptFor(actor, attemptId, ctx.tx, true);
      const e = await this.learning.enrollment(actor, enrollmentId, ctx.tx);
      const now = clock.now();
      if (attempt.status !== 'IN_PROGRESS') throw AppError.conflict('ATTEMPT_CLOSED', 'This attempt has been submitted.');
      if (expired(attempt, now)) throw AppError.conflict('ATTEMPT_TIME_UP', 'The time for this attempt is up. Your saved answers will be submitted.');
      const draw = attempt.draw!;
      const q = draw.questionKeys.includes(questionKey) ? e.version.test!.questions.find((x) => x.key === questionKey) : undefined;
      if (!q) throw AppError.notFound('Question');
      const ids = input.optionIds;
      const known = new Set(q.options.map((o) => o.id));
      if (new Set(ids).size !== ids.length || ids.some((id) => !known.has(id))) {
        throw AppError.unprocessable('INVALID_OPTION', 'Choose options from this question only.');
      }
      if (q.type !== 'MCQ_MULTI' && ids.length > 1) throw AppError.unprocessable('INVALID_OPTION', 'Choose one option.');
      const answers: AttemptAnswers = { ...(attempt.answers_json ?? {}), [questionKey]: ids };
      if (ids.length === 0) delete answers[questionKey];
      await ctx.tx.updateTable('attempts').set({ answers_json: JSON.stringify(answers) }).where('id', '=', attempt.id).execute();
      await appendEvent(ctx.tx, attempt.id, 'answer.saved', { questionKey, optionIds: ids }, now);
      return { savedAt: now.toISOString() };
    });
  }

  async submit(actor: Actor, meta: RequestMeta, attemptId: string): Promise<LearnerAttempt> {
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const owned = await this.attemptFor(actor, attemptId, ctx.tx, false);
      // Lock order: enrollment, then attempt (as in start), so the two cannot deadlock.
      const e = await this.learning.enrollment(actor, owned.enrollmentId, ctx.tx, true);
      const { attempt } = await this.attemptFor(actor, attemptId, ctx.tx, true);
      if (attempt.status !== 'IN_PROGRESS') throw AppError.conflict('ATTEMPT_CLOSED', 'This attempt has been submitted.');
      const now = clock.now();
      await this.finish(ctx, e, attempt, expired(attempt, now), now);
    });
    return this.get(actor, attemptId);
  }

  async get(actor: Actor, attemptId: string): Promise<LearnerAttempt> {
    const { attempt, enrollmentId } = await this.attemptFor(actor, attemptId, this.db, false);
    const e = await this.learning.enrollment(actor, enrollmentId, this.db);
    const used = await this.countAttempts(this.db, e.id);
    const summary = (await this.learning.attemptSummaries(e.id, this.db)).find((s) => s.id === attempt.id);
    return this.toLearner(e, attempt, used, summary?.autoSubmitted ?? false);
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
      if (submitted) done++;
    }
    return done;
  }

  /** Grades and closes an attempt, then moves the enrollment on (spec 5.2 completion). */
  private async finish(ctx: UowContext, e: EnrollmentRow, attempt: AttemptRow, auto: boolean, now: Date): Promise<void> {
    const test = e.version.test!;
    const grade = gradeAttempt(test, attempt.draw!, attempt.answers_json ?? {});
    const passed = isPassingScore(grade.score, e.version.passingScore);
    await ctx.tx
      .updateTable('attempts')
      .set({ status: passed ? 'PASSED' : 'FAILED', submitted_at: now, score: grade.score, passed })
      .where('id', '=', attempt.id)
      .execute();
    const used = await this.countAttempts(ctx.tx, e.id);
    const result = { score: grade.score, passed, pointsEarned: grade.pointsEarned, pointsPossible: grade.pointsPossible };
    await appendEvent(ctx.tx, attempt.id, auto ? 'attempt.auto_submitted' : 'attempt.submitted', result, now);

    let status = e.status;
    if (e.status !== 'PASSED') {
      if (passed) status = 'PASSED';
      else if (e.allowedAttempts != null && used >= e.allowedAttempts) status = 'FAILED';
      else status = 'IN_PROGRESS';
    }
    if (status !== e.status || passed) {
      await ctx.tx
        .updateTable('enrollments')
        .set({ status, ...(status === 'PASSED' && e.status !== 'PASSED' ? { progress_pct: 100, completed_at: now } : {}) })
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
        enrollmentStatus: status,
      },
    });
    if (status === 'PASSED' && e.status !== 'PASSED') await this.learning.completed(ctx, e, attempt.id);
  }

  private toLearner(e: EnrollmentRow, a: AttemptRow, attemptsUsed: number, autoSubmitted: boolean): LearnerAttempt {
    const test = e.version.test!;
    const draw = a.draw!;
    const byKey = new Map(test.questions.map((q) => [q.key, q]));
    const hints = e.version.moduleType === 'PRACTICE_TEST' && test.hintsAllowed;
    const submitted = a.status !== 'IN_PROGRESS';
    const answers = a.answers_json ?? {};
    const grade = submitted ? gradeAttempt(test, draw, answers) : null;
    const reveal =
      submitted &&
      mayReveal(test.revealRule, { passed: !!a.passed || e.status === 'PASSED', attemptsUsed, allowedAttempts: e.allowedAttempts });
    return {
      id: a.id,
      attemptNumber: a.attempt_number,
      status: a.status as LearnerAttemptSummary['status'],
      startedAt: new Date(a.started_at).toISOString(),
      submittedAt: a.submitted_at ? new Date(a.submitted_at).toISOString() : null,
      autoSubmitted,
      score: a.score == null ? null : Number(a.score),
      passed: a.passed == null ? null : !!a.passed,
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
        };
      }),
      answers,
      result: grade ? { pointsEarned: grade.pointsEarned, pointsPossible: grade.pointsPossible } : null,
      review:
        reveal && grade
          ? grade.questions.map((g) => {
              const q = byKey.get(g.key)!;
              return { key: g.key, correctOptionIds: q.options.filter((o) => o.isCorrect).map((o) => o.id), explanation: q.explanation, earned: g.pointsEarned };
            })
          : null,
      attemptsUsed,
      allowedAttempts: e.allowedAttempts,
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
      .where('t.status', 'in', [...COUNTED]);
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

  /** Attempts that count against the limit: every attempt started, except voided ones. */
  private async countAttempts(db: Kysely<Database>, enrollmentId: string): Promise<number> {
    const r = await db
      .selectFrom('attempts')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('enrollment_id', '=', enrollmentId)
      .where('status', 'in', [...COUNTED])
      .executeTakeFirst();
    return Number(r?.n ?? 0);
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

/** For the worker process, which runs without Nest: submits expired attempts. */
export function autoSubmitter(db: DB, certificates: CertificateIssuer): AttemptService {
  const uow = new UnitOfWork(db);
  return new AttemptService(db, uow, new LearningService(db, uow, certificates), null);
}

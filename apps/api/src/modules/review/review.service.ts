import { Inject, Injectable } from '@nestjs/common';
import {
  addDays,
  countWords,
  INTEGRITY_EVENT_LABELS,
  isWrittenModule,
  percentOf,
  RETURNED_NOTE,
  REVIEW_ESCALATION_WORKING_DAYS,
  gradeAttempt,
  isPassingScore,
  isScormType,
  scoreIntegrity,
  workingDaysWaited,
  type AttemptAnswers,
  type AttemptDraw,
  type FrozenTest,
  type GradeInput,
  type GradingView,
  type ReturnInput,
  type IntegrityVerdict,
  type ReviewAction,
  type ReviewDecisionInput,
  type ReviewDecisionView,
  type ReviewDetail,
  type ReviewFilter,
  type ReviewQueueItem,
  type ReviewQueueQuery,
  type ReviewQueueResponse,
  type ReviewSummary,
  type ReviewerRole,
  type StoredReviewAction,
} from '@skillforge/shared';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import type { Actor, RequestMeta } from '../../common/actor';
import { clock } from '../../common/clock';
import { companyDateOf, companyDayStart, companyTimeZone, todayInZone } from '../../common/company-time';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork, type UowContext } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import type { AttemptStatus, Database } from '../../db/types';
import { CertificateService } from '../certificates/certificate.service';
import { ScopeService, type Visibility } from '../iam/scope.service';
import { policyFor, scoredEvents } from '../integrity/integrity-scoring';
import { verifyChain } from '../learning/attempt-events';
import { attemptsUsed } from '../learning/attempt-count';
import { attemptFiles, rubricScores } from '../learning/attempt-files';
import { nextEnrollmentStatus } from '../learning/attempt.service';
import { LearningService } from '../learning/learning.service';
import { linkedFile } from '../homework/submission-download';

/** Reason written on a certificate revoked because L&D changed an approved pass (spec 5.3). */
export const OVERRIDE_REVOKE_REASON = 'Review decision changed';
/** Statuses of an enrollment whose person is still taking the course (they must not see its answers). */
const STILL_TAKING = ['NOT_STARTED', 'IN_PROGRESS', 'FAILED'] as const;

interface Row {
  attempt_id: string;
  attempt_number: number;
  status: AttemptStatus;
  submitted_at: Date | null;
  started_at: Date;
  score: number | null;
  integrity_score: number | null;
  integrity_verdict: IntegrityVerdict | null;
  integrity_policy_id: string | null;
  review_reason: string | null;
  client_device: string | null;
  attempt_given_back: number;
  enrollment_id: string;
  person_id: string;
  person_name: string;
  manager_id: string | null;
  manager_active: number | null;
  course_id: string;
  course_title: string;
  version_number: number;
  passing_score: number | null;
  module_type: string;
  result_note: string | null;
  grader_notes: string | null;
}

interface DecisionRow {
  id: string;
  attempt_id: string;
  action: StoredReviewAction;
  decided_as: ReviewerRole;
  decided_by: string;
  full_name: string;
  note: string;
  give_back: number;
  status_before: string;
  status_after: string;
  previous_decision_id: string | null;
  created_at: Date;
}

/** The queue rules as SQL conditions over the queue query (see `conditions`). */
interface QueueConditions {
  decided: RawBuilder<boolean>;
  overdue: RawBuilder<boolean>;
  noManager: RawBuilder<boolean>;
  isManager: RawBuilder<boolean>;
  viewerTaking: RawBuilder<boolean>;
}

/** An item with everything the rules need, for one viewer. */
interface Assessed {
  row: Row;
  history: DecisionRow[];
  current: DecisionRow | null;
  waited: number;
  overdue: boolean;
  noManager: boolean;
  /** How this viewer would decide: as the person's manager, as L&D, or not at all. */
  role: ReviewerRole | null;
  canDecide: boolean;
  canOverride: boolean;
  blockedReason: string | null;
  /** Written work graded through `grade`/`return` rather than the integrity decisions (ADR-025). */
  gradeFlow: boolean;
  /** The viewer is still taking this course: answers are hidden and they cannot decide. */
  viewerTaking: boolean;
}

/**
 * Whether "Approve pass" can be offered. A SCORM package decides its own pass (ADR-026), sometimes without a
 * score, so a SCORM attempt held for time (ADR-029) reached it; anything else needs the score at the pass mark.
 */
function reachedPassMark(r: Pick<Row, 'module_type' | 'review_reason' | 'score' | 'passing_score'>): boolean {
  if (isScormType(r.module_type) && r.review_reason != null) return true;
  return r.score != null && isPassingScore(Number(r.score), r.passing_score == null ? null : Number(r.passing_score));
}

const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);
const dateOnly = (d: Date | string) => new Date(d).toISOString().slice(0, 10);
const statusFor: Record<Exclude<ReviewAction, 'NOTE'>, AttemptStatus> = { APPROVE_PASS: 'PASSED', CONFIRM_FAIL: 'FAILED', VOID: 'VOIDED' };

const toDecisionView = (d: DecisionRow): ReviewDecisionView => ({
  id: d.id,
  action: d.action,
  decidedAs: d.decided_as,
  decidedBy: { id: d.decided_by, fullName: d.full_name },
  note: d.note,
  giveBack: !!d.give_back,
  statusBefore: d.status_before,
  statusAfter: d.status_after,
  previousDecisionId: d.previous_decision_id,
  at: iso(d.created_at)!,
});

/**
 * The review queue (spec 5, ADR-024). Proctored attempts flagged for review or voided wait here for a
 * decision. The person's manager decides first; L&D sees an item once it has waited 3 working days
 * (weekdays minus company holidays), or at once when the person has no manager, and can change any
 * decision with a note. Auditors read decided items. Every decision is a new row and is audited.
 */
@Injectable()
export class ReviewService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly scope: ScopeService,
    private readonly learning: LearningService,
    private readonly certificates: CertificateService,
  ) {}

  /**
   * One page of the queue (TD-50): the filter, the count and the page are worked out in the database with
   * the same rules `assess` applies to each item, so only the items on the page are loaded and assessed.
   */
  async queue(actor: Actor, q: ReviewQueueQuery): Promise<ReviewQueueResponse> {
    const empty: ReviewQueueResponse = { filter: q.filter, items: [], total: 0, page: q.page, pageSize: q.pageSize, pageCount: 1 };
    this.assertCanRead(actor);
    // Read-only viewers (Auditors) see decided items only.
    if (this.isReadOnly(actor) && q.filter !== 'decided' && q.filter !== 'all') return empty;
    const v = await this.scope.visibility(actor);
    if (!v.all && v.userIds.length === 0) return empty;
    const c = await this.conditions(actor, v);
    const shown = this.isReadOnly(actor) ? c.decided : this.matchSql(c, q.filter);
    const match = q.enrollmentId ? sql<boolean>`(${shown} AND e.id = ${q.enrollmentId})` : shown;
    const counted = await this.base(this.db, actor, v).select(sql<number>`COUNT(*)`.as('n')).where(match).executeTakeFirst();
    const total = Number(counted?.n ?? 0);
    const pageCount = Math.max(1, Math.ceil(total / q.pageSize));
    if ((q.page - 1) * q.pageSize >= total) return { ...empty, total, pageCount };
    // Waiting work oldest first; history newest first.
    const oldestFirst = q.filter === 'waiting' || q.filter === 'overdue' || q.filter === 'grade';
    const rows = await this.rows(this.db, actor, v, match, { oldestFirst, limit: q.pageSize, offset: (q.page - 1) * q.pageSize });
    const items = await this.assess(actor, this.db, rows, v);
    return { filter: q.filter, items: items.map((a) => this.toItem(a)), total, page: q.page, pageSize: q.pageSize, pageCount };
  }

  /**
   * People with an item still open in the queue (flagged, held or waiting to be graded, no decision yet) that this
   * viewer can open there: the Weekly Matrix "Flagged" filter (ADR-035). Read-only viewers never see open items in
   * the queue, so they are refused here instead of getting a misleading empty list.
   */
  async peopleWithOpenItems(actor: Actor): Promise<string[]> {
    this.assertCanRead(actor);
    if (this.isReadOnly(actor)) throw AppError.forbidden('Only people who decide in the review queue can filter by flagged.');
    const v = await this.scope.visibility(actor);
    if (!v.all && v.userIds.length === 0) return [];
    const c = await this.conditions(actor, v);
    const rows = await this.base(this.db, actor, v).select('u.id').distinct().where(sql<boolean>`NOT ${c.decided}`).execute();
    return rows.map((r) => r.id);
  }

  /** The menu badge: items waiting for this person's decision, counted in the database. */
  async summary(actor: Actor): Promise<ReviewSummary> {
    if (!actor.permissions.includes('review:decide')) return { waiting: 0, overdue: 0 };
    const v = await this.scope.visibility(actor);
    if (!v.all && v.userIds.length === 0) return { waiting: 0, overdue: 0 };
    const c = await this.conditions(actor, v);
    // As `canDecide` in `assess`: not decided, the viewer is not taking the course, and they decide as the
    // manager, or as L&D once the item has waited 3 working days or has no manager.
    const asLnd = actor.permissions.includes('review:override') ? sql<boolean>`(${c.overdue} OR ${c.noManager})` : sql<boolean>`FALSE`;
    const r = await this.base(this.db, actor, v)
      .select([sql<number>`COUNT(*)`.as('waiting'), sql<number>`COALESCE(SUM(CASE WHEN ${c.overdue} THEN 1 ELSE 0 END), 0)`.as('overdue')])
      .where(sql<boolean>`NOT ${c.decided} AND NOT ${c.viewerTaking} AND (${c.isManager} OR ${asLnd})`)
      .executeTakeFirst();
    return { waiting: Number(r?.waiting ?? 0), overdue: Number(r?.overdue ?? 0) };
  }

  async detail(actor: Actor, attemptId: string): Promise<ReviewDetail> {
    const a = await this.assessOne(actor, this.db, attemptId);
    const r = a.row;
    const version = await this.db
      .selectFrom('attempts as t')
      .innerJoin('course_versions as v', 'v.id', 't.course_version_id')
      .innerJoin('enrollments as e', 'e.id', 't.enrollment_id')
      .select(['v.config', 't.draw', 't.answers_json', 'e.allowed_attempts'])
      .where('t.id', '=', attemptId)
      .executeTakeFirstOrThrow();
    const test = ((version.config ?? {}) as { test?: FrozenTest | null }).test ?? null;
    const draw = version.draw as AttemptDraw | null;
    const answers = (version.answers_json ?? {}) as AttemptAnswers;
    const grade = test && draw ? gradeAttempt(test, draw, answers) : null;
    const byKey = new Map((test?.questions ?? []).map((q) => [q.key, q]));

    const [events, brokenAt, used, policy, certificate] = await Promise.all([
      this.db.selectFrom('attempt_events').select(['sequence_no', 'event_type', 'occurred_at', 'payload']).where('attempt_id', '=', attemptId).orderBy('sequence_no').execute(),
      verifyChain(this.db, attemptId),
      attemptsUsed(this.db, r.enrollment_id),
      r.integrity_policy_id ? policyFor(this.db, r.integrity_policy_id, actor.tenantId) : Promise.resolve(null),
      this.db
        .selectFrom('certificates')
        .select(['id', 'revoked_at', 'expires_at'])
        .where('enrollment_id', '=', r.enrollment_id)
        .where('tenant_id', '=', actor.tenantId)
        .orderBy(sql`revoked_at IS NULL`, 'desc')
        .orderBy('issued_at', 'desc')
        .executeTakeFirst(),
    ]);
    const integrity = policy ? scoreIntegrity(await scoredEvents(this.db, attemptId), policy.rules, { questionCount: draw?.questionKeys.length ?? 0 }) : null;
    const passMarkReached = reachedPassMark(r);
    const allowedActions: ReviewAction[] = [];
    if (!a.gradeFlow && (a.canDecide || a.canOverride)) {
      if (passMarkReached) allowedActions.push('APPROVE_PASS');
      allowedActions.push('CONFIRM_FAIL', 'VOID');
    }
    if (a.role || actor.permissions.includes('review:override')) allowedActions.push('NOTE');
    const now = clock.now();
    return {
      ...this.toItem(a),
      attemptsUsed: used,
      allowedAttempts: version.allowed_attempts,
      givenBack: !!r.attempt_given_back,
      startedAt: iso(r.started_at)!,
      clientDevice: r.client_device,
      policy: policy ? { id: policy.id, version: policy.version } : null,
      integrity,
      events: (a.viewerTaking ? [] : events).map((e) => {
        const payload = (e.payload ?? {}) as Record<string, unknown>;
        return {
          seq: e.sequence_no,
          type: e.event_type,
          label: INTEGRITY_EVENT_LABELS[e.event_type as keyof typeof INTEGRITY_EVENT_LABELS] ?? e.event_type,
          at: iso(e.occurred_at)!,
          clientAt: typeof payload.clientAt === 'string' ? payload.clientAt : null,
          payload,
        };
      }),
      chain: { intact: brokenAt === null, brokenAt },
      // Someone still taking this course sees no answers, correct options or model answers (security review 2026-12-22).
      answers: (a.viewerTaking ? [] : (draw?.questionKeys ?? [])).flatMap((key) => {
        const q = byKey.get(key);
        if (!q || q.written) return [];
        const chosen = new Set(answers[key] ?? []);
        return [
          {
            key,
            prompt: q.prompt,
            type: q.type,
            points: q.points,
            earned: grade?.questions.find((g) => g.key === key)?.pointsEarned ?? 0,
            options: q.options.map((o) => ({ id: o.id, text: o.text, isCorrect: o.isCorrect, chosen: chosen.has(o.id) })),
          },
        ];
      }),
      history: a.history.map(toDecisionView),
      passMarkReached,
      allowedActions,
      blockedReason: a.blockedReason,
      certificate: certificate
        ? { id: certificate.id, status: certificate.revoked_at ? 'REVOKED' : certificate.expires_at && new Date(certificate.expires_at) <= now ? 'EXPIRED' : 'VALID' }
        : null,
      grading: isWrittenModule(r.module_type) && !a.viewerTaking && test && draw ? await this.gradingView(a, test, draw, answers) : null,
    };
  }

  /** The grading panel: answers, model answers, keywords, draft and final points, files (reviewers only). */
  private async gradingView(a: Assessed, test: FrozenTest, draw: AttemptDraw, answers: AttemptAnswers): Promise<GradingView> {
    const r = a.row;
    const [scores, files] = await Promise.all([rubricScores(this.db, r.attempt_id), attemptFiles(this.db, [r.attempt_id])]);
    const byKey = new Map(test.questions.map((q) => [q.key, q]));
    const questions = draw.questionKeys.flatMap((key) => {
      const q = byKey.get(key);
      if (!q?.written) return [];
      const text = answers[key];
      const answer = typeof text === 'string' ? text : '';
      return [
        {
          questionKey: key,
          prompt: q.prompt,
          modelAnswer: q.written.modelAnswer,
          minWords: q.written.minWords,
          answer,
          wordCount: countWords(answer),
          items: q.written.items.map((i) => {
            const s = scores.find((x) => x.questionKey === key && x.itemKey === i.key);
            return { itemKey: i.key, label: i.label, maxPoints: i.maxPoints, keywords: i.keywords, draftPoints: s?.draftPoints ?? null, finalPoints: s?.finalPoints ?? null };
          }),
        },
      ];
    });
    return {
      kind: r.module_type === 'HOMEWORK_HELPER' ? 'HOMEWORK_HELPER' : 'DESCRIPTIVE_EXAM',
      questions,
      files: files.get(r.attempt_id) ?? [],
      pointsPossible: Math.round(questions.reduce((s, q) => s + q.items.reduce((t, i) => t + i.maxPoints, 0), 0) * 100) / 100,
      feedback: r.grader_notes,
      resultNote: r.result_note,
      integrityDecisionNeeded: a.gradeFlow && r.integrity_verdict === 'REVIEW' && !a.current,
      canGrade: a.gradeFlow && (a.canDecide || (a.canOverride && a.current?.action === 'GRADE')),
      canReturn: a.gradeFlow && r.module_type === 'HOMEWORK_HELPER' && a.canDecide,
    };
  }

  async decide(actor: Actor, meta: RequestMeta, attemptId: string, input: ReviewDecisionInput): Promise<ReviewDetail> {
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const a = await this.lockAndAssess(ctx, actor, attemptId);
      if (input.action === 'NOTE') return this.addNote(ctx, actor, a, input.note);
      if (a.gradeFlow) throw AppError.conflict('USE_GRADING', 'Written work is decided by grading it. Use Grade or Return for changes.');
      await this.applyDecision(ctx, actor, a, input);
    }, { readCommitted: true });
    return this.detail(actor, attemptId);
  }

  // ---- Decisions ----

  private async addNote(ctx: UowContext, actor: Actor, a: Assessed, note: string): Promise<void> {
    const as: ReviewerRole | null = a.role ?? (actor.permissions.includes('review:override') ? 'LND' : null);
    if (!as) throw AppError.forbidden('Only reviewers can add notes.');
    const id = newId();
    await ctx.tx
      .insertInto('review_decisions')
      .values({ id, tenant_id: actor.tenantId, attempt_id: a.row.attempt_id, action: 'NOTE', decided_by: actor.userId, decided_as: as, note, status_before: a.row.status, status_after: a.row.status, previous_decision_id: null, created_at: clock.now() })
      .execute();
    const used = await attemptsUsed(ctx.tx, a.row.enrollment_id);
    await ctx.audit({
      action: 'review.note',
      resourceType: 'attempt',
      resourceId: a.row.attempt_id,
      details: { decisionId: id, decidedAs: as, note, status: a.row.status, attemptsUsed: used, employeeId: a.row.person_id, courseId: a.row.course_id },
    });
  }

  private async applyDecision(ctx: UowContext, actor: Actor, a: Assessed, input: ReviewDecisionInput): Promise<void> {
    const r = a.row;
    const action = input.action as Exclude<ReviewAction, 'NOTE'>;
    const giveBack = action === 'VOID' && !!input.giveBack;
    const override = !!a.current;
    if (override) {
      if (!a.canOverride) throw AppError.conflict('ALREADY_DECIDED', 'A decision has already been made. An L&D Admin can change it.');
      if (a.current!.action === action && !!a.current!.give_back === giveBack) throw AppError.conflict('DECISION_UNCHANGED', 'That is already the decision.');
    } else if (!a.canDecide) {
      throw AppError.conflict('WAITING_FOR_MANAGER', a.blockedReason ?? 'You cannot decide on this attempt.');
    }
    if (action === 'APPROVE_PASS' && !reachedPassMark(r)) {
      throw AppError.unprocessable('BELOW_PASS_MARK', 'The score did not reach the pass mark, so the attempt cannot be approved as a pass.');
    }
    const decidedAs: ReviewerRole = override ? 'LND' : a.role!;
    const statusAfter = statusFor[action];
    const now = clock.now();
    const usedBefore = await attemptsUsed(ctx.tx, r.enrollment_id);
    await ctx.tx
      .updateTable('attempts')
      .set({ status: statusAfter, passed: action === 'APPROVE_PASS', attempt_given_back: giveBack ? 1 : 0, reviewed_at: now, reviewed_by: actor.userId })
      .where('id', '=', r.attempt_id)
      .execute();
    const decisionId = newId();
    await ctx.tx
      .insertInto('review_decisions')
      .values({
        id: decisionId,
        tenant_id: actor.tenantId,
        attempt_id: r.attempt_id,
        action,
        decided_by: actor.userId,
        decided_as: decidedAs,
        note: input.note,
        give_back: giveBack ? 1 : 0,
        status_before: r.status,
        status_after: statusAfter,
        previous_decision_id: a.current?.id ?? null,
        created_at: now,
      })
      .execute();
    const usedAfter = await attemptsUsed(ctx.tx, r.enrollment_id);

    const { e, enrollmentBefore, enrollmentAfter, certificateRevoked } = await this.settle(ctx, actor, r, statusAfter, usedAfter, now);

    await ctx.audit({
      action: override ? 'review.override' : 'review.decide',
      resourceType: 'attempt',
      resourceId: r.attempt_id,
      details: {
        decisionId,
        decision: action,
        decidedAs,
        note: input.note,
        employeeId: r.person_id,
        employeeName: r.person_name,
        courseId: r.course_id,
        courseTitle: r.course_title,
        attemptNumber: r.attempt_number,
        statusBefore: r.status,
        statusAfter,
        integrityScore: r.integrity_score,
        integrityVerdict: r.integrity_verdict,
        givenBack: giveBack,
        attemptsUsedBefore: usedBefore,
        attemptsUsed: usedAfter,
        allowedAttempts: e.allowedAttempts,
        enrollmentStatusBefore: enrollmentBefore,
        enrollmentStatusAfter: enrollmentAfter,
        previousDecisionId: a.current?.id ?? null,
        previousDecision: a.current?.action ?? null,
        certificateRevoked,
      },
    });
    await ctx.emit({ aggregateType: 'attempt', aggregateId: r.attempt_id, eventType: 'review.decided', payload: { attemptId: r.attempt_id, decisionId } });
    if (override) {
      await ctx.emit({ aggregateType: 'attempt', aggregateId: r.attempt_id, eventType: 'review.overridden', payload: { attemptId: r.attempt_id, decisionId } });
    }
  }

  /**
   * The enrollment, certificate and assignment follow a decision: a pass completes the course (and issues
   * the certificate); anything else revokes a certificate this attempt earned and moves the enrollment on.
   */
  private async settle(ctx: UowContext, actor: Actor, r: Row, statusAfter: AttemptStatus, usedAfter: number, now: Date) {
    const e = await this.learning.enrollment(null, r.enrollment_id, ctx.tx);
    const enrollmentBefore = e.status;
    let certificateRevoked: string | null = null;
    let enrollmentAfter = enrollmentBefore;
    if (statusAfter === 'PASSED') {
      if (e.status !== 'PASSED') {
        enrollmentAfter = 'PASSED';
        await ctx.tx.updateTable('enrollments').set({ status: 'PASSED', progress_pct: 100, completed_at: now }).where('id', '=', e.id).execute();
        await this.learning.completed(ctx, e, r.attempt_id);
      }
    } else {
      if (r.status === 'PASSED') certificateRevoked = await this.revokeFor(ctx, actor, r);
      const others = await ctx.tx
        .selectFrom('attempts')
        .select('status')
        .where('enrollment_id', '=', e.id)
        .where('id', '!=', r.attempt_id)
        .where('status', 'in', ['PASSED', 'IN_PROGRESS', 'NEEDS_REVIEW', 'GRADING'])
        .execute();
      const passedElsewhere = others.some((o) => o.status === 'PASSED');
      const pending = others.some((o) => o.status !== 'PASSED');
      enrollmentAfter = passedElsewhere ? 'PASSED' : nextEnrollmentStatus({ status: 'IN_PROGRESS', allowedAttempts: e.allowedAttempts }, statusAfter, usedAfter, pending);
      if (enrollmentAfter !== enrollmentBefore) {
        await ctx.tx
          .updateTable('enrollments')
          .set({ status: enrollmentAfter, ...(enrollmentBefore === 'PASSED' ? { completed_at: null } : {}) })
          .where('id', '=', e.id)
          .execute();
        if (enrollmentBefore === 'PASSED') {
          // The assignment is no longer complete.
          await ctx.tx.updateTable('assignments').set({ status: 'ACTIVE' }).where('id', '=', e.assignmentId).where('status', '=', 'COMPLETED').execute();
        }
      }
    }
    return { e, enrollmentBefore, enrollmentAfter, certificateRevoked };
  }

  // ---- Grading written work (Part 4b, ADR-025) ----

  /**
   * Locks the enrollment, then the attempt (as in submit), and assesses it for this viewer. Callers run at
   * read committed, so a request that waited on these locks sees the decision committed ahead of it.
   */
  private async lockAndAssess(ctx: UowContext, actor: Actor, attemptId: string): Promise<Assessed> {
    const head = await ctx.tx.selectFrom('attempts').select('enrollment_id').where('id', '=', attemptId).executeTakeFirst();
    if (!head) throw AppError.notFound('Attempt');
    await ctx.tx.selectFrom('enrollments').select('id').where('id', '=', head.enrollment_id).forUpdate().executeTakeFirst();
    await ctx.tx.selectFrom('attempts').select('id').where('id', '=', attemptId).forUpdate().executeTakeFirst();
    return this.assessOne(actor, ctx.tx, attemptId);
  }

  /**
   * Finalizes the grade of written work (spec 6.3, Q7.9/Q7.10): final points per rubric item and feedback
   * set PASSED or FAILED from the total and the pass mark. When the attempt is also flagged for integrity
   * review, the same request settles it (one decision). L&D can change a grade later with new points.
   */
  async grade(actor: Actor, meta: RequestMeta, attemptId: string, input: GradeInput): Promise<ReviewDetail> {
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const a = await this.lockAndAssess(ctx, actor, attemptId);
      const r = a.row;
      if (!a.gradeFlow) throw AppError.conflict('NOT_WRITTEN_WORK', 'This attempt has no written work to grade.');
      const override = !!a.current;
      if (override) {
        if (!a.canOverride) throw AppError.conflict('ALREADY_DECIDED', 'This work has already been graded. An L&D Admin can change the grade.');
        if (a.current!.action === 'RETURN') throw AppError.conflict('RETURNED', 'This homework was returned for changes. Grade the next attempt instead.');
      } else if (!a.canDecide) {
        throw AppError.conflict('WAITING_FOR_MANAGER', a.blockedReason ?? 'You cannot grade this work.');
      }
      const integrityNeeded = r.integrity_verdict === 'REVIEW' && !override;
      if (integrityNeeded && !input.integrity) {
        throw AppError.unprocessable('INTEGRITY_DECISION_REQUIRED', 'This attempt was also flagged by the exam integrity checks. Decide on it with the grade.');
      }
      if (!integrityNeeded && input.integrity) throw AppError.unprocessable('NO_INTEGRITY_FLAG', 'This attempt needs no integrity decision.');

      const { test, draw } = await this.writtenTest(ctx.tx, attemptId);
      const expected = draw.questionKeys.flatMap((key) => (test.questions.find((q) => q.key === key)?.written?.items ?? []).map((item) => ({ key, item })));
      const given = new Map(input.items.map((i) => [`${i.questionKey}/${i.itemKey}`, i.points]));
      if (given.size !== input.items.length || given.size !== expected.length || expected.some((x) => !given.has(`${x.key}/${x.item.key}`))) {
        throw AppError.unprocessable('GRADE_INCOMPLETE', 'Give points for every rubric item, once each.');
      }
      const tooHigh = expected.find((x) => given.get(`${x.key}/${x.item.key}`)! > x.item.maxPoints);
      if (tooHigh) throw AppError.unprocessable('POINTS_TOO_HIGH', `“${tooHigh.item.label}” is worth at most ${tooHigh.item.maxPoints} points.`);

      const earned = Math.round(input.items.reduce((s, i) => s + i.points, 0) * 100) / 100;
      const possible = Math.round(expected.reduce((s, x) => s + x.item.maxPoints, 0) * 100) / 100;
      const score = percentOf(earned, possible);
      const passingScore = r.passing_score == null ? null : Number(r.passing_score);
      const reached = isPassingScore(score, passingScore);
      const statusAfter: AttemptStatus = input.integrity === 'VOID' ? 'VOIDED' : input.integrity === 'CONFIRM_FAIL' || !reached ? 'FAILED' : 'PASSED';
      const giveBack = input.integrity === 'VOID' && !!input.giveBack;
      const now = clock.now();
      const usedBefore = await attemptsUsed(ctx.tx, r.enrollment_id);
      for (const x of expected) {
        const points = given.get(`${x.key}/${x.item.key}`)!;
        await ctx.tx
          .insertInto('attempt_rubric_scores')
          .values({ attempt_id: r.attempt_id, question_key: x.key, item_key: x.item.key, draft_points: 0, final_points: points })
          .onDuplicateKeyUpdate({ final_points: points })
          .execute();
      }
      await ctx.tx
        .updateTable('attempts')
        .set({
          status: statusAfter,
          score,
          passed: statusAfter === 'PASSED',
          grader_notes: input.feedback,
          graded_by: actor.userId,
          result_note: null,
          attempt_given_back: giveBack ? 1 : 0,
          reviewed_at: now,
          reviewed_by: actor.userId,
        })
        .where('id', '=', r.attempt_id)
        .execute();
      const decisionId = newId();
      const decidedAs: ReviewerRole = override ? 'LND' : a.role!;
      await ctx.tx
        .insertInto('review_decisions')
        .values({
          id: decisionId,
          tenant_id: actor.tenantId,
          attempt_id: r.attempt_id,
          action: 'GRADE',
          decided_by: actor.userId,
          decided_as: decidedAs,
          note: input.feedback,
          give_back: giveBack ? 1 : 0,
          status_before: r.status,
          status_after: statusAfter,
          previous_decision_id: a.current?.id ?? null,
          created_at: now,
        })
        .execute();
      const usedAfter = await attemptsUsed(ctx.tx, r.enrollment_id);
      const settled = await this.settle(ctx, actor, r, statusAfter, usedAfter, now);
      await ctx.audit({
        action: override ? 'review.grade_override' : 'review.grade',
        resourceType: 'attempt',
        resourceId: r.attempt_id,
        details: {
          decisionId,
          decidedAs,
          feedback: input.feedback,
          employeeId: r.person_id,
          employeeName: r.person_name,
          courseId: r.course_id,
          courseTitle: r.course_title,
          attemptNumber: r.attempt_number,
          points: input.items,
          pointsEarned: earned,
          pointsPossible: possible,
          score,
          passingScore,
          statusBefore: r.status,
          statusAfter,
          integrityScore: r.integrity_score,
          integrityVerdict: r.integrity_verdict,
          integrityDecision: input.integrity ?? null,
          givenBack: giveBack,
          attemptsUsedBefore: usedBefore,
          attemptsUsed: usedAfter,
          allowedAttempts: settled.e.allowedAttempts,
          enrollmentStatusBefore: settled.enrollmentBefore,
          enrollmentStatusAfter: settled.enrollmentAfter,
          previousDecisionId: a.current?.id ?? null,
          previousDecision: a.current?.action ?? null,
          certificateRevoked: settled.certificateRevoked,
        },
      });
      await ctx.emit({ aggregateType: 'attempt', aggregateId: r.attempt_id, eventType: 'review.decided', payload: { attemptId: r.attempt_id, decisionId } });
      if (override) {
        await ctx.emit({ aggregateType: 'attempt', aggregateId: r.attempt_id, eventType: 'review.overridden', payload: { attemptId: r.attempt_id, decisionId } });
      }
    }, { readCommitted: true });
    return this.detail(actor, attemptId);
  }

  /**
   * Returns Homework for changes (spec 7.3, Q7.13): the attempt ends FAILED with result "Returned" and the
   * feedback; the next attempt starts pre-filled. It counts toward the attempt limit; give-back does not apply.
   */
  async returnForChanges(actor: Actor, meta: RequestMeta, attemptId: string, input: ReturnInput): Promise<ReviewDetail> {
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const a = await this.lockAndAssess(ctx, actor, attemptId);
      const r = a.row;
      if (!a.gradeFlow || r.module_type !== 'HOMEWORK_HELPER') throw AppError.conflict('NOT_HOMEWORK', 'Only homework can be returned for changes.');
      if (a.current) throw AppError.conflict('ALREADY_DECIDED', 'This work has already been graded or returned.');
      if (!a.canDecide) throw AppError.conflict('WAITING_FOR_MANAGER', a.blockedReason ?? 'You cannot return this work.');
      const now = clock.now();
      const usedBefore = await attemptsUsed(ctx.tx, r.enrollment_id);
      await ctx.tx
        .updateTable('attempts')
        .set({ status: 'FAILED', passed: false, score: null, result_note: RETURNED_NOTE, grader_notes: input.feedback, graded_by: actor.userId, reviewed_at: now, reviewed_by: actor.userId })
        .where('id', '=', r.attempt_id)
        .execute();
      const decisionId = newId();
      await ctx.tx
        .insertInto('review_decisions')
        .values({
          id: decisionId,
          tenant_id: actor.tenantId,
          attempt_id: r.attempt_id,
          action: 'RETURN',
          decided_by: actor.userId,
          decided_as: a.role!,
          note: input.feedback,
          status_before: r.status,
          status_after: 'FAILED',
          previous_decision_id: null,
          created_at: now,
        })
        .execute();
      const usedAfter = await attemptsUsed(ctx.tx, r.enrollment_id);
      const settled = await this.settle(ctx, actor, r, 'FAILED', usedAfter, now);
      const allowed = settled.e.allowedAttempts;
      await ctx.audit({
        action: 'review.return',
        resourceType: 'attempt',
        resourceId: r.attempt_id,
        details: {
          decisionId,
          decidedAs: a.role,
          feedback: input.feedback,
          employeeId: r.person_id,
          employeeName: r.person_name,
          courseId: r.course_id,
          courseTitle: r.course_title,
          attemptNumber: r.attempt_number,
          statusBefore: r.status,
          statusAfter: 'FAILED',
          resultNote: RETURNED_NOTE,
          attemptsUsedBefore: usedBefore,
          attemptsUsed: usedAfter,
          allowedAttempts: allowed,
          attemptsLeft: allowed == null ? null : Math.max(0, allowed - usedAfter),
          enrollmentStatusBefore: settled.enrollmentBefore,
          enrollmentStatusAfter: settled.enrollmentAfter,
        },
      });
      await ctx.emit({ aggregateType: 'attempt', aggregateId: r.attempt_id, eventType: 'review.decided', payload: { attemptId: r.attempt_id, decisionId } });
    }, { readCommitted: true });
    return this.detail(actor, attemptId);
  }

  /** A hand-in file of an attempt this viewer may see (the person's graders, L&D, Auditors once decided). */
  async file(actor: Actor, attemptId: string, fileId: string) {
    await this.assessOne(actor, this.db, attemptId);
    return linkedFile(this.db, actor.tenantId, attemptId, fileId);
  }

  private async writtenTest(db: Kysely<Database>, attemptId: string): Promise<{ test: FrozenTest; draw: AttemptDraw }> {
    const v = await db
      .selectFrom('attempts as t')
      .innerJoin('course_versions as v', 'v.id', 't.course_version_id')
      .select(['v.config', 't.draw'])
      .where('t.id', '=', attemptId)
      .executeTakeFirstOrThrow();
    const test = ((v.config ?? {}) as { test?: FrozenTest | null }).test;
    if (!test || !v.draw) throw AppError.conflict('NOT_WRITTEN_WORK', 'This attempt has no written work to grade.');
    return { test, draw: v.draw as AttemptDraw };
  }

  /** The certificate this attempt earned, revoked with the existing rules (spec 5.3). */
  private async revokeFor(ctx: UowContext, actor: Actor, r: Row): Promise<string | null> {
    const certs = await ctx.tx.selectFrom('certificates').select(['id', 'payload_json', 'revoked_at']).where('enrollment_id', '=', r.enrollment_id).where('tenant_id', '=', actor.tenantId).execute();
    const mine = certs.find((c) => !c.revoked_at && (c.payload_json as { evidence?: { attempt_id?: string | null } } | null)?.evidence?.attempt_id === r.attempt_id);
    if (!mine) return null;
    await this.certificates.revokeWithin(ctx, actor.userId, mine.id, OVERRIDE_REVOKE_REASON);
    return mine.id;
  }

  // ---- Who sees what ----

  private isReadOnly(actor: Actor): boolean {
    return !actor.permissions.includes('review:decide');
  }

  private assertCanRead(actor: Actor): void {
    if (!actor.permissions.includes('review:read') && !actor.permissions.includes('review:decide')) throw AppError.forbidden();
  }

  /** Which items a viewer who decides sees under each filter (spec 5), as SQL. */
  private matchSql(c: QueueConditions, filter: ReviewFilter): RawBuilder<boolean> {
    if (filter === 'decided') return c.decided;
    if (filter === 'all') return sql<boolean>`TRUE`;
    if (filter === 'overdue') return sql<boolean>`(NOT ${c.decided} AND ${c.overdue})`;
    // Waiting: what this person is expected to act on.
    const expected = sql<boolean>`(${c.isManager} OR ${c.overdue} OR ${c.noManager})`;
    if (filter === 'grade') return sql<boolean>`(NOT ${c.decided} AND t.status = 'GRADING' AND ${expected})`;
    return sql<boolean>`(NOT ${c.decided} AND ${expected})`;
  }

  /**
   * The rules of `assess` as SQL over the queue query's aliases (t attempt, e enrollment, u person,
   * m manager). Each is TRUE or FALSE, never NULL, so it can be negated.
   */
  private async conditions(actor: Actor, v: Visibility): Promise<QueueConditions> {
    const taking = (who: RawBuilder<unknown>) => sql<boolean>`EXISTS (
      SELECT 1 FROM enrollments te JOIN assignments ta ON ta.id = te.assignment_id
      WHERE ta.tenant_id = ${actor.tenantId} AND ta.deleted_at IS NULL AND ta.assignee_id = ${who}
        AND te.course_id = e.course_id AND te.status IN (${sql.join([...STILL_TAKING])}))`;
    const before = await this.overdueBefore(actor);
    return {
      decided: sql<boolean>`EXISTS (SELECT 1 FROM review_decisions d WHERE d.attempt_id = t.id AND d.action <> 'NOTE')`,
      overdue: sql<boolean>`(t.submitted_at < ${before})`,
      // No manager, a manager who left or is suspended, or a manager still taking the same course.
      noManager: sql<boolean>`(NOT (m.id IS NOT NULL AND m.deleted_at IS NULL AND m.status = 'ACTIVE') OR ${taking(sql.ref('u.manager_id'))})`,
      // Company-wide viewers manage their direct reports; a team viewer's items are all their team's.
      isManager: v.all ? sql<boolean>`(u.manager_id IS NOT NULL AND u.manager_id = ${actor.userId})` : sql<boolean>`TRUE`,
      viewerTaking: taking(sql`${actor.userId}`),
    };
  }

  /**
   * 00:00 (company time zone, ADR-030) of the day after the newest submission day that has waited
   * REVIEW_ESCALATION_WORKING_DAYS working days by today (as `workingDaysWaited`): items submitted before it are overdue.
   */
  private async overdueBefore(actor: Actor): Promise<Date> {
    const zone = await companyTimeZone(this.db, actor.tenantId);
    const today = todayInZone(zone);
    const from = addDays(today, -366);
    const holidays = new Set(
      (await this.db.selectFrom('public_holidays').select('holiday_date').where('tenant_id', '=', actor.tenantId).where('holiday_date', '>=', from).where('holiday_date', '<=', today).execute()).map((h) =>
        typeof h.holiday_date === 'string' ? h.holiday_date : dateOnly(h.holiday_date),
      ),
    );
    let day = today;
    while (day > from && workingDaysWaited(day, today, holidays) < REVIEW_ESCALATION_WORKING_DAYS) day = addDays(day, -1);
    return companyDayStart(addDays(day, 1), zone);
  }

  private async assessOne(actor: Actor, db: Kysely<Database>, attemptId: string): Promise<Assessed> {
    this.assertCanRead(actor);
    const v = await this.scope.visibility(actor);
    const rows = !v.all && v.userIds.length === 0 ? [] : await this.rows(db, actor, v, sql<boolean>`t.id = ${attemptId}`);
    const [a] = await this.assess(actor, db, rows, v);
    // Outside the viewer's scope, or not decided yet for a read-only viewer: not found (no leak).
    if (!a || (this.isReadOnly(actor) && !a.current)) throw AppError.notFound('Attempt');
    return a;
  }

  /** Queue items this viewer may see, in their scope, without columns. */
  private base(db: Kysely<Database>, actor: Actor, v: Visibility) {
    let qb = db
      .selectFrom('attempts as t')
      .innerJoin('enrollments as e', 'e.id', 't.enrollment_id')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .innerJoin('users as u', 'u.id', 'a.assignee_id')
      .leftJoin('users as m', 'm.id', 'u.manager_id')
      .innerJoin('courses as c', 'c.id', 'e.course_id')
      .innerJoin('course_versions as cv', 'cv.id', 't.course_version_id')
      .where('a.tenant_id', '=', actor.tenantId)
      .where('a.deleted_at', 'is', null)
      // Flagged or voided proctored attempts (ADR-024), every handed-in written work to grade (ADR-025), and
      // attempts held for another reason, such as a SCORM pass under the company minimum time (ADR-029).
      .where((eb) =>
        eb.or([eb('t.integrity_verdict', 'in', ['REVIEW', 'INVALID']), eb('cv.module_type', 'in', ['DESCRIPTIVE_EXAM', 'HOMEWORK_HELPER']), eb('t.review_reason', 'is not', null)]),
      )
      .where('t.status', '!=', 'IN_PROGRESS')
      .where('t.submitted_at', 'is not', null)
      .where('u.id', '!=', actor.userId);
    if (!v.all) qb = qb.where('u.id', 'in', v.userIds);
    return qb;
  }

  /** The queue's rows with their columns: those matching `where`, all or one ordered page. */
  private async rows(
    db: Kysely<Database>,
    actor: Actor,
    v: Visibility,
    where: RawBuilder<boolean>,
    page?: { oldestFirst: boolean; limit: number; offset: number },
  ): Promise<Row[]> {
    let qb = this.base(db, actor, v).where(where).select((eb) => [
        't.id as attempt_id',
        't.attempt_number',
        't.status',
        't.submitted_at',
        't.started_at',
        't.score',
        't.integrity_score',
        't.integrity_verdict',
        't.integrity_policy_id',
        't.review_reason',
        't.client_device',
        't.attempt_given_back',
        'e.id as enrollment_id',
        'u.id as person_id',
        'u.full_name as person_name',
        'u.manager_id',
        eb
          .case()
          .when(eb.and([eb('m.id', 'is not', null), eb('m.deleted_at', 'is', null), eb('m.status', '=', 'ACTIVE')]))
          .then(1)
          .else(0)
          .end()
          .as('manager_active'),
        'c.id as course_id',
        'c.title as course_title',
        'cv.version_number',
        'cv.passing_score',
        'cv.module_type',
        't.result_note',
        't.grader_notes',
    ]);
    if (page) qb = qb.orderBy('t.submitted_at', page.oldestFirst ? 'asc' : 'desc').orderBy('t.id').limit(page.limit).offset(page.offset);
    return (await qb.execute()) as unknown as Row[];
  }

  private async assess(actor: Actor, db: Kysely<Database>, rows: Row[], v: Visibility): Promise<Assessed[]> {
    if (rows.length === 0) return [];
    const decisions = (await db
      .selectFrom('review_decisions as d')
      .innerJoin('users as u', 'u.id', 'd.decided_by')
      .select(['d.id', 'd.attempt_id', 'd.action', 'd.decided_as', 'd.decided_by', 'u.full_name', 'd.note', 'd.give_back', 'd.status_before', 'd.status_after', 'd.previous_decision_id', 'd.created_at'])
      .where(
        'd.attempt_id',
        'in',
        rows.map((r) => r.attempt_id),
      )
      .orderBy('d.created_at')
      .orderBy('d.id')
      .execute()) as DecisionRow[];
    const zone = await companyTimeZone(db, actor.tenantId);
    const today = todayInZone(zone);
    const submittedOn = (d: Date | string) => companyDateOf(d, zone);
    const from = rows.reduce((m, r) => (r.submitted_at && submittedOn(r.submitted_at) < m ? submittedOn(r.submitted_at) : m), today);
    const holidays = new Set(
      (await db.selectFrom('public_holidays').select('holiday_date').where('tenant_id', '=', actor.tenantId).where('holiday_date', '>=', from).where('holiday_date', '<=', today).execute()).map((h) =>
        typeof h.holiday_date === 'string' ? h.holiday_date : dateOnly(h.holiday_date),
      ),
    );
    const canDecidePerm = actor.permissions.includes('review:decide');
    const canOverridePerm = actor.permissions.includes('review:override');
    const tenantWide = this.scope.hasTenantScope(actor);
    const taking = await this.peopleStillTaking(db, actor, rows);
    return rows.map((row) => {
      const history = decisions.filter((d) => d.attempt_id === row.attempt_id);
      const current = [...history].reverse().find((d) => d.action !== 'NOTE') ?? null;
      const waited = current ? 0 : workingDaysWaited(submittedOn(row.submitted_at!), today, holidays);
      const overdue = !current && waited >= REVIEW_ESCALATION_WORKING_DAYS;
      // A manager who is still taking the same course must not see its answers, so L&D decides at once.
      const managerTaking = !!row.manager_id && taking.has(`${row.manager_id}|${row.course_id}`);
      const viewerTaking = taking.has(`${actor.userId}|${row.course_id}`);
      const noManager = !row.manager_id || !row.manager_active || managerTaking;
      // The person's manager: their direct manager, or a reviewer whose scope is their team or department.
      const isManager = row.manager_id === actor.userId || (!tenantWide && (v.all || v.userIds.includes(row.person_id)));
      const role: ReviewerRole | null = !canDecidePerm ? null : isManager ? 'MANAGER' : canOverridePerm ? 'LND' : null;
      const canDecide = !viewerTaking && !current && (role === 'MANAGER' || (role === 'LND' && (overdue || noManager)));
      const canOverride = !viewerTaking && !!current && canOverridePerm;
      let blockedReason: string | null = null;
      if (viewerTaking) {
        blockedReason = 'You are also taking this course, so someone else decides on it and its answers are hidden from you.';
      } else if (canDecidePerm && !canDecide && !canOverride) {
        blockedReason = current
          ? 'A decision has already been made. An L&D Admin can change it.'
          : role === 'LND'
            ? `The manager decides first. L&D can decide once it has waited ${REVIEW_ESCALATION_WORKING_DAYS} working days.`
            : 'You cannot decide on this attempt.';
      }
      // A voided Descriptive Exam (invalid integrity) is decided like any voided attempt, not graded.
      const gradeFlow = isWrittenModule(row.module_type) && row.integrity_verdict !== 'INVALID';
      return { row, history, current, waited, overdue, noManager, role, canDecide, canOverride, blockedReason, gradeFlow, viewerTaking };
    });
  }

  /**
   * `userId|courseId` pairs for the viewer and the people's managers who are still taking the course
   * (not started, in progress, or failed with attempts possibly left). They must not see model answers,
   * keywords or correct options for it.
   */
  private async peopleStillTaking(db: Kysely<Database>, actor: Actor, rows: Row[]): Promise<Set<string>> {
    const userIds = [...new Set([actor.userId, ...rows.map((r) => r.manager_id).filter((m): m is string => !!m)])];
    const courseIds = [...new Set(rows.map((r) => r.course_id))];
    const open = await db
      .selectFrom('enrollments as e')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .select(['a.assignee_id', 'e.course_id'])
      .where('a.tenant_id', '=', actor.tenantId)
      .where('a.deleted_at', 'is', null)
      .where('a.assignee_id', 'in', userIds)
      .where('e.course_id', 'in', courseIds)
      .where('e.status', 'in', ['NOT_STARTED', 'IN_PROGRESS', 'FAILED'])
      .execute();
    return new Set(open.map((o) => `${o.assignee_id}|${o.course_id}`));
  }

  private toItem(a: Assessed): ReviewQueueItem {
    const r = a.row;
    return {
      attemptId: r.attempt_id,
      moduleType: r.module_type,
      toGrade: a.gradeFlow && !a.current && r.status === 'GRADING',
      person: { id: r.person_id, fullName: r.person_name },
      course: { id: r.course_id, title: r.course_title },
      versionNumber: r.version_number,
      attemptNumber: r.attempt_number,
      submittedAt: iso(r.submitted_at)!,
      status: r.status,
      integrityScore: r.integrity_score,
      integrityVerdict: r.integrity_verdict,
      reviewReason: r.review_reason,
      score: r.score == null ? null : Number(r.score),
      passingScore: r.passing_score == null ? null : Number(r.passing_score),
      workingDaysWaiting: a.waited,
      overdue: a.overdue,
      noManager: a.noManager,
      decision: a.current ? toDecisionView(a.current) : null,
      canDecide: a.canDecide,
      canOverride: a.canOverride,
    };
  }
}

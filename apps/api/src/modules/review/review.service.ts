import { Inject, Injectable } from '@nestjs/common';
import {
  INTEGRITY_EVENT_LABELS,
  REVIEW_ESCALATION_WORKING_DAYS,
  gradeAttempt,
  isPassingScore,
  scoreIntegrity,
  workingDaysWaited,
  type AttemptAnswers,
  type AttemptDraw,
  type FrozenTest,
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
import { sql, type Kysely } from 'kysely';
import type { Actor, RequestMeta } from '../../common/actor';
import { clock } from '../../common/clock';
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
import { nextEnrollmentStatus } from '../learning/attempt.service';
import { LearningService } from '../learning/learning.service';

/** Reason written on a certificate revoked because L&D changed an approved pass (spec 5.3). */
export const OVERRIDE_REVOKE_REASON = 'Review decision changed';
/** Most decided items listed under "Decided" and "All" (newest first). */
const MAX_LISTED = 1000;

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

  async queue(actor: Actor, q: ReviewQueueQuery): Promise<ReviewQueueResponse> {
    const all = await this.visibleItems(actor, q.filter);
    const items = all.filter((a) => this.matches(actor, a, q.filter));
    // Waiting work oldest first; history newest first.
    const sorted = q.filter === 'waiting' || q.filter === 'overdue' ? items : [...items].reverse();
    const page = sorted.slice((q.page - 1) * q.pageSize, q.page * q.pageSize);
    return { filter: q.filter, items: page.map((a) => this.toItem(a)), total: items.length, page: q.page, pageSize: q.pageSize };
  }

  /** The menu badge: items waiting for this person's decision. */
  async summary(actor: Actor): Promise<ReviewSummary> {
    if (!actor.permissions.includes('review:decide')) return { waiting: 0, overdue: 0 };
    const items = (await this.visibleItems(actor, 'waiting')).filter((a) => a.canDecide);
    return { waiting: items.length, overdue: items.filter((a) => a.overdue).length };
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
    const passMarkReached = r.score != null && isPassingScore(Number(r.score), r.passing_score == null ? null : Number(r.passing_score));
    const allowedActions: ReviewAction[] = [];
    if (a.canDecide || a.canOverride) {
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
      events: events.map((e) => {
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
      answers: (draw?.questionKeys ?? []).flatMap((key) => {
        const q = byKey.get(key);
        if (!q) return [];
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
    };
  }

  async decide(actor: Actor, meta: RequestMeta, attemptId: string, input: ReviewDecisionInput): Promise<ReviewDetail> {
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      // Lock order as in submit: enrollment, then attempt.
      const head = await ctx.tx.selectFrom('attempts').select('enrollment_id').where('id', '=', attemptId).executeTakeFirst();
      if (!head) throw AppError.notFound('Attempt');
      await ctx.tx.selectFrom('enrollments').select('id').where('id', '=', head.enrollment_id).forUpdate().executeTakeFirst();
      await ctx.tx.selectFrom('attempts').select('id').where('id', '=', attemptId).forUpdate().executeTakeFirst();
      const a = await this.assessOne(actor, ctx.tx, attemptId);
      if (input.action === 'NOTE') return this.addNote(ctx, actor, a, input.note);
      await this.applyDecision(ctx, actor, a, input);
    });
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
    const passingScore = r.passing_score == null ? null : Number(r.passing_score);
    if (action === 'APPROVE_PASS' && !(r.score != null && isPassingScore(Number(r.score), passingScore))) {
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

    // Enrollment, certificate and assignment follow the decision.
    const e = await this.learning.enrollment(null, r.enrollment_id, ctx.tx);
    const enrollmentBefore = e.status;
    let certificateRevoked: string | null = null;
    let enrollmentAfter = enrollmentBefore;
    if (action === 'APPROVE_PASS') {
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
        .where('status', 'in', ['PASSED', 'IN_PROGRESS', 'NEEDS_REVIEW'])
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
    if (override) {
      await ctx.emit({ aggregateType: 'attempt', aggregateId: r.attempt_id, eventType: 'review.overridden', payload: { attemptId: r.attempt_id, decisionId } });
    }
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

  private matches(actor: Actor, a: Assessed, filter: ReviewFilter): boolean {
    if (this.isReadOnly(actor)) return !!a.current && (filter === 'decided' || filter === 'all');
    if (filter === 'decided') return !!a.current;
    if (filter === 'all') return true;
    if (a.current) return false;
    if (filter === 'overdue') return a.overdue;
    // Waiting: what this person is expected to act on.
    return a.role === 'MANAGER' || a.overdue || a.noManager;
  }

  /** Every queue item this person may see, assessed; `filter` only narrows the database query. */
  private async visibleItems(actor: Actor, filter: ReviewFilter): Promise<Assessed[]> {
    if (!actor.permissions.includes('review:read') && !actor.permissions.includes('review:decide')) throw AppError.forbidden();
    const v = await this.scope.visibility(actor);
    if (!v.all && v.userIds.length === 0) return [];
    const rows = await this.rows(this.db, actor, v, filter);
    return this.assess(actor, this.db, rows, v);
  }

  private async assessOne(actor: Actor, db: Kysely<Database>, attemptId: string): Promise<Assessed> {
    if (!actor.permissions.includes('review:read') && !actor.permissions.includes('review:decide')) throw AppError.forbidden();
    const v = await this.scope.visibility(actor);
    const rows = await this.rows(db, actor, v, 'all', attemptId);
    const [a] = await this.assess(actor, db, rows, v);
    // Outside the viewer's scope, or not decided yet for a read-only viewer: not found (no leak).
    if (!a || (this.isReadOnly(actor) && !a.current)) throw AppError.notFound('Attempt');
    return a;
  }

  private async rows(db: Kysely<Database>, actor: Actor, v: Visibility, filter: ReviewFilter, attemptId?: string): Promise<Row[]> {
    let qb = db
      .selectFrom('attempts as t')
      .innerJoin('enrollments as e', 'e.id', 't.enrollment_id')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .innerJoin('users as u', 'u.id', 'a.assignee_id')
      .leftJoin('users as m', 'm.id', 'u.manager_id')
      .innerJoin('courses as c', 'c.id', 'e.course_id')
      .innerJoin('course_versions as cv', 'cv.id', 't.course_version_id')
      .select((eb) => [
        't.id as attempt_id',
        't.attempt_number',
        't.status',
        't.submitted_at',
        't.started_at',
        't.score',
        't.integrity_score',
        't.integrity_verdict',
        't.integrity_policy_id',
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
      ])
      .where('a.tenant_id', '=', actor.tenantId)
      .where('a.deleted_at', 'is', null)
      .where('t.integrity_verdict', 'in', ['REVIEW', 'INVALID'])
      .where('t.submitted_at', 'is not', null)
      .where('u.id', '!=', actor.userId);
    if (!v.all) qb = qb.where('u.id', 'in', v.userIds);
    if (attemptId) qb = qb.where('t.id', '=', attemptId);
    const decided = sql<boolean>`EXISTS (SELECT 1 FROM review_decisions d WHERE d.attempt_id = t.id AND d.action <> 'NOTE')`;
    if (filter === 'waiting' || filter === 'overdue') qb = qb.where(sql<boolean>`NOT ${decided}`);
    else if (filter === 'decided') qb = qb.where(decided);
    if (filter === 'waiting' || filter === 'overdue') qb = qb.orderBy('t.submitted_at', 'asc').orderBy('t.id');
    else qb = qb.orderBy('t.submitted_at', 'desc').orderBy('t.id').limit(MAX_LISTED);
    const out = (await qb.execute()) as unknown as Row[];
    // History lists come newest first from the database; `queue` reverses only waiting lists, so flip here.
    return filter === 'waiting' || filter === 'overdue' ? out : out.reverse();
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
    const today = clock.todayUtc();
    const from = rows.reduce((m, r) => (r.submitted_at && dateOnly(r.submitted_at) < m ? dateOnly(r.submitted_at) : m), today);
    const holidays = new Set(
      (await db.selectFrom('public_holidays').select('holiday_date').where('tenant_id', '=', actor.tenantId).where('holiday_date', '>=', from).where('holiday_date', '<=', today).execute()).map((h) =>
        typeof h.holiday_date === 'string' ? h.holiday_date : dateOnly(h.holiday_date),
      ),
    );
    const canDecidePerm = actor.permissions.includes('review:decide');
    const canOverridePerm = actor.permissions.includes('review:override');
    const tenantWide = this.scope.hasTenantScope(actor);
    return rows.map((row) => {
      const history = decisions.filter((d) => d.attempt_id === row.attempt_id);
      const current = [...history].reverse().find((d) => d.action !== 'NOTE') ?? null;
      const waited = current ? 0 : workingDaysWaited(dateOnly(row.submitted_at!), today, holidays);
      const overdue = !current && waited >= REVIEW_ESCALATION_WORKING_DAYS;
      const noManager = !row.manager_id || !row.manager_active;
      // The person's manager: their direct manager, or a reviewer whose scope is their team or department.
      const isManager = row.manager_id === actor.userId || (!tenantWide && (v.all || v.userIds.includes(row.person_id)));
      const role: ReviewerRole | null = !canDecidePerm ? null : isManager ? 'MANAGER' : canOverridePerm ? 'LND' : null;
      const canDecide = !current && (role === 'MANAGER' || (role === 'LND' && (overdue || noManager)));
      const canOverride = !!current && canOverridePerm;
      let blockedReason: string | null = null;
      if (canDecidePerm && !canDecide && !canOverride) {
        blockedReason = current
          ? 'A decision has already been made. An L&D Admin can change it.'
          : role === 'LND'
            ? `The manager decides first. L&D can decide once it has waited ${REVIEW_ESCALATION_WORKING_DAYS} working days.`
            : 'You cannot decide on this attempt.';
      }
      return { row, history, current, waited, overdue, noManager, role, canDecide, canOverride, blockedReason };
    });
  }

  private toItem(a: Assessed): ReviewQueueItem {
    const r = a.row;
    return {
      attemptId: r.attempt_id,
      person: { id: r.person_id, fullName: r.person_name },
      course: { id: r.course_id, title: r.course_title },
      versionNumber: r.version_number,
      attemptNumber: r.attempt_number,
      submittedAt: iso(r.submitted_at)!,
      status: r.status,
      integrityScore: r.integrity_score,
      integrityVerdict: r.integrity_verdict,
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

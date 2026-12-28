import { Inject, Injectable } from '@nestjs/common';
import {
  cmiModelFor,
  compareCmiKeys,
  formatIsoDuration,
  formatTimespan12,
  scaledToPercent,
  scormOutcome,
  scormFastPassReason,
  scormRuntime,
  sessionSeconds,
  SESSION_ONLY_ELEMENTS,
  type LearnerAttemptSummary,
  type ScormBoot,
  type ScormCommitInput,
  type ScormCommitResult,
  type ScormLaunch,
  type ScormManifest,
  type ScormMode,
  type ScormPackageRef,
  type ScormVersion,
} from '@skillforge/shared';
import type { Kysely } from 'kysely';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Actor, RequestMeta } from '../../common/actor';
import { markNothingToAudit } from '../../common/audit-context';
import { clock } from '../../common/clock';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import type { Database, EnrollmentStatus } from '../../db/types';
import { loadRolesAndPermissions } from '../iam/role-permissions';
import { appendEvent } from '../learning/attempt-events';
import { LEARNER_ATTEMPT_STATUSES, usedOf } from '../learning/attempt-count';
import { LearningService, type EnrollmentRow } from '../learning/learning.service';
import { scormLaunchUrl } from './scorm-package.service';
import { scormAction } from './scorm-info';
import { SCORM_LINK_TTL_SECONDS, ScormTokenService, type ScormLinkClaims } from './scorm-token';

/** Seconds between the last change in the package and its automatic commit. */
export const SCORM_COMMIT_DEBOUNCE_MS = 5000;
/** How long a file-access decision is reused for one link (keeps a 300-file package launch cheap). */
const ACCESS_CACHE_MS = 30_000;

interface StateRow {
  cmi: Record<string, string>;
  total_seconds: number;
  last_exit: string | null;
  commit_count: number;
  counted_sessions: string[] | null;
}

/** The package files a link may read, once its access is confirmed. */
export interface PackageAccess {
  claims: ScormLinkClaims;
  packageId: string;
  tenantId: string;
}

/**
 * The learner side of SCORM (master spec 5.3, ADR-026): launching an attempt, saving commits, and
 * deciding who may read package files and what the API object starts with.
 */
@Injectable()
export class ScormPlayerService {
  private readonly accessCache = new Map<string, { at: number; ok: boolean }>();

  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly learning: LearningService,
    private readonly tokens: ScormTokenService,
  ) {}

  /** Starts an attempt, resumes the open one, or opens the last one for review once the course is passed. */
  async launch(actor: Actor, meta: RequestMeta, enrollmentId: string): Promise<ScormLaunch> {
    const { attemptId, mode, pkg } = await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const e = await this.learning.enrollment(actor, enrollmentId, ctx.tx, true);
      const pkg = e.version.scorm;
      if (!pkg) throw AppError.unprocessable('NO_PACKAGE', 'This course has no SCORM package yet. Ask the course author.');
      const attempts = await this.attempts(ctx.tx, e.id);
      const { action, lockedReason } = scormAction(e, attempts);
      if (action === 'resume') {
        markNothingToAudit(); // continuing the open attempt changes nothing
        return { attemptId: attempts.find((a) => a.status === 'IN_PROGRESS')!.id, mode: 'normal' as ScormMode, pkg };
      }
      if (action === 'review') {
        markNothingToAudit();
        return { attemptId: attempts[attempts.length - 1]?.id ?? null, mode: 'review' as ScormMode, pkg };
      }
      if (action !== 'start') throw AppError.unprocessable('NO_ATTEMPTS_LEFT', lockedReason ?? 'This course cannot be started.');

      const now = clock.now();
      const id = newId();
      const attemptNumber = attempts.reduce((m, a) => Math.max(m, a.attempt_number), 0) + 1;
      await ctx.tx
        .insertInto('attempts')
        .values({
          id,
          enrollment_id: e.id,
          course_version_id: e.version.id,
          attempt_number: attemptNumber,
          status: 'IN_PROGRESS',
          started_at: now,
          deadline_at: null,
          randomization_seed: randomBytes(8).toString('hex'),
        })
        .execute();
      await ctx.tx
        .insertInto('scorm_runtime_state')
        .values({ attempt_id: id, tenant_id: e.tenantId, enrollment_id: e.id, package_id: pkg.packageId, cmi: JSON.stringify({}) })
        .execute();
      if (e.status === 'NOT_STARTED') {
        await ctx.tx.updateTable('enrollments').set({ status: 'IN_PROGRESS', started_at: now }).where('id', '=', e.id).execute();
      }
      await appendEvent(ctx.tx, id, 'scorm.started', { attemptNumber, packageId: pkg.packageId, version: pkg.version }, now);
      await ctx.audit({
        action: 'scorm.attempt_start',
        resourceType: 'attempt',
        resourceId: id,
        details: { enrollmentId: e.id, courseId: e.course.id, versionNumber: e.version.number, attemptNumber, packageId: pkg.packageId },
      });
      return { attemptId: id, mode: 'normal' as ScormMode, pkg };
    });
    const sessionId = randomUUID();
    const token = await this.tokens.sign({ userId: actor.userId, tenantId: actor.tenantId, packageId: pkg.packageId, attemptId, enrollmentId, mode, sessionId });
    return {
      mode,
      attemptId,
      sessionId,
      launchUrl: scormLaunchUrl(token, pkg.launchHref),
      expiresAt: new Date(clock.now().getTime() + SCORM_LINK_TTL_SECONDS * 1000).toISOString(),
    };
  }

  /**
   * Saves one commit from the player (debounced in the package, and on Terminate or when the page is
   * left). Values are checked with the same rules the package's API object used; anything it would
   * have refused is dropped. Completion goes through LearningService.completed (assignments, Weekly
   * Matrix, certificates and reports work as for other courses).
   */
  async commit(actor: Actor, meta: RequestMeta, attemptId: string, input: ScormCommitInput): Promise<ScormCommitResult> {
    return this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const attempt = await ctx.tx
        .selectFrom('attempts')
        .select(['id', 'enrollment_id', 'course_version_id', 'status', 'attempt_number', 'started_at'])
        .where('id', '=', attemptId)
        .forUpdate()
        .executeTakeFirst();
      if (!attempt) throw AppError.notFound('Attempt');
      // Someone else's attempt is reported as not found.
      const e = await this.learning.enrollment(actor, attempt.enrollment_id, ctx.tx, true);
      const pkg = e.version.scorm;
      if (!pkg || attempt.course_version_id !== e.version.id) throw AppError.notFound('Attempt');
      if (attempt.status !== 'IN_PROGRESS' && attempt.status !== 'PASSED')
        throw AppError.conflict('ATTEMPT_CLOSED', 'This attempt is finished. Open the course again to start a new one.');

      const { values, dropped } = sanitizeCommit(pkg.version, input.values);
      const now = clock.now();
      const state = await this.state(ctx.tx, attemptId, true);
      const session = SESSION_ONLY_ELEMENTS[pkg.version];
      const ending = input.kind !== 'commit';
      const counted = state?.counted_sessions ?? [];
      let total = state?.total_seconds ?? 0;
      let countedNow = counted;
      // Time the server has measured since the attempt started: reported time never goes past it, so
      // a loop of commits with new session ids cannot inflate "time spent" (security review 2026-12-22).
      const serverSeconds = Math.max(0, Math.floor((now.getTime() - new Date(attempt.started_at).getTime()) / 1000));
      if (ending && !counted.includes(input.sessionId)) {
        total = Math.min(total + sessionSeconds(pkg.version, values), serverSeconds);
        countedNow = [...counted, input.sessionId].slice(-20);
      }
      const stored = { ...values };
      delete stored[session.sessionTime];
      delete stored[session.exit];
      const outcome = scormOutcome(pkg.version, values, e.version.passingScore);
      const exit = values[session.exit] ?? null;
      const summary = {
        cmi: JSON.stringify(stored),
        completion_status: outcome.completion,
        success_status: outcome.success,
        score_scaled: outcome.scaled,
        progress_measure: outcome.progress,
        total_seconds: total,
        last_exit: ending ? exit : (state?.last_exit ?? null),
        commit_count: (state?.commit_count ?? 0) + 1,
        counted_sessions: JSON.stringify(countedNow),
      };
      if (state) await ctx.tx.updateTable('scorm_runtime_state').set(summary).where('attempt_id', '=', attemptId).execute();
      else
        await ctx.tx
          .insertInto('scorm_runtime_state')
          .values({ attempt_id: attemptId, tenant_id: e.tenantId, enrollment_id: e.id, package_id: pkg.packageId, ...summary })
          .execute();
      const scorePct = scaledToPercent(outcome.scaled);
      await appendEvent(
        ctx.tx,
        attemptId,
        input.kind === 'commit' ? 'scorm.commit' : 'scorm.terminated',
        {
          kind: input.kind,
          sessionId: input.sessionId,
          completion: outcome.completion,
          success: outcome.success,
          scorePct,
          progress: outcome.progress,
          totalSeconds: total,
          exit,
          values: Object.keys(stored).length,
          suspendDataLength: (stored['cmi.suspend_data'] ?? '').length,
          dropped,
        },
        now,
      );

      let status: EnrollmentStatus = e.status;
      let progressPct = e.progressPct;
      let completed = false;
      let attemptClosed = false;
      let held = false;
      const submitted = (result: 'PASSED' | 'FAILED' | 'NEEDS_REVIEW') =>
        ctx.emit({ aggregateType: 'attempt', aggregateId: attemptId, eventType: 'attempt.submitted', payload: { attemptId, enrollmentId: e.id, status: result } });
      if (attempt.status === 'IN_PROGRESS' && e.status !== 'PASSED' && e.status !== 'FAILED') {
        const minPassMinutes = outcome.passed ? await this.minPassMinutes(ctx.tx, e.tenantId) : 0;
        const tooFast = outcome.passed && minPassMinutes > 0 && serverSeconds < minPassMinutes * 60;
        if (tooFast) {
          // A pass faster than the company minimum waits for a person (TD-SC8, ADR-029): the attempt goes to
          // the review queue, where the reviewer approves the pass or confirms a fail.
          const reason = scormFastPassReason(serverSeconds, minPassMinutes);
          await ctx.tx
            .updateTable('attempts')
            .set({ status: 'NEEDS_REVIEW', submitted_at: now, score: scorePct, passed: null, review_reason: reason })
            .where('id', '=', attemptId)
            .execute();
          status = 'IN_PROGRESS';
          progressPct = Math.max(e.progressPct, 99);
          await ctx.tx.updateTable('enrollments').set({ status, progress_pct: progressPct }).where('id', '=', e.id).execute();
          await appendEvent(ctx.tx, attemptId, 'scorm.held_for_review', { serverSeconds, minPassMinutes, reason }, now);
          await this.finishedAudit(ctx, e, attempt.attempt_number, attemptId, false, scorePct, outcome, serverSeconds, (state?.commit_count ?? 0) + 1, {
            minPassMinutes,
            heldForReview: true,
            reason,
          });
          await submitted('NEEDS_REVIEW');
          // The review queue item; the email worker tells the person's manager (as for flagged exams).
          await ctx.emit({ aggregateType: 'attempt', aggregateId: attemptId, eventType: 'attempt.flagged', payload: { attemptId, enrollmentId: e.id, status: 'NEEDS_REVIEW' } });
          attemptClosed = true;
          held = true;
        } else if (outcome.passed) {
          await ctx.tx
            .updateTable('attempts')
            .set({ status: 'PASSED', submitted_at: now, score: scorePct, passed: true })
            .where('id', '=', attemptId)
            .execute();
          status = 'PASSED';
          progressPct = 100;
          await ctx.tx.updateTable('enrollments').set({ status, progress_pct: 100, completed_at: now }).where('id', '=', e.id).execute();
          await this.finishedAudit(ctx, e, attempt.attempt_number, attemptId, true, scorePct, outcome, serverSeconds, (state?.commit_count ?? 0) + 1, {
            minPassMinutes,
            heldForReview: false,
          });
          await submitted('PASSED');
          await this.learning.completed(ctx, e, attemptId);
          completed = true;
          attemptClosed = true;
        } else if (ending && outcome.completion === 'completed') {
          // The package finished without a pass: the attempt ends; another may start if attempts are left.
          await ctx.tx
            .updateTable('attempts')
            .set({ status: 'FAILED', submitted_at: now, score: scorePct, passed: false })
            .where('id', '=', attemptId)
            .execute();
          attemptClosed = true;
          const used = await this.countAttempts(ctx.tx, e.id);
          status = e.allowedAttempts != null && used >= e.allowedAttempts ? 'FAILED' : 'IN_PROGRESS';
          progressPct = Math.max(e.progressPct, 99);
          await ctx.tx.updateTable('enrollments').set({ status, progress_pct: progressPct }).where('id', '=', e.id).execute();
          await this.finishedAudit(ctx, e, attempt.attempt_number, attemptId, false, scorePct, outcome, serverSeconds, (state?.commit_count ?? 0) + 1);
          await submitted('FAILED');
        } else {
          const reported = outcome.progress != null ? Math.floor(outcome.progress * 100) : outcome.completion === 'completed' ? 99 : 1;
          progressPct = Math.max(e.progressPct, Math.min(99, reported));
          status = 'IN_PROGRESS';
          if (progressPct !== e.progressPct || e.status !== 'IN_PROGRESS')
            await ctx.tx
              .updateTable('enrollments')
              .set({ status, progress_pct: progressPct, ...(e.startedAt ? {} : { started_at: now }) })
              .where('id', '=', e.id)
              .execute();
        }
      }
      return { saved: true, completion: outcome.completion, success: outcome.success, scorePct, status, progressPct, completed, attemptClosed, held, dropped };
    });
  }

  private async finishedAudit(
    ctx: { audit: (e: { action: string; resourceType: string; resourceId: string; details: Record<string, unknown> }) => Promise<void> },
    e: EnrollmentRow,
    attemptNumber: number,
    attemptId: string,
    passed: boolean,
    scorePct: number | null,
    outcome: { completion: string; success: string },
    serverSeconds: number,
    commits: number,
    timeCheck: { minPassMinutes: number; heldForReview: boolean; reason?: string } | null = null,
  ) {
    // The package scores itself in the browser (ADR-026). The server-measured time and the number of
    // commits are recorded so a pass with almost no time in the package can be spotted in the audit log.
    await ctx.audit({
      action: 'scorm.attempt_finish',
      resourceType: 'attempt',
      resourceId: attemptId,
      details: {
        enrollmentId: e.id,
        courseId: e.course.id,
        attemptNumber,
        passed,
        scorePct,
        completion: outcome.completion,
        success: outcome.success,
        serverSeconds,
        commits,
        // The company minimum time in force for a reported pass, and whether it held the attempt (ADR-029).
        ...(timeCheck ?? {}),
      },
    });
  }

  /** The company's minimum time for a SCORM pass, in minutes (0 = off). */
  private async minPassMinutes(db: Kysely<Database>, tenantId: string): Promise<number> {
    const t = await db.selectFrom('tenants').select('scorm_min_pass_minutes').where('id', '=', tenantId).executeTakeFirst();
    return Number(t?.scorm_min_pass_minutes ?? 0);
  }

  // ---- package files ----

  /**
   * Checks a package link (master spec 5.3, ADR-026): signature and expiry, then that the person may
   * still open the package: the learner's enrollment is open and uses this package, or the author
   * still has content:manage. Decisions are reused for 30 seconds per link. Null means not found.
   */
  async access(token: string): Promise<PackageAccess | null> {
    const claims = await this.tokens.verify(token);
    if (!claims) return null;
    const cached = this.accessCache.get(token);
    const now = Date.now();
    let ok: boolean;
    if (cached && now - cached.at < ACCESS_CACHE_MS) ok = cached.ok;
    else {
      ok = await this.checkAccess(claims);
      if (this.accessCache.size > 5000) this.accessCache.clear();
      this.accessCache.set(token, { at: now, ok });
    }
    return ok ? { claims, packageId: claims.packageId, tenantId: claims.tenantId } : null;
  }

  private async checkAccess(c: ScormLinkClaims): Promise<boolean> {
    const user = await this.db
      .selectFrom('users')
      .select('status')
      .where('id', '=', c.userId)
      .where('tenant_id', '=', c.tenantId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (user?.status !== 'ACTIVE') return false;
    const pkg = await this.db.selectFrom('scorm_packages').select('id').where('id', '=', c.packageId).where('tenant_id', '=', c.tenantId).executeTakeFirst();
    if (!pkg) return false;
    if (c.mode === 'browse') {
      const { permissions } = await loadRolesAndPermissions(this.db, c.userId, c.tenantId);
      return permissions.includes('content:manage');
    }
    if (!c.enrollmentId) return false;
    try {
      const e = await this.learning.enrollment({ userId: c.userId, tenantId: c.tenantId, email: '', roles: [], permissions: [] }, c.enrollmentId);
      return e.version.scorm?.packageId === c.packageId;
    } catch {
      return false;
    }
  }

  /** What the API object starts with when a page of the package loads (inlined into the page). */
  async boot(a: PackageAccess, parentOrigin: string): Promise<ScormBoot> {
    const pkg = await this.db
      .selectFrom('scorm_packages')
      .select(['scorm_version', 'manifest'])
      .where('id', '=', a.packageId)
      .executeTakeFirstOrThrow();
    const version = pkg.scorm_version as ScormVersion;
    const manifest = pkg.manifest as unknown as ScormManifest;
    const user = await this.db.selectFrom('users').select(['id', 'full_name']).where('id', '=', a.claims.userId).executeTakeFirstOrThrow();
    const c = a.claims;
    let passingScore: number | null;
    if (c.enrollmentId) {
      const v = await this.db
        .selectFrom('enrollments as e')
        .innerJoin('course_versions as v', 'v.id', 'e.course_version_id')
        .select('v.passing_score')
        .where('e.id', '=', c.enrollmentId)
        .executeTakeFirst();
      passingScore = v?.passing_score == null ? null : Number(v.passing_score);
    } else {
      const d = await this.db
        .selectFrom('scorm_packages as p')
        .innerJoin('course_drafts as d', 'd.course_id', 'p.course_id')
        .select('d.passing_score')
        .where('p.id', '=', a.packageId)
        .executeTakeFirst();
      passingScore = d?.passing_score == null ? null : Number(d.passing_score);
    }
    const state = c.attemptId ? await this.state(this.db, c.attemptId, false) : undefined;
    const values = state?.cmi ?? {};
    const hasHistory = (state?.commit_count ?? 0) > 0;
    const entry = !hasHistory ? 'ab-initio' : state?.last_exit === 'suspend' || state?.last_exit === 'logout' ? 'resume' : '';
    const credit = c.mode === 'normal' ? 'credit' : 'no-credit';
    const total = state?.total_seconds ?? 0;
    const mastery = passingScore ?? manifest.launch?.masteryScore ?? null;
    const ro: Record<string, string> =
      version === '2004'
        ? {
            'cmi._version': '1.0',
            'cmi.credit': credit,
            'cmi.mode': c.mode,
            'cmi.entry': entry,
            'cmi.learner_id': user.id,
            'cmi.learner_name': user.full_name,
            'cmi.launch_data': manifest.launch?.dataFromLms ?? '',
            'cmi.total_time': formatIsoDuration(total),
            ...(mastery != null ? { 'cmi.scaled_passing_score': String(Math.round(mastery * 100) / 10000) } : {}),
            ...(manifest.launch?.completionThreshold != null ? { 'cmi.completion_threshold': String(manifest.launch.completionThreshold) } : {}),
          }
        : {
            'cmi.core.student_id': user.id,
            'cmi.core.student_name': user.full_name,
            'cmi.core.credit': credit,
            'cmi.core.entry': entry,
            'cmi.core.lesson_mode': c.mode,
            'cmi.core.total_time': formatTimespan12(total),
            'cmi.launch_data': manifest.launch?.dataFromLms ?? '',
            'cmi.comments_from_lms': '',
            ...(mastery != null ? { 'cmi.student_data.mastery_score': String(mastery) } : {}),
          };
    return { version, mode: c.mode, sessionId: c.sessionId, model: cmiModelFor(version), ro, values, debounceMs: SCORM_COMMIT_DEBOUNCE_MS, parentOrigin };
  }

  // ---- helpers ----

  private async state(db: Kysely<Database>, attemptId: string, lock: boolean): Promise<StateRow | undefined> {
    let q = db
      .selectFrom('scorm_runtime_state')
      .select(['cmi', 'total_seconds', 'last_exit', 'commit_count', 'counted_sessions'])
      .where('attempt_id', '=', attemptId);
    if (lock) q = q.forUpdate();
    return q.executeTakeFirst();
  }

  /** The learner's attempts, as the attempt rules count them (`LEARNER_ATTEMPT_STATUSES`, given back excluded by `usedOf`). */
  private attempts(db: Kysely<Database>, enrollmentId: string) {
    return db
      .selectFrom('attempts')
      .select(['id', 'status', 'attempt_number', 'attempt_given_back'])
      .where('enrollment_id', '=', enrollmentId)
      .where('status', 'in', [...LEARNER_ATTEMPT_STATUSES])
      .orderBy('attempt_number')
      .execute()
      .then((rows) => rows.map((r) => ({ ...r, status: r.status as LearnerAttemptSummary['status'], givenBack: !!r.attempt_given_back })));
  }

  private async countAttempts(db: Kysely<Database>, enrollmentId: string): Promise<number> {
    return usedOf(await this.attempts(db, enrollmentId));
  }
}

/**
 * Replays a commit's values through the API object, in collection order, keeping only what it accepts.
 * The browser already did the same; this stops a hand-made request from storing anything else.
 */
export function sanitizeCommit(version: ScormVersion, input: Record<string, string>): { values: Record<string, string>; dropped: number } {
  const engine = scormRuntime(null, {
    version,
    mode: 'normal',
    sessionId: '00000000-0000-4000-8000-000000000000',
    model: cmiModelFor(version),
    ro: {},
    values: {},
    debounceMs: 0,
    parentOrigin: 'null',
    post: () => undefined,
  });
  engine.Initialize('');
  let dropped = 0;
  for (const key of Object.keys(input).sort(compareCmiKeys)) {
    if (engine.SetValue(key, input[key]!) !== 'true') dropped++;
  }
  return { values: engine.values(), dropped };
}

export type { ScormPackageRef };

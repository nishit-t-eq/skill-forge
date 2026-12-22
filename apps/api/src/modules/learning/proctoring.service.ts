import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import {
  CLIENT_INTEGRITY_EVENTS,
  DEADLINE_GRACE_SECONDS,
  EXAM_LOCK_TTL_SECONDS,
  EXAM_MOVED_MESSAGE,
  TAKEOVER_WINDOW_MINUTES,
  TAKEOVERS_PER_WINDOW,
  type ExamHeartbeatInput,
  type ExamHeartbeatResult,
  type ExamTakeoverInput,
  type ExamTakeoverResult,
  type IntegrityEventBatch,
} from '@skillforge/shared';
import type Redis from 'ioredis';
import type { Kysely } from 'kysely';
import type { Actor, RequestMeta } from '../../common/actor';
import { markNothingToAudit } from '../../common/audit-context';
import { clock } from '../../common/clock';
import { AppError } from '../../common/errors';
import { REDIS } from '../../common/redis';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import type { Database } from '../../db/types';
import { ExamLock, ExamLockUnavailableError, type ClaimResult, type TakeOverResult } from '../integrity/exam-lock';
import { appendEvent, appendEvents } from './attempt-events';

/** Event batches accepted per attempt per minute (the page sends one about every 10 seconds). */
export const EVENT_BATCHES_PER_MINUTE = 30;
/** Browser events kept per attempt; anything beyond is ignored (a flood only hurts the sender's own score). */
export const MAX_CLIENT_EVENTS_PER_ATTEMPT = 2000;

export const SESSION_HEADER = 'x-exam-session';

interface ProctoredAttempt {
  id: string;
  status: string;
  deadline_at: Date | null;
  integrity_policy_id: string | null;
  client_ip: string | null;
  client_user_agent: string | null;
}

const lockUnavailable = () =>
  new AppError(HttpStatus.SERVICE_UNAVAILABLE, 'EXAM_LOCK_UNAVAILABLE', 'Proctored exams cannot start right now. Please try again in a few minutes.');

/** The tab's session was moved to another browser with "Continue here" (ADR-029): it must stop. */
export const examMoved = () => AppError.conflict('EXAM_MOVED', EXAM_MOVED_MESSAGE);

export const duplicateSession = () =>
  AppError.conflict('DUPLICATE_SESSION', 'This exam is open in another tab or window. Close this one and continue there. This has been recorded.');

const pastDeadline = (a: Pick<ProctoredAttempt, 'deadline_at'>, now: Date) =>
  !!a.deadline_at && now.getTime() > new Date(a.deadline_at).getTime() + DEADLINE_GRACE_SECONDS * 1000;

/**
 * Proctored attempts (spec 4.2, ADR-024): the second-tab lock and its heartbeat, the browser's event
 * batches, and the server's own "address or browser changed" signal. Events are evidence, not trusted
 * input: they are only stored for the owner's own proctored attempt while it is open.
 */
@Injectable()
export class ProctoringService {
  private readonly lock: ExamLock;

  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    @Optional() @Inject(REDIS) private readonly redis: Redis | null = null,
  ) {
    this.lock = new ExamLock(redis);
  }

  /**
   * Takes the lock for a tab. Another live session records DUPLICATE_SESSION (once per session id) and
   * answers 409; a session moved away by "Continue here" answers 409 EXAM_MOVED and records nothing;
   * Redis down answers 503. Call outside any transaction that holds the attempt row.
   */
  async claim(attemptId: string, sessionId: string, meta: RequestMeta | null): Promise<void> {
    let held: ClaimResult;
    try {
      held = await this.lock.claim(attemptId, sessionId);
    } catch (err) {
      if (err instanceof ExamLockUnavailableError) throw lockUnavailable();
      throw err;
    }
    if (held === 'HELD') return;
    if (held === 'MOVED') throw examMoved();
    await this.recordDuplicate(attemptId, sessionId, meta);
    throw duplicateSession();
  }

  /**
   * For answer saves and submits of a proctored attempt: the tab must send its session id; a tab that
   * lost the lock to another is refused. If Redis is down the save goes through: the exam is not
   * interrupted for a server problem.
   */
  async checkSession(attemptId: string, sessionId: string | undefined, meta: RequestMeta | null): Promise<void> {
    if (!sessionId || !/^[0-9a-f-]{36}$/i.test(sessionId)) {
      throw AppError.unprocessable('SESSION_REQUIRED', 'This exam page is out of date. Reload the page to continue.');
    }
    try {
      await this.claim(attemptId, sessionId, meta);
    } catch (err) {
      if (err instanceof AppError && err.code === 'EXAM_LOCK_UNAVAILABLE') return;
      throw err;
    }
  }

  async release(attemptId: string): Promise<void> {
    await this.lock.release(attemptId);
  }

  async heartbeat(actor: Actor, meta: RequestMeta, attemptId: string, input: ExamHeartbeatInput): Promise<ExamHeartbeatResult> {
    const a = await this.ownAttempt(this.db, actor, attemptId, false);
    if (!a) throw AppError.notFound('Attempt');
    if (!a.integrity_policy_id) throw AppError.unprocessable('NOT_PROCTORED', 'This attempt is not proctored.');
    const now = clock.now();
    if (a.status !== 'IN_PROGRESS' || pastDeadline(a, now)) throw AppError.conflict('ATTEMPT_CLOSED', 'This attempt has been submitted.');
    await this.claim(attemptId, input.sessionId, meta);
    await this.checkAddress(actor, attemptId, meta);
    return { lockSeconds: EXAM_LOCK_TTL_SECONDS, serverNow: clock.now().toISOString() };
  }

  /**
   * "Continue here" (ADR-029, TD-53): moves the lock of the caller's own open proctored attempt to this
   * tab at once, instead of waiting for the other browser's lock to lapse. Compare and set in Redis, so
   * of two browsers taking over from the same holder only one wins (the other gets 409 TAKEOVER_CONFLICT).
   * A real move records EXAM_TAKEOVER (a small, counted deduction that replaces this tab's
   * DUPLICATE_SESSION) and is audited; the old tab gets EXAM_MOVED on its next heartbeat or save.
   */
  async takeOver(actor: Actor, meta: RequestMeta, attemptId: string, input: ExamTakeoverInput): Promise<ExamTakeoverResult> {
    const a = await this.ownAttempt(this.db, actor, attemptId, false);
    if (!a) throw AppError.notFound('Attempt');
    if (!a.integrity_policy_id) throw AppError.unprocessable('NOT_PROCTORED', 'This attempt is not proctored.');
    if (a.status !== 'IN_PROGRESS' || pastDeadline(a, clock.now())) throw AppError.conflict('ATTEMPT_CLOSED', 'This attempt has been submitted.');
    await this.takeoverLimit(attemptId);
    let previous: string | null;
    let result: TakeOverResult;
    try {
      previous = await this.lock.holder(attemptId);
      result = await this.lock.takeOver(attemptId, input.sessionId, previous);
    } catch (err) {
      if (err instanceof ExamLockUnavailableError) throw lockUnavailable();
      throw err;
    }
    if (result === 'CONFLICT') throw AppError.conflict('TAKEOVER_CONFLICT', 'The exam was just moved to another browser. Please try again.');
    if (result === 'SELF_MOVED') throw examMoved();
    const done = (movedFromAnother: boolean): ExamTakeoverResult => ({ movedFromAnother, lockSeconds: EXAM_LOCK_TTL_SECONDS, serverNow: clock.now().toISOString() });
    if (result !== 'MOVED_FROM_ANOTHER') {
      // The lock was free or already this tab's: nothing moved, so nothing is recorded.
      markNothingToAudit();
      return done(false);
    }
    const open = await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const locked = await this.ownAttempt(ctx.tx, actor, attemptId, true);
      const stillOpen = !!locked && locked.status === 'IN_PROGRESS';
      if (stillOpen) {
        await appendEvent(
          ctx.tx,
          attemptId,
          'EXAM_TAKEOVER',
          { sessionId: input.sessionId, previousSessionId: previous, ip: meta.ip ?? null, userAgent: meta.userAgent ?? null, source: 'server' },
          clock.now(),
        );
      }
      await ctx.audit({
        action: 'attempt.exam_takeover',
        resourceType: 'attempt',
        resourceId: attemptId,
        details: { sessionId: input.sessionId, previousSessionId: previous, recorded: stillOpen },
      });
      return stillOpen;
    });
    if (!open) {
      // Submitted while the lock moved: the lock of a finished attempt is not kept.
      await this.lock.release(attemptId);
      throw AppError.conflict('ATTEMPT_CLOSED', 'This attempt has been submitted.');
    }
    await this.checkAddress(actor, attemptId, meta);
    return done(true);
  }

  /**
   * Stores a batch of browser events. Answers the same whatever happened (nothing is said about
   * attempts that are not the caller's, closed or not proctored), so the route cannot be used to probe.
   */
  async ingest(actor: Actor, meta: RequestMeta, attemptId: string, batch: IntegrityEventBatch): Promise<void> {
    await this.rateLimit(attemptId);
    const stored = await this.db.transaction().execute(async (tx) => {
      const a = await this.ownAttempt(tx, actor, attemptId, true);
      const now = clock.now();
      if (!a || !a.integrity_policy_id || a.status !== 'IN_PROGRESS' || pastDeadline(a, now)) return false;
      const count = await tx
        .selectFrom('attempt_events')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('attempt_id', '=', attemptId)
        .where('event_type', 'in', [...CLIENT_INTEGRITY_EVENTS])
        .executeTakeFirst();
      const room = MAX_CLIENT_EVENTS_PER_ATTEMPT - Number(count?.n ?? 0);
      if (room <= 0) return false;
      const events = batch.events.slice(0, room).map(({ type, at, ...rest }) => ({
        type,
        payload: { ...stripUndefined(rest), clientAt: new Date(at).toISOString(), sessionId: batch.sessionId, source: 'browser' },
      }));
      await appendEvents(tx, attemptId, events, now);
      return true;
    });
    if (stored) await this.checkAddress(actor, attemptId, meta);
  }

  /**
   * Server signal IP_UA_CHANGE (spec 6.3): the address or browser differs from the attempt's start.
   * Recorded once per new address and browser pair.
   */
  private async checkAddress(actor: Actor, attemptId: string, meta: RequestMeta | null): Promise<void> {
    if (!meta) return;
    const a = await this.ownAttempt(this.db, actor, attemptId, false);
    if (!a || a.status !== 'IN_PROGRESS') return;
    const ip = meta.ip ?? null;
    const ua = meta.userAgent ?? null;
    if ((a.client_ip ?? null) === ip && (a.client_user_agent ?? null) === ua) return;
    await this.db.transaction().execute(async (tx) => {
      const locked = await this.ownAttempt(tx, actor, attemptId, true);
      if (!locked || locked.status !== 'IN_PROGRESS') return;
      const seen = await tx.selectFrom('attempt_events').select('payload').where('attempt_id', '=', attemptId).where('event_type', '=', 'IP_UA_CHANGE').execute();
      if (seen.some((s) => (s.payload as { toIp?: string | null })?.toIp === ip && (s.payload as { toUserAgent?: string | null })?.toUserAgent === ua)) return;
      await appendEvent(
        tx,
        attemptId,
        'IP_UA_CHANGE',
        { fromIp: a.client_ip, toIp: ip, fromUserAgent: a.client_user_agent, toUserAgent: ua, ipChanged: a.client_ip !== ip, userAgentChanged: a.client_user_agent !== ua, source: 'server' },
        clock.now(),
      );
    });
  }

  /** DUPLICATE_SESSION on the attempt, once per offending session id, in its own transaction. */
  private async recordDuplicate(attemptId: string, sessionId: string, meta: RequestMeta | null): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      const a = (await tx.selectFrom('attempts').select(['id', 'status', 'integrity_policy_id']).where('id', '=', attemptId).forUpdate().executeTakeFirst()) as
        | { id: string; status: string; integrity_policy_id: string | null }
        | undefined;
      if (!a || a.status !== 'IN_PROGRESS' || !a.integrity_policy_id) return;
      const seen = await tx.selectFrom('attempt_events').select('payload').where('attempt_id', '=', attemptId).where('event_type', '=', 'DUPLICATE_SESSION').execute();
      if (seen.some((s) => (s.payload as { sessionId?: string } | null)?.sessionId === sessionId)) return;
      await appendEvent(tx, attemptId, 'DUPLICATE_SESSION', { sessionId, ip: meta?.ip ?? null, userAgent: meta?.userAgent ?? null, source: 'server' }, clock.now());
    });
  }

  private async ownAttempt(db: Kysely<Database>, actor: Actor, attemptId: string, lock: boolean): Promise<ProctoredAttempt | undefined> {
    let qb = db
      .selectFrom('attempts as t')
      .innerJoin('enrollments as e', 'e.id', 't.enrollment_id')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .select(['t.id', 't.status', 't.deadline_at', 't.integrity_policy_id', 't.client_ip', 't.client_user_agent'])
      .where('t.id', '=', attemptId)
      .where('a.assignee_id', '=', actor.userId)
      .where('a.tenant_id', '=', actor.tenantId)
      .where('a.deleted_at', 'is', null);
    if (lock) qb = qb.forUpdate('t');
    return (await qb.executeTakeFirst()) as ProctoredAttempt | undefined;
  }

  /**
   * TAKEOVERS_PER_WINDOW per attempt in TAKEOVER_WINDOW_MINUTES, counted from the first takeover of the
   * window (not per calendar slot, so the limit cannot be doubled across a boundary). Without Redis the
   * takeover itself answers 503.
   */
  private async takeoverLimit(attemptId: string): Promise<void> {
    if (!this.redis) return;
    let count: number;
    try {
      const key = `rl:takeover:${attemptId}`;
      count = await this.redis.incr(key);
      if (count === 1) await this.redis.expire(key, TAKEOVER_WINDOW_MINUTES * 60);
    } catch {
      return;
    }
    if (count > TAKEOVERS_PER_WINDOW) {
      throw new AppError(429, 'RATE_LIMITED', `The exam can be moved ${TAKEOVERS_PER_WINDOW} times in ${TAKEOVER_WINDOW_MINUTES} minutes. Please wait a few minutes and try again.`);
    }
  }

  /** Per attempt and minute. Without Redis there is no limit (the event cap per attempt still applies). */
  private async rateLimit(attemptId: string): Promise<void> {
    if (!this.redis) return;
    let count: number;
    try {
      const key = `rl:events:${attemptId}:${Math.floor(Date.now() / 60000)}`;
      count = await this.redis.incr(key);
      if (count === 1) await this.redis.expire(key, 61);
    } catch {
      return;
    }
    if (count > EVENT_BATCHES_PER_MINUTE) throw new AppError(429, 'RATE_LIMITED', 'Too many event reports. Please wait a moment.');
  }
}

function stripUndefined(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

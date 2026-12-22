import { EXAM_LOCK_TTL_SECONDS } from '@skillforge/shared';
import type Redis from 'ioredis';

/**
 * Second-tab lock (spec 6.1 point 4, ADR-024): Redis key `exam_lock:{attemptId}` holds the session id of
 * the tab that has the exam, for EXAM_LOCK_TTL_SECONDS after its last heartbeat. Another session id
 * while the lock is live is a duplicate session. After a Redis restart or a lapse (a laptop asleep), the
 * next heartbeat takes the lock again; that is not a violation.
 *
 * "Continue here" (ADR-029): a takeover moves the lock to a new session at once and adds the session it
 * replaced to `exam_moved:{attemptId}`. A moved session is refused for good (MOVED), even after the lock
 * lapses, so an old window left open cannot quietly take the exam back.
 */

/** Get-or-set-or-refresh in one step, so two tabs cannot both take the lock. 2 = this session was moved away. */
const CLAIM = `
local v = redis.call('GET', KEYS[1])
if v == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 1 then
  return 2
end
if not v then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  return 1
end
return 0`;

/**
 * Compare and set: the lock moves to ARGV[1] only if it is still held by ARGV[2] (empty = free), the
 * value the caller read just before. Two takeovers that read the same holder cannot both win.
 * 1 = moved from another session, 2 = was free and is now taken, 3 = already held by this session,
 * 4 = this session was itself moved away, 0 = the holder changed meanwhile.
 */
const TAKE_OVER = `
local v = redis.call('GET', KEYS[1])
if v == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], ARGV[3])
  return 3
end
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 1 then
  return 4
end
if (v or '') ~= ARGV[2] then
  return 0
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[3])
if not v then
  return 2
end
redis.call('SADD', KEYS[2], v)
redis.call('EXPIRE', KEYS[2], ARGV[4])
return 1`;

export type ClaimResult = 'HELD' | 'TAKEN' | 'MOVED';
export type TakeOverResult = 'MOVED_FROM_ANOTHER' | 'WAS_FREE' | 'ALREADY_HELD' | 'SELF_MOVED' | 'CONFLICT';

/** Redis could not be reached: proctored starts refuse (503) rather than run without the lock. */
export class ExamLockUnavailableError extends Error {}

export const examLockKey = (attemptId: string) => `exam_lock:${attemptId}`;
export const examMovedKey = (attemptId: string) => `exam_moved:${attemptId}`;
/** How long moved sessions are remembered: longer than any exam runs. */
export const EXAM_MOVED_TTL_SECONDS = 7 * 24 * 3600;

const TAKE_OVER_RESULTS: Record<number, TakeOverResult> = { 0: 'CONFLICT', 1: 'MOVED_FROM_ANOTHER', 2: 'WAS_FREE', 3: 'ALREADY_HELD', 4: 'SELF_MOVED' };

export class ExamLock {
  constructor(
    private readonly redis: Redis | null,
    private readonly ttlSeconds = EXAM_LOCK_TTL_SECONDS,
  ) {}

  private async run<T>(fn: (redis: Redis) => Promise<T>): Promise<T> {
    if (!this.redis) throw new ExamLockUnavailableError('No Redis connection');
    try {
      return await fn(this.redis);
    } catch (err) {
      throw new ExamLockUnavailableError(err instanceof Error ? err.message : String(err));
    }
  }

  /** Takes or refreshes the lock for this session; TAKEN when another session holds it, MOVED when this one was moved away. */
  async claim(attemptId: string, sessionId: string): Promise<ClaimResult> {
    const result = await this.run((r) => r.eval(CLAIM, 2, examLockKey(attemptId), examMovedKey(attemptId), sessionId, String(this.ttlSeconds * 1000)));
    const n = Number(result);
    return n === 1 ? 'HELD' : n === 2 ? 'MOVED' : 'TAKEN';
  }

  /** The session holding the lock now, or null. */
  async holder(attemptId: string): Promise<string | null> {
    return this.run((r) => r.get(examLockKey(attemptId)));
  }

  /** Moves the lock to `sessionId` if `expectedHolder` (null = nobody) still has it. */
  async takeOver(attemptId: string, sessionId: string, expectedHolder: string | null): Promise<TakeOverResult> {
    const result = await this.run((r) =>
      r.eval(TAKE_OVER, 2, examLockKey(attemptId), examMovedKey(attemptId), sessionId, expectedHolder ?? '', String(this.ttlSeconds * 1000), String(EXAM_MOVED_TTL_SECONDS)),
    );
    return TAKE_OVER_RESULTS[Number(result)] ?? 'CONFLICT';
  }

  /** Frees the lock when the attempt ends, so a finished exam does not block anything. Best effort. */
  async release(attemptId: string): Promise<void> {
    if (!this.redis) return;
    try {
      await this.redis.del(examLockKey(attemptId), examMovedKey(attemptId));
    } catch {
      // The keys expire on their own.
    }
  }
}

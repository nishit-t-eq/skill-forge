import { EXAM_LOCK_TTL_SECONDS } from '@skillforge/shared';
import type Redis from 'ioredis';

/**
 * Second-tab lock (spec 6.1 point 4, ADR-024): Redis key `exam_lock:{attemptId}` holds the session id of
 * the tab that has the exam, for EXAM_LOCK_TTL_SECONDS after its last heartbeat. Another session id
 * while the lock is live is a duplicate session. After a Redis restart or a lapse (a laptop asleep), the
 * next heartbeat takes the lock again; that is not a violation.
 */

/** Get-or-set-or-refresh in one step, so two tabs cannot both take the lock. */
const CLAIM = `
local v = redis.call('GET', KEYS[1])
if not v then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  return 1
end
if v == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
return 0`;

export type ClaimResult = 'HELD' | 'TAKEN';

/** Redis could not be reached: proctored starts refuse (503) rather than run without the lock. */
export class ExamLockUnavailableError extends Error {}

export const examLockKey = (attemptId: string) => `exam_lock:${attemptId}`;

export class ExamLock {
  constructor(
    private readonly redis: Redis | null,
    private readonly ttlSeconds = EXAM_LOCK_TTL_SECONDS,
  ) {}

  /** Takes or refreshes the lock for this session; TAKEN when another session holds it. */
  async claim(attemptId: string, sessionId: string): Promise<ClaimResult> {
    if (!this.redis) throw new ExamLockUnavailableError('No Redis connection');
    let result: unknown;
    try {
      result = await this.redis.eval(CLAIM, 1, examLockKey(attemptId), sessionId, String(this.ttlSeconds * 1000));
    } catch (err) {
      throw new ExamLockUnavailableError(err instanceof Error ? err.message : String(err));
    }
    return Number(result) === 1 ? 'HELD' : 'TAKEN';
  }

  /** Frees the lock when the attempt ends, so a finished exam does not block anything. Best effort. */
  async release(attemptId: string): Promise<void> {
    if (!this.redis) return;
    try {
      await this.redis.del(examLockKey(attemptId));
    } catch {
      // The key expires on its own.
    }
  }
}

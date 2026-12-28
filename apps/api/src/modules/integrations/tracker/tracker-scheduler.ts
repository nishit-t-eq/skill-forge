import { randomUUID } from 'node:crypto';
import { addDays, mondayOf, type TrackerRunKind } from '@skillforge/shared';
import type Redis from 'ioredis';
import { clock } from '../../../common/clock';
import type { DB } from '../../../db/database';
import { BACKFILL_PIECE_WEEKS, type RunOutcome, type TrackerSync } from './tracker-sync';

/** True once the lock was lost: a renewal found another token, or no renewal succeeded within the ttl. */
export type LockLost = () => boolean;

/** One run at a time per company, across API processes and workers. */
export interface RunLock {
  /** Runs `fn` while holding the lock; returns null without running it when someone else holds it. */
  withLock<T>(name: string, ttlMs: number, fn: (lockLost: LockLost) => Promise<T>): Promise<T | null>;
  /**
   * Takes the lock and starts `fn` in the background, releasing the lock when it ends. Returns false without
   * starting when someone else holds it. Used by Sync now so the request returns at once.
   */
  start(name: string, ttlMs: number, fn: (lockLost: LockLost) => Promise<unknown>): Promise<boolean>;
}

/** Deletes the key only if it still holds our token (the lock may have expired and been taken by another). */
const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
/** Extends the key only if it still holds our token. */
const RENEW = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;

/**
 * A Redis lock: `SET key token NX PX ttl`, renewed every third of the ttl while the run is alive and released
 * by token (ADR-033 item 12). A crashed process stops renewing, so its lock expires after at most `ttl`. A run
 * that loses its lock is told so (security review L5) and stops before its next write.
 */
export class RedisRunLock implements RunLock {
  constructor(
    private readonly redis: Redis,
    /** Errors from a background run (Sync now) are logged here, never dropped (security review L9). */
    private readonly onError: (err: unknown) => void = () => undefined,
  ) {}

  async withLock<T>(name: string, ttlMs: number, fn: (lockLost: LockLost) => Promise<T>): Promise<T | null> {
    const held = await this.acquire(name, ttlMs);
    if (!held) return null;
    try {
      return await fn(held.lost);
    } finally {
      await held.release();
    }
  }

  async start(name: string, ttlMs: number, fn: (lockLost: LockLost) => Promise<unknown>): Promise<boolean> {
    const held = await this.acquire(name, ttlMs);
    if (!held) return false;
    void fn(held.lost)
      .catch((err: unknown) => this.onError(err))
      .finally(() => held.release());
    return true;
  }

  private async acquire(name: string, ttlMs: number) {
    const key = `lock:${name}`;
    const token = randomUUID();
    if ((await this.redis.set(key, token, 'PX', ttlMs, 'NX')) !== 'OK') return null;
    let lastRenewed = Date.now();
    let taken = false;
    const timer = setInterval(() => {
      this.redis
        .eval(RENEW, 1, key, token, String(ttlMs))
        .then((r) => {
          if (Number(r) === 1) lastRenewed = Date.now();
          else taken = true;
        })
        .catch(() => undefined);
    }, Math.max(1000, Math.floor(ttlMs / 3)));
    timer.unref();
    return {
      lost: () => taken || Date.now() - lastRenewed >= ttlMs,
      release: async () => {
        clearInterval(timer);
        await this.redis.eval(RELEASE, 1, key, token).catch(() => undefined);
      },
    };
  }
}

/** The lock expires this long after its holder stops renewing it (a crashed process never blocks the sync for good). */
export const RUN_LOCK_TTL_MS = 2 * 60 * 1000;
/** Backfill pieces are spread out: at most one a minute. */
const BACKFILL_EVERY_MS = 60 * 1000;

export const lockName = (tenantId: string) => `tracker-sync:${tenantId}`;

export interface TickResult {
  tenantId: string;
  ran: TrackerRunKind | null;
  /** Why nothing ran: off, paused, key refused, waiting after a rate limit, locked, not due. */
  skipped?: string;
  outcome?: RunOutcome;
}

/**
 * The worker's timer for the tracker sync (ADR-033 item 4): every minute it checks, per company on the tracker's
 * email domain, whether the full run (every TRACKER_SYNC_FULL_MINUTES, one week back to eight ahead), the near
 * run (every TRACKER_SYNC_NEAR_MINUTES, this week and next) or a backfill piece is due, and runs at most one,
 * under the Redis lock. Nothing runs while the sync is off or paused, after the key was refused (until an admin
 * presses Resume), or before a rate limit's Retry-After.
 */
export class TrackerScheduler {
  constructor(
    private readonly db: DB,
    private readonly sync: TrackerSync,
    private readonly lock: RunLock,
  ) {}

  async tick(): Promise<TickResult[]> {
    if (this.sync.settings.sync !== 'on') return [];
    const tenants = await this.db.selectFrom('tenants').select('id').where('primary_domain', '=', this.sync.settings.emailDomain).execute();
    const out: TickResult[] = [];
    for (const t of tenants) out.push(await this.tickTenant(t.id));
    return out;
  }

  private async tickTenant(tenantId: string): Promise<TickResult> {
    const state = await this.sync.state(tenantId);
    const now = clock.ms();
    if (state.paused) return { tenantId, ran: null, skipped: 'paused' };
    if (state.key_refused_at) return { tenantId, ran: null, skipped: 'key refused' };
    if (state.retry_after && new Date(state.retry_after).getTime() > now) return { tenantId, ran: null, skipped: 'rate limited' };
    const due = await this.due(tenantId, now, state.backfill_next, state.backfill_until);
    if (!due) return { tenantId, ran: null, skipped: 'not due' };
    const outcome = await this.lock.withLock(lockName(tenantId), RUN_LOCK_TTL_MS, async (lockLost) => {
      // A backfill leaves weeks synced before alone; "overwrite" cleared their fingerprints when it started.
      const result = await this.sync.run({ tenantId, kind: due.kind, from: due.from, to: due.to, startedBy: null, skipSyncedWeeks: due.kind === 'BACKFILL', lockLost });
      if (due.kind === 'BACKFILL' && result.status === 'SUCCEEDED') {
        const next = addDays(due.to, 1);
        await this.db
          .updateTable('tracker_sync_state')
          .set(next > (state.backfill_until ?? '') ? { backfill_next: null, backfill_until: null } : { backfill_next: next })
          .where('tenant_id', '=', tenantId)
          .execute();
      }
      return result;
    });
    if (!outcome) return { tenantId, ran: null, skipped: 'locked' };
    return { tenantId, ran: due.kind, outcome };
  }

  private async due(tenantId: string, now: number, backfillNext: string | null, backfillUntil: string | null) {
    const s = this.sync.settings;
    const last = async (kinds: TrackerRunKind[]) => {
      const r = await this.db
        .selectFrom('tracker_sync_runs')
        .select('started_at')
        .where('tenant_id', '=', tenantId)
        .where('kind', 'in', kinds)
        .orderBy('started_at', 'desc')
        .limit(1)
        .executeTakeFirst();
      return r ? new Date(r.started_at).getTime() : 0;
    };
    const windows = await this.sync.windows(tenantId);
    // A full or manual run covers the near window too.
    if (now - (await last(['FULL', 'MANUAL'])) >= s.fullMinutes * 60_000) return { kind: 'FULL' as const, ...windows.full };
    if (now - (await last(['NEAR', 'FULL', 'MANUAL'])) >= s.nearMinutes * 60_000) return { kind: 'NEAR' as const, ...windows.near };
    if (backfillNext && backfillUntil && now - (await last(['BACKFILL'])) >= BACKFILL_EVERY_MS) {
      const from = mondayOf(backfillNext);
      const end = addDays(from, 7 * BACKFILL_PIECE_WEEKS - 1);
      return { kind: 'BACKFILL' as const, from, to: end < backfillUntil ? end : backfillUntil };
    }
    return null;
  }
}

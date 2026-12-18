import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { v4 as uuidv4 } from 'uuid';
import { REDIS } from '../../common/redis';
import { CONFIG, type AppConfig } from '../../config/config';

/**
 * Safety net: if an API process dies mid-upload its slot is never released, so each slot lapses on
 * its own after this long. Longer than any real upload of 250 MB.
 */
export const UPLOAD_SLOT_TTL_SECONDS = 60 * 60;

const key = (userId: string) => `uploads:inflight:${userId}`;

/**
 * One sorted set per person: a member per upload in flight, scored by when its slot lapses. Lapsed
 * slots are dropped first, then a slot is added only while under the limit, all in one atomic step.
 * The clock is Redis's own, so every API process agrees on it.
 */
const ACQUIRE = `
local now = tonumber(redis.call('TIME')[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[1]) then return 0 end
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[2]), ARGV[3])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
return 1
`;

/**
 * Limits uploads in flight per person across API processes (security review 2026-12-17, finding 3).
 */
@Injectable()
export class UploadLimiter {
  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /** Takes a slot and returns its id, or null when the person already has the maximum in flight. */
  async acquire(userId: string): Promise<string | null> {
    const slot = uuidv4();
    const ok = await this.redis.eval(ACQUIRE, 1, key(userId), this.config.UPLOAD_MAX_CONCURRENT_PER_USER, UPLOAD_SLOT_TTL_SECONDS, slot);
    return ok === 1 ? slot : null;
  }

  async release(userId: string, slot: string): Promise<void> {
    await this.redis.zrem(key(userId), slot);
  }

  /** Slots currently held by a person, lapsed ones included until the next acquire (for tests and diagnostics). */
  async inFlight(userId: string): Promise<number> {
    return this.redis.zcard(key(userId));
  }
}

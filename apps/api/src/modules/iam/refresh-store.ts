import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS } from '../../common/redis';
import { CONFIG, type AppConfig } from '../../config/config';
import { accessRevocationTtlSeconds, markAccessRevoked } from './access-revocation';

interface RefreshRecord {
  userId: string;
  tenantId: string;
  familyId: string;
}

export type RefreshOutcome =
  | { ok: true; record: RefreshRecord; token: string }
  | { ok: false; reason: 'unknown' | 'reused' | 'concurrent' };

/**
 * A second use this soon after the first is two tabs refreshing together, or a page reloaded before the
 * browser stored the new cookie, not theft. Within it the old token still works (a fresh token in the same
 * family is issued); after it, a second use revokes the family.
 */
export const REUSE_GRACE_MS = 10_000;

/** How many extra tokens one consumed token may yield within the grace window (reloads, tabs). */
export const REUSE_GRACE_MAX = 5;

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

/**
 * Opaque refresh tokens stored hashed in Redis, rotated on every use (ADR-003).
 * Re-using a rotated token after the grace window revokes the whole session family.
 */
@Injectable()
export class RefreshStore {
  private readonly ttlSeconds: number;
  private readonly revocationTtlSeconds: number;

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(CONFIG) config: AppConfig,
  ) {
    this.ttlSeconds = config.REFRESH_TOKEN_TTL_DAYS * 86400;
    this.revocationTtlSeconds = accessRevocationTtlSeconds(config);
  }

  async issue(userId: string, tenantId: string, familyId?: string): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    const record: RefreshRecord = { userId, tenantId, familyId: familyId ?? randomBytes(16).toString('hex') };
    const h = hash(token);
    await this.redis
      .multi()
      .set(`rt:${h}`, JSON.stringify(record), 'EX', this.ttlSeconds)
      .sadd(`rtf:${record.familyId}`, h)
      .expire(`rtf:${record.familyId}`, this.ttlSeconds)
      .sadd(`rtu:${userId}`, record.familyId)
      .expire(`rtu:${userId}`, this.ttlSeconds)
      .exec();
    return token;
  }

  /** Consumes a refresh token and issues its replacement in the same family. */
  async rotate(token: string): Promise<RefreshOutcome> {
    const h = hash(token);
    const raw = await this.redis.get(`rt:${h}`);
    if (!raw) return { ok: false, reason: 'unknown' };
    const record = JSON.parse(raw) as RefreshRecord;
    // Atomically mark this token as used; a second use means it was stolen or replayed.
    const now = Date.now();
    const first = await this.redis.set(`rtused:${h}`, String(now), 'EX', this.ttlSeconds, 'NX');
    if (first !== 'OK') {
      const usedAt = Number(await this.redis.get(`rtused:${h}`));
      if (!Number.isFinite(usedAt) || now - usedAt >= REUSE_GRACE_MS) {
        await this.revokeFamily(record.familyId);
        return { ok: false, reason: 'reused' };
      }
      // Within the grace window: the answer to the first use may never have reached the browser (the page
      // was reloaded mid-refresh), so the old token still works, a few times at most.
      const graceKey = `rtgrace:${h}`;
      const uses = await this.redis.incr(graceKey);
      if (uses === 1) await this.redis.pexpire(graceKey, REUSE_GRACE_MS);
      if (uses > REUSE_GRACE_MAX) return { ok: false, reason: 'concurrent' };
    }
    const next = await this.issue(record.userId, record.tenantId, record.familyId);
    return { ok: true, record, token: next };
  }

  /** Revokes the token's whole family; returns whose session it was, if the token was still known. */
  async revokeToken(token: string): Promise<{ userId: string; tenantId: string } | null> {
    const raw = await this.redis.get(`rt:${hash(token)}`);
    if (!raw) return null;
    const record = JSON.parse(raw) as RefreshRecord;
    await this.revokeFamily(record.familyId);
    return { userId: record.userId, tenantId: record.tenantId };
  }

  async revokeFamily(familyId: string): Promise<void> {
    const members = await this.redis.smembers(`rtf:${familyId}`);
    const pipeline = this.redis.multi();
    for (const h of members) pipeline.del(`rt:${h}`);
    pipeline.del(`rtf:${familyId}`);
    await pipeline.exec();
  }

  /**
   * Signs a user out everywhere (offboarding, directory sync suspend, password reset or change): every
   * refresh token, and every access token and file viewing cookie issued until now (AccessRevocation).
   */
  async revokeAllForUser(userId: string): Promise<void> {
    await markAccessRevoked(this.redis, userId, this.revocationTtlSeconds);
    const families = await this.redis.smembers(`rtu:${userId}`);
    for (const f of families) await this.revokeFamily(f);
    await this.redis.del(`rtu:${userId}`);
  }
}

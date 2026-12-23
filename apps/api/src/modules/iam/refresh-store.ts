import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS } from '../../common/redis';
import { CONFIG, type AppConfig } from '../../config/config';
import { AppError } from '../../common/errors';
import { accessRevocationKey, accessRevocationTtlSeconds, authUnavailable } from './access-revocation';

interface RefreshRecord {
  userId: string;
  tenantId: string;
  familyId: string;
  /** When the family (the sign-in) started, in ms. Tokens of a family started before `rtnb:` are refused (L3). */
  since?: number;
  /** Hash of the token this one replaced; absent for the first token of a sign-in. */
  parent?: string;
}

/** What is stored in `rtused:<hash>` when a token is first used. */
interface UsedMark {
  at: number;
  /** Client fingerprint of the first use (clientFingerprint). */
  fp: string;
}

export type RefreshOutcome =
  | { ok: true; record: RefreshRecord; token: string }
  | { ok: false; reason: 'unknown' | 'reused' | 'concurrent' };

/**
 * A second use this soon after the first is two tabs refreshing together, or a page reloaded before the
 * browser stored the new cookie, not theft. Within it, and only from the same browser, the old token still
 * works (a fresh token in the same family is issued); after it, or from another browser, a second use
 * revokes the family.
 */
export const REUSE_GRACE_MS = 10_000;

/** How many extra tokens one consumed token may yield within the grace window (reloads, tabs). */
export const REUSE_GRACE_MAX = 5;

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

/**
 * A small fingerprint of the browser: a hash of its User-Agent and client address. Grace reuse of a
 * consumed refresh token is only allowed from the same fingerprint as its first use (security review M1).
 */
export function clientFingerprint(ip: string | null | undefined, userAgent: string | null | undefined): string {
  return createHash('sha256').update(`${userAgent ?? ''}\n${ip ?? ''}`).digest('hex').slice(0, 32);
}

function readUsed(raw: string | null): UsedMark | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    if (v && typeof v === 'object' && typeof (v as UsedMark).at === 'number' && typeof (v as UsedMark).fp === 'string') return v as UsedMark;
  } catch {
    // An older plain-number value has no fingerprint: no grace for it.
  }
  return null;
}

export const sessionsValidFromKey = (userId: string) => `rtnb:${userId}`;

/**
 * Opaque refresh tokens stored hashed in Redis, rotated on every use (ADR-003, ADR-031).
 * - Re-using a rotated token after the grace window, or from another browser, revokes the whole family.
 * - Every rotated token records its parent; if a second, different child of one parent is ever rotated
 *   (the session was split into two chains), the family is revoked.
 * - Signing a person out everywhere also records "sessions valid from" (`rtnb:`); a token of a family
 *   started before it is refused, even one issued by a refresh that raced the sign-out (security review L3).
 */
@Injectable()
export class RefreshStore {
  private readonly logger = new Logger('RefreshStore');
  private readonly ttlSeconds: number;
  private readonly revocationTtlSeconds: number;

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(CONFIG) config: AppConfig,
  ) {
    this.ttlSeconds = config.REFRESH_TOKEN_TTL_DAYS * 86400;
    this.revocationTtlSeconds = accessRevocationTtlSeconds(config);
  }

  /** Starts a new session (a new family), or with `from` adds the next token of an existing one. */
  async issue(userId: string, tenantId: string, from?: { familyId: string; since: number; parent: string }): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    const record: RefreshRecord = from
      ? { userId, tenantId, familyId: from.familyId, since: from.since, parent: from.parent }
      : { userId, tenantId, familyId: randomBytes(16).toString('hex'), since: Date.now() };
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

  /**
   * Consumes a refresh token and issues its replacement in the same family. `fingerprint` identifies the
   * browser (clientFingerprint); grace reuse is only for the same one.
   */
  async rotate(token: string, fingerprint: string): Promise<RefreshOutcome> {
    const h = hash(token);
    const raw = await this.redis.get(`rt:${h}`);
    if (!raw) return { ok: false, reason: 'unknown' };
    const record = JSON.parse(raw) as RefreshRecord;
    if (!(await this.familyStillValid(record))) {
      await this.revokeFamily(record.familyId);
      return { ok: false, reason: 'unknown' };
    }
    // Two chains from one parent: only one cookie survives in a real browser, so a second child being
    // rotated means someone else holds the other one.
    if (record.parent) {
      const childKey = `rtchild:${record.parent}`;
      const winner = await this.redis.set(childKey, h, 'EX', this.ttlSeconds, 'NX');
      if (winner !== 'OK' && (await this.redis.get(childKey)) !== h) {
        await this.revokeFamily(record.familyId);
        return { ok: false, reason: 'reused' };
      }
    }
    // Atomically mark this token as used; a second use means it was stolen or replayed.
    const now = Date.now();
    const mark: UsedMark = { at: now, fp: fingerprint };
    const first = await this.redis.set(`rtused:${h}`, JSON.stringify(mark), 'EX', this.ttlSeconds, 'NX');
    if (first !== 'OK') {
      const used = readUsed(await this.redis.get(`rtused:${h}`));
      if (!used || now - used.at >= REUSE_GRACE_MS || used.fp !== fingerprint) {
        await this.revokeFamily(record.familyId);
        return { ok: false, reason: 'reused' };
      }
      // Within the grace window, same browser: the answer to the first use may never have reached it (the
      // page was reloaded mid-refresh), so the old token still works, a few times at most. The counter is
      // created with its expiry and incremented in one transaction, so it can never be left without one.
      const graceKey = `rtgrace:${h}`;
      const result = await this.redis.multi().set(graceKey, '0', 'PX', REUSE_GRACE_MS, 'NX').incr(graceKey).exec();
      const uses = Number(result?.[1]?.[1]);
      if (!Number.isFinite(uses) || uses > REUSE_GRACE_MAX) return { ok: false, reason: 'concurrent' };
    }
    const next = await this.issue(record.userId, record.tenantId, { familyId: record.familyId, since: record.since ?? 0, parent: h });
    // Checked again after writing: a sign-out everywhere that ran between the first check and the write
    // has either been seen here or has deleted the new token with the rest of the family.
    if (!(await this.familyStillValid(record))) {
      await this.revokeFamily(record.familyId);
      return { ok: false, reason: 'unknown' };
    }
    return { ok: true, record, token: next };
  }

  /** False once the person was signed out everywhere after this session started (`rtnb:`). */
  async familyStillValid(record: Pick<RefreshRecord, 'userId' | 'since'>): Promise<boolean> {
    const raw = await this.redis.get(sessionsValidFromKey(record.userId));
    if (raw === null) return true;
    const from = Number(raw);
    return !Number.isFinite(from) || (record.since ?? 0) >= from;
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
   * "Sessions valid from" and the access marker are written together, before any family is deleted.
   * Throws 503 `AUTH_UNAVAILABLE` when Redis cannot answer: callers run it before their commit so that
   * the change is not saved while old sessions keep working (security review L1).
   */
  async revokeAllForUser(userId: string): Promise<void> {
    try {
      const now = Date.now();
      await this.redis
        .multi()
        .set(sessionsValidFromKey(userId), String(now), 'EX', this.ttlSeconds + 60)
        .set(accessRevocationKey(userId), String(now), 'EX', this.revocationTtlSeconds)
        .exec();
      const families = await this.redis.smembers(`rtu:${userId}`);
      for (const f of families) await this.revokeFamily(f);
      await this.redis.del(`rtu:${userId}`);
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw authUnavailable();
    }
  }

  /**
   * The second pass after the commit: also catches tokens issued while the transaction ran. The change is
   * already saved and the first pass succeeded, so a failure here is logged, not returned.
   */
  async revokeAllForUserAfterCommit(userId: string): Promise<void> {
    try {
      await this.revokeAllForUser(userId);
    } catch (err) {
      this.logger.warn(`Could not repeat the sign-out of ${userId} after the commit: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

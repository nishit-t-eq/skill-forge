import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { AppError } from '../../common/errors';
import { REDIS } from '../../common/redis';
import { CONFIG, type AppConfig } from '../../config/config';

/** Lifetime of the file viewing cookie (ADR-011): the longest-lived token the marker must outlive. */
export const FILE_SESSION_TTL_SECONDS = 60 * 60;
/** The marker outlives the longest token by this much (clock drift between API processes). */
const MARKER_SLACK_SECONDS = 60;

export const accessRevocationKey = (userId: string) => `authrev:${userId}`;

/** Seconds a marker is kept: longer than any access token or file viewing cookie can live. */
export function accessRevocationTtlSeconds(config: Pick<AppConfig, 'ACCESS_TOKEN_TTL_SECONDS'>): number {
  return Math.max(config.ACCESS_TOKEN_TTL_SECONDS, FILE_SESSION_TTL_SECONDS) + MARKER_SLACK_SECONDS;
}

/**
 * Marks every access token (and file viewing cookie) issued to `userId` until now as no longer valid.
 * The value is the time in milliseconds; tokens carry their issue time in milliseconds (`ims`).
 * Plain function so the worker (directory sync) can call it without the Nest container.
 */
export async function markAccessRevoked(redis: Redis, userId: string, ttlSeconds: number, nowMs = Date.now()): Promise<void> {
  await redis.set(accessRevocationKey(userId), String(nowMs), 'EX', ttlSeconds);
}

/**
 * Immediate revocation of already-issued access tokens (ADR-030 addendum). Access tokens are stateless
 * JWTs that live up to ACCESS_TOKEN_TTL_SECONDS; when a person is deactivated, their roles change or
 * their password is reset, `authrev:{userId}` is set to the current time and every token issued before
 * it is refused with 401 `SESSION_REVOKED`. The web then renews the session once: a leaver's refresh
 * tokens are already revoked, so they land on sign-in; someone whose roles changed gets a token with the
 * new permissions. One Redis GET per authenticated request.
 *
 * Redis down at verify time: refused with 503 `AUTH_UNAVAILABLE` (fail closed), as session renewal and
 * the rate limits already do; a check that silently passed would let a leaver in during an outage.
 */
@Injectable()
export class AccessRevocation {
  private readonly ttlSeconds: number;

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(CONFIG) config: AppConfig,
  ) {
    this.ttlSeconds = accessRevocationTtlSeconds(config);
  }

  /** Ends every access token of the person issued until now. Refresh tokens are not touched. */
  async revoke(userId: string): Promise<void> {
    await markAccessRevoked(this.redis, userId, this.ttlSeconds);
  }

  /** Throws 401 when the token was issued before the person's marker, 503 when Redis cannot answer. */
  async assertNotRevoked(userId: string, issuedAtMs: number): Promise<void> {
    let raw: string | null;
    try {
      raw = await this.redis.get(accessRevocationKey(userId));
    } catch {
      throw new AppError(503, 'AUTH_UNAVAILABLE', 'Sign-in checks are unavailable for a moment. Please try again shortly.');
    }
    const revokedAt = raw === null ? Number.NaN : Number(raw);
    if (Number.isFinite(revokedAt) && issuedAtMs < revokedAt) {
      throw AppError.unauthorized('Your access has changed. Please sign in again.', 'SESSION_REVOKED');
    }
  }
}

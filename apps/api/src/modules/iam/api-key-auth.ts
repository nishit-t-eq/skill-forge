import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, SetMetadata } from '@nestjs/common';
import { API_KEY_REQUESTS_PER_MINUTE, API_KEY_SCOPES, type ApiKeyScope, type Permission } from '@skillforge/shared';
import type Redis from 'ioredis';
import type { Response } from 'express';
import { AppError } from '../../common/errors';
import { REDIS } from '../../common/redis';
import type { UowActor } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { clock } from '../../common/clock';

/** The company system calling with an API key (ADR-023). Set on the request instead of `actor`. */
export interface ApiKeyCaller {
  id: string;
  tenantId: string;
  name: string;
  publicId: string;
  scopes: ApiKeyScope[];
}

declare module 'express-serve-static-core' {
  interface Request {
    apiKey?: ApiKeyCaller;
  }
}

export const API_KEY_ROUTE_KEY = 'sf:api-key-route';

export interface ApiKeyRouteRule {
  scope: ApiKeyScope;
  /** When set, a signed-in user with this permission may call the route too (also add @RequirePermission). */
  userPermission?: Permission;
}

/**
 * Integration route that accepts an API key with `scope`. API keys work on these routes only; every other
 * route refuses them. Without `userPermission`, a signed-in user cannot call the route.
 */
export const ApiKeyRoute = (scope: ApiKeyScope, opts: { userPermission?: Permission } = {}) =>
  SetMetadata(API_KEY_ROUTE_KEY, { scope, userPermission: opts.userPermission } satisfies ApiKeyRouteRule);

export const API_KEY_PREFIX = 'sfk_';
const TOKEN_PATTERN = /^sfk_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/;

export const isApiKeyToken = (token: string) => token.startsWith(API_KEY_PREFIX);

/** A new key: `sfk_<12 hex public id>_<43 characters, 256 random bits>`. */
export function generateApiKey(): { publicId: string; token: string } {
  const publicId = randomBytes(6).toString('hex');
  return { publicId, token: `${API_KEY_PREFIX}${publicId}_${randomBytes(32).toString('base64url')}` };
}

/** SHA-256 is enough: the secret is 256 random bits, so there is nothing to guess (no slow hash needed per request). */
export const hashApiKey = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

export const displayPrefix = (publicId: string) => `${API_KEY_PREFIX}${publicId}_…`;

/** Who writes are audited as when a key makes them. actor_id stays empty; the email column names the key. */
export function apiKeyUowActor(key: ApiKeyCaller): UowActor {
  return { tenantId: key.tenantId, userId: null, email: `api-key:${displayPrefix(key.publicId).slice(0, -1)} (${key.name})`.slice(0, 190) };
}

const invalid = () => AppError.unauthorized('The API key is not valid, has expired or was revoked.', 'INVALID_API_KEY');

/** Checks API keys on integration routes: hash match, not revoked or expired, and the per-key rate limit. */
@Injectable()
export class ApiKeyAuthenticator {
  constructor(
    @Inject(DB) private readonly db: DB,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async authenticate(token: string, res: Response | null): Promise<ApiKeyCaller> {
    const match = TOKEN_PATTERN.exec(token);
    if (!match) throw invalid();
    const row = await this.db
      .selectFrom('api_keys as k')
      .select(['k.id', 'k.tenant_id', 'k.name', 'k.public_id', 'k.scopes', 'k.secret_sha256', 'k.expires_at', 'k.revoked_at', 'k.last_used_at'])
      .where('k.public_id', '=', match[1]!)
      .executeTakeFirst();
    const expected = Buffer.from(row?.secret_sha256 ?? '0'.repeat(64), 'hex');
    const given = Buffer.from(hashApiKey(token), 'hex');
    if (!row || !timingSafeEqual(expected, given)) throw invalid();
    if (row.revoked_at || (row.expires_at && new Date(row.expires_at).getTime() <= clock.ms())) throw invalid();

    const windowId = Math.floor(Date.now() / 60000);
    const rlKey = `rl:apikey:${row.id}:${windowId}`;
    const count = await this.redis.incr(rlKey);
    if (count === 1) await this.redis.expire(rlKey, 61);
    res?.setHeader('RateLimit-Limit', String(API_KEY_REQUESTS_PER_MINUTE));
    res?.setHeader('RateLimit-Remaining', String(Math.max(0, API_KEY_REQUESTS_PER_MINUTE - count)));
    if (count > API_KEY_REQUESTS_PER_MINUTE) {
      throw new AppError(429, 'RATE_LIMITED', `Too many requests for this API key (at most ${API_KEY_REQUESTS_PER_MINUTE} a minute). Please wait a minute.`);
    }

    // At most one write a minute per key.
    if (!row.last_used_at || clock.ms() - new Date(row.last_used_at).getTime() > 60_000) {
      await this.db
        .updateTable('api_keys')
        .set({ last_used_at: clock.now() })
        .where('id', '=', row.id)
        .execute();
    }
    const scopes = (Array.isArray(row.scopes) ? row.scopes : []).filter((s): s is ApiKeyScope => (API_KEY_SCOPES as readonly string[]).includes(s));
    return { id: row.id, tenantId: row.tenant_id, name: row.name, publicId: row.public_id, scopes };
  }
}

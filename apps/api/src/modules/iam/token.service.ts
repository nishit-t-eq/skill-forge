import { Inject, Injectable } from '@nestjs/common';
import { jwtVerify, SignJWT } from 'jose';
import { ROLE_CODES, type RoleCode } from '@skillforge/shared';
import type { Actor, ActorRole } from '../../common/actor';
import { AppError } from '../../common/errors';
import { CONFIG, type AppConfig } from '../../config/config';
import { AccessRevocation, FILE_SESSION_TTL_SECONDS } from './access-revocation';

const ISSUER = 'skillforge';
const AUDIENCE = 'skillforge-api';
/** Viewing cookie for file downloads only (ADR-011): media elements cannot send the Bearer header. */
const FILE_AUDIENCE = 'skillforge-files';
export { FILE_SESSION_TTL_SECONDS };
/** Choosing a password after signing in with a temporary one (ADR-015); never opens a session. */
const PASSWORD_CHANGE_AUDIENCE = 'skillforge-password-change';
const PASSWORD_CHANGE_TTL_SECONDS = 10 * 60;

/**
 * Short-lived HS256 access tokens carrying tenant, roles and permissions (ADR-003, spec 8.3). Each token
 * also carries its issue time in milliseconds (`ims`); verify refuses a token issued before the person's
 * revocation marker (deactivated, roles changed, password reset; see AccessRevocation).
 */
@Injectable()
export class TokenService {
  private readonly key: Uint8Array;

  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    private readonly revocation: AccessRevocation,
  ) {
    this.key = new TextEncoder().encode(config.JWT_SECRET);
  }

  async sign(actor: Actor): Promise<string> {
    return this.signFor(actor, AUDIENCE, this.config.ACCESS_TOKEN_TTL_SECONDS);
  }

  /** Accepted only on file download routes (`@AllowFileSessionCookie`). */
  async signFileSession(actor: Actor): Promise<string> {
    return this.signFor(actor, FILE_AUDIENCE, FILE_SESSION_TTL_SECONDS);
  }

  async verify(token: string): Promise<Actor> {
    return this.verifyFor(token, AUDIENCE);
  }

  async verifyFileSession(token: string): Promise<Actor> {
    return this.verifyFor(token, FILE_AUDIENCE);
  }

  /** `fingerprint` ties the token to the current password hash, so it stops working once the password changes. */
  async signPasswordChange(userId: string, tenantId: string, fingerprint: string): Promise<string> {
    return new SignJWT({ tid: tenantId, fp: fingerprint })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(userId)
      .setIssuer(ISSUER)
      .setAudience(PASSWORD_CHANGE_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${PASSWORD_CHANGE_TTL_SECONDS}s`)
      .sign(this.key);
  }

  async verifyPasswordChange(token: string): Promise<{ userId: string; tenantId: string; fingerprint: string }> {
    try {
      const { payload } = await jwtVerify(token, this.key, { issuer: ISSUER, audience: PASSWORD_CHANGE_AUDIENCE, algorithms: ['HS256'] });
      if (typeof payload.sub !== 'string' || typeof payload.tid !== 'string' || typeof payload.fp !== 'string') throw new Error('malformed');
      return { userId: payload.sub, tenantId: payload.tid, fingerprint: payload.fp };
    } catch {
      throw AppError.unauthorized('This step has expired. Sign in with the temporary password again.', 'CHANGE_TOKEN_INVALID');
    }
  }

  private async signFor(actor: Actor, audience: string, ttlSeconds: number): Promise<string> {
    // Real time, as the marker: token lifetimes never follow the pinned test clock. Right after a marker
    // this waits out the clock-skew margin (at most 2 s), so the new token is not refused by it.
    const ims = await this.revocation.issueTimeFor(actor.userId);
    return new SignJWT({
      tid: actor.tenantId,
      email: actor.email,
      roles: actor.roles.map((r) => [r.code, r.scopeType, r.scopeId]),
      perms: actor.permissions,
      ims,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(actor.userId)
      .setIssuer(ISSUER)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime(`${ttlSeconds}s`)
      .sign(this.key);
  }

  private async verifyFor(token: string, audience: string): Promise<Actor> {
    const { actor, issuedAtMs } = await this.decode(token, audience);
    // Outside the try below: a revoked token is 401 SESSION_REVOKED and Redis being down is 503, not "expired".
    await this.revocation.assertNotRevoked(actor.userId, issuedAtMs);
    return actor;
  }

  private async decode(token: string, audience: string): Promise<{ actor: Actor; issuedAtMs: number }> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        issuer: ISSUER,
        audience,
        algorithms: ['HS256'],
      });
      const rawRoles = payload.roles;
      if (
        typeof payload.sub !== 'string' ||
        typeof payload.tid !== 'string' ||
        typeof payload.email !== 'string' ||
        !Array.isArray(rawRoles) ||
        !Array.isArray(payload.perms)
      ) {
        throw new Error('malformed claims');
      }
      const roles: ActorRole[] = rawRoles.map((r: unknown) => {
        const [code, scopeType, scopeId] = r as [string, ActorRole['scopeType'], string | null];
        if (!(ROLE_CODES as readonly string[]).includes(code)) throw new Error('unknown role');
        return { code: code as RoleCode, scopeType, scopeId };
      });
      // Tokens issued before `ims` existed fall back to `iat` (whole seconds).
      const issuedAtMs = typeof payload.ims === 'number' ? payload.ims : (payload.iat ?? 0) * 1000;
      return {
        actor: {
          userId: payload.sub,
          tenantId: payload.tid,
          email: payload.email,
          roles,
          permissions: payload.perms.filter((p): p is string => typeof p === 'string'),
        },
        issuedAtMs,
      };
    } catch {
      throw AppError.unauthorized('Your session has expired. Please sign in again.', 'TOKEN_INVALID');
    }
  }
}

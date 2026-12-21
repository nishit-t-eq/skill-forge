import { Inject, Injectable } from '@nestjs/common';
import { jwtVerify, SignJWT } from 'jose';
import type { ScormMode } from '@skillforge/shared';
import { CONFIG, type AppConfig } from '../../config/config';

const ISSUER = 'skillforge';
/** Package file links only: never accepted by the API, and API tokens are never accepted here. */
const AUDIENCE = 'skillforge-scorm';
/** How long a launch link works. A longer session keeps saving (commits go through the player page). */
export const SCORM_LINK_TTL_SECONDS = 4 * 60 * 60;

export interface ScormLinkClaims {
  userId: string;
  tenantId: string;
  packageId: string;
  /** The attempt being played; null for a preview or a review without attempts. */
  attemptId: string | null;
  /** The learner's enrollment; null for an author preview. */
  enrollmentId: string | null;
  mode: ScormMode;
  sessionId: string;
}

/**
 * Signed, short-lived package links (ADR-026). The token sits in the path, so every relative file the
 * package loads carries it, while the sandboxed frame has no cookies and no app session at all.
 */
@Injectable()
export class ScormTokenService {
  private readonly key: Uint8Array;

  constructor(@Inject(CONFIG) config: AppConfig) {
    this.key = new TextEncoder().encode(config.JWT_SECRET);
  }

  sign(c: ScormLinkClaims): Promise<string> {
    return new SignJWT({ tid: c.tenantId, pkg: c.packageId, att: c.attemptId, enr: c.enrollmentId, mode: c.mode, sid: c.sessionId })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(c.userId)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${SCORM_LINK_TTL_SECONDS}s`)
      .sign(this.key);
  }

  /** The claims, or null for a token that is invalid, expired or not a package link. */
  async verify(token: string): Promise<ScormLinkClaims | null> {
    try {
      const { payload: p } = await jwtVerify(token, this.key, { issuer: ISSUER, audience: AUDIENCE, algorithms: ['HS256'] });
      const str = (v: unknown) => (typeof v === 'string' ? v : null);
      const mode = p.mode === 'normal' || p.mode === 'review' || p.mode === 'browse' ? p.mode : null;
      if (!str(p.sub) || !str(p.tid) || !str(p.pkg) || !str(p.sid) || !mode) return null;
      return { userId: p.sub!, tenantId: str(p.tid)!, packageId: str(p.pkg)!, attemptId: str(p.att), enrollmentId: str(p.enr), mode, sessionId: str(p.sid)! };
    } catch {
      return null;
    }
  }
}

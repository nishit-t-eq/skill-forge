import type { RoleCode } from '@skillforge/shared';

export interface ActorRole {
  code: RoleCode;
  scopeType: 'TENANT' | 'DEPARTMENT' | 'SELF';
  scopeId: string | null;
}

/** The signed-in user, taken only from a verified access token. */
export interface Actor {
  userId: string;
  tenantId: string;
  email: string;
  roles: ActorRole[];
  permissions: string[];
}

export interface RequestMeta {
  ip: string | null;
  userAgent: string | null;
}

declare module 'express-serve-static-core' {
  interface Request {
    actor?: Actor;
  }
}

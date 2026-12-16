import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Permission } from '@skillforge/shared';
import type { Request } from 'express';
import type { Actor, RequestMeta } from './actor';

export const PUBLIC_KEY = 'sf:public';
export const PERMISSION_KEY = 'sf:permission';
export const AUTHENTICATED_KEY = 'sf:authenticated';
export const RATE_LIMIT_KEY = 'sf:rate-limit';

/** Route needs no sign-in. */
export const Public = () => SetMetadata(PUBLIC_KEY, true);
/** Route needs a signed-in user with this permission. */
export const RequirePermission = (permission: Permission) => SetMetadata(PERMISSION_KEY, permission);
/** Route needs a signed-in user, any role. */
export const Authenticated = () => SetMetadata(AUTHENTICATED_KEY, true);
/** Per-IP rate limit for sensitive routes (bucket name). */
export const RateLimited = (bucket: string) => SetMetadata(RATE_LIMIT_KEY, bucket);

export const CurrentActor = createParamDecorator((_: unknown, ctx: ExecutionContext): Actor => {
  const req = ctx.switchToHttp().getRequest<Request>();
  if (!req.actor) throw new Error('CurrentActor used on a route without an authenticated actor');
  return req.actor;
});

export const ReqMeta = createParamDecorator((_: unknown, ctx: ExecutionContext): RequestMeta => {
  const req = ctx.switchToHttp().getRequest<Request>();
  return { ip: req.ip ?? null, userAgent: req.get('user-agent')?.slice(0, 255) ?? null };
});

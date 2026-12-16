import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import type { Actor } from '../../common/actor';
import { Authenticated, Public, RequirePermission } from '../../common/decorators';
import { AppError } from '../../common/errors';
import { PolicyGuard } from './guards';

class Routes {
  @Public() open() {}
  @Authenticated() anyUser() {}
  @RequirePermission('matrix:read') matrix() {}
  noRule() {}
}

const actor: Actor = { userId: 'u', tenantId: 't', email: 'e@x.test', roles: [], permissions: ['learning:self'] };

function ctx(handler: keyof Routes, withActor = true): ExecutionContext {
  return {
    getHandler: () => Routes.prototype[handler],
    getClass: () => Routes,
    switchToHttp: () => ({ getRequest: () => ({ actor: withActor ? actor : undefined }) }),
  } as unknown as ExecutionContext;
}

describe('PolicyGuard (deny by default)', () => {
  const guard = new PolicyGuard(new Reflector());

  it('allows public routes without a user', () => expect(guard.canActivate(ctx('open', false))).toBe(true));
  it('allows @Authenticated routes for any signed-in user', () => expect(guard.canActivate(ctx('anyUser'))).toBe(true));
  it('rejects a missing permission with 403', () => {
    expect(() => guard.canActivate(ctx('matrix'))).toThrow(AppError);
    try {
      guard.canActivate(ctx('matrix'));
    } catch (e) {
      expect((e as AppError).status).toBe(403);
    }
  });
  it('rejects routes that declare no access rule', () => {
    expect(() => guard.canActivate(ctx('noRule'))).toThrow(/no access rule/);
  });
  it('rejects unauthenticated access to protected routes with 401', () => {
    try {
      guard.canActivate(ctx('anyUser', false));
      expect.unreachable();
    } catch (e) {
      expect((e as AppError).status).toBe(401);
    }
  });
});

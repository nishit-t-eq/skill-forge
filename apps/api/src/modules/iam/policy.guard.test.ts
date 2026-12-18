import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import type { Actor } from '../../common/actor';
import { Authenticated, Public, RequirePermission } from '../../common/decorators';
import { AppError } from '../../common/errors';
import { ApiKeyRoute, type ApiKeyCaller } from './api-key-auth';
import { PolicyGuard } from './guards';

class Routes {
  @Public() open() {}
  @Authenticated() anyUser() {}
  @RequirePermission('matrix:read') matrix() {}
  noRule() {}
  @ApiKeyRoute('training-status:read') keyOnly() {}
  @ApiKeyRoute('resource-sync:write', { userPermission: 'integration:resource-sync' })
  @RequirePermission('integration:resource-sync')
  keyOrUser() {}
}

const apiKey: ApiKeyCaller = { id: 'k', tenantId: 't', name: 'Resource system', publicId: '0123456789ab', scopes: ['training-status:read'] };

const actor: Actor = { userId: 'u', tenantId: 't', email: 'e@x.test', roles: [], permissions: ['learning:self'] };

function ctx(handler: keyof Routes, withActor = true, key?: ApiKeyCaller): ExecutionContext {
  return {
    getHandler: () => Routes.prototype[handler],
    getClass: () => Routes,
    switchToHttp: () => ({ getRequest: () => ({ actor: withActor ? actor : undefined, apiKey: key }) }),
  } as unknown as ExecutionContext;
}

const status = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as AppError).status;
  }
  return 200;
};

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

  it('lets API keys use only integration routes in their scopes (ADR-023)', () => {
    expect(guard.canActivate(ctx('keyOnly', false, apiKey))).toBe(true);
    expect(status(() => guard.canActivate(ctx('keyOrUser', false, apiKey)))).toBe(403);
    expect(status(() => guard.canActivate(ctx('matrix', false, apiKey)))).toBe(403);
    expect(status(() => guard.canActivate(ctx('anyUser', false, apiKey)))).toBe(403);
    // A signed-in user: key-only routes need a key; routes open to users need the permission.
    expect(status(() => guard.canActivate(ctx('keyOnly')))).toBe(401);
    expect(status(() => guard.canActivate(ctx('keyOrUser')))).toBe(403);
  });
});

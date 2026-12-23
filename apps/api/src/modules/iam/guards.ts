import { CanActivate, ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type Redis from 'ioredis';
import type { Request, Response } from 'express';
import { AUTHENTICATED_KEY, FILE_COOKIE_KEY, FILE_SESSION_COOKIE, PERMISSION_KEY, PUBLIC_KEY, RATE_LIMIT_KEY } from '../../common/decorators';
import { AppError } from '../../common/errors';
import { REDIS } from '../../common/redis';
import { CONFIG, type AppConfig } from '../../config/config';
import { API_KEY_ROUTE_KEY, ApiKeyAuthenticator, isApiKeyToken, type ApiKeyRouteRule } from './api-key-auth';
import { TokenService } from './token.service';

/**
 * Verifies the Bearer access token on every non-public route. An API key (`sfk_…`, ADR-023) is accepted
 * only on routes marked @ApiKeyRoute; every other route refuses it.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
    private readonly apiKeys: ApiKeyAuthenticator,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (isPublic) return true;
    const req = ctx.switchToHttp().getRequest<Request>();
    const header = req.get('authorization') ?? '';
    const match = /^Bearer (.+)$/i.exec(header);
    if (match?.[1]) {
      if (isApiKeyToken(match[1])) {
        const keyRoute = this.reflector.getAllAndOverride<ApiKeyRouteRule | undefined>(API_KEY_ROUTE_KEY, [ctx.getHandler(), ctx.getClass()]);
        if (!keyRoute) throw AppError.forbidden('API keys can only be used on the integration routes.');
        req.apiKey = await this.apiKeys.authenticate(match[1], ctx.switchToHttp().getResponse<Response>(), req.ip);
        return true;
      }
      req.actor = await this.tokens.verify(match[1]);
      return true;
    }
    const cookie = req.cookies?.[FILE_SESSION_COOKIE] as string | undefined;
    const allowsCookie = this.reflector.getAllAndOverride<boolean>(FILE_COOKIE_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (cookie && allowsCookie && req.method === 'GET') {
      req.actor = await this.tokens.verifyFileSession(cookie);
      return true;
    }
    throw AppError.unauthorized();
  }
}

/** Deny by default: a route must be @Public, @Authenticated or declare @RequirePermission (ADR-004). */
@Injectable()
export class PolicyGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets)) return true;
    const req = ctx.switchToHttp().getRequest<Request>();
    const keyRoute = this.reflector.getAllAndOverride<ApiKeyRouteRule | undefined>(API_KEY_ROUTE_KEY, targets);
    if (req.apiKey) {
      // Keys are limited to their scopes; AuthGuard already refused keys on other routes.
      if (!keyRoute) throw AppError.forbidden('API keys can only be used on the integration routes.');
      if (!req.apiKey.scopes.includes(keyRoute.scope)) throw AppError.forbidden(`This API key does not have the ${keyRoute.scope} permission.`);
      return true;
    }
    if (keyRoute && !keyRoute.userPermission) throw AppError.unauthorized('This route needs an API key.', 'API_KEY_REQUIRED');
    if (!req.actor) throw AppError.unauthorized();
    const permission = this.reflector.getAllAndOverride<string>(PERMISSION_KEY, targets);
    if (permission) {
      if (!req.actor.permissions.includes(permission)) throw AppError.forbidden();
      return true;
    }
    if (this.reflector.getAllAndOverride<boolean>(AUTHENTICATED_KEY, targets)) return true;
    throw AppError.forbidden('This route has no access rule.');
  }
}

/**
 * Per-minute limits for buckets with their own size; 'refresh' uses REFRESH_RATE_LIMIT_PER_MINUTE and
 * other buckets AUTH_RATE_LIMIT_PER_MINUTE.
 */
const BUCKET_LIMITS: Record<string, number> = { upload: 30, 'email-test': 5, 'webhook-test': 10 };

/** Fixed-window per-IP rate limit for routes marked @RateLimited (spec Section 16). */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const bucket = this.reflector.get<string>(RATE_LIMIT_KEY, ctx.getHandler());
    if (!bucket) return true;
    const req = ctx.switchToHttp().getRequest<Request>();
    const res = ctx.switchToHttp().getResponse<Response>();
    const windowId = Math.floor(Date.now() / 60000);
    const key = `rl:${bucket}:${req.ip ?? 'unknown'}:${windowId}`;
    const count = await this.redis.incr(key);
    if (count === 1) await this.redis.expire(key, 61);
    const limit =
      BUCKET_LIMITS[bucket] ?? (bucket === 'refresh' ? this.config.REFRESH_RATE_LIMIT_PER_MINUTE : this.config.AUTH_RATE_LIMIT_PER_MINUTE);
    res.setHeader('RateLimit-Limit', String(limit));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, limit - count)));
    if (count > limit) {
      res.setHeader('Retry-After', String(Math.max(1, 60 - Math.floor((Date.now() % 60000) / 1000))));
      throw new AppError(429, 'RATE_LIMITED', 'Too many attempts. Please wait a minute and try again.');
    }
    return true;
  }
}

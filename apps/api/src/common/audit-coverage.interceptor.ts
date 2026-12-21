import { CallHandler, ExecutionContext, Inject, Injectable, Logger, NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { Observable, mergeMap } from 'rxjs';
import { CONFIG, type AppConfig } from '../config/config';
import { DB } from '../db/database';
import { NO_AUDIT_KEY, wasAudited } from './audit-context';
import { clock } from './clock';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Thrown in tests when a write route succeeds without an audit entry. */
export class MissingAuditError extends Error {}

/**
 * ADR-014: every successful write request must have written an audit entry.
 * - In tests a missing entry fails the request, so the build breaks.
 * - Elsewhere a fallback entry `request.unaudited` is written and an error is logged.
 */
@Injectable()
export class AuditCoverageInterceptor implements NestInterceptor {
  private readonly logger = new Logger('AuditCoverage');

  constructor(
    private readonly reflector: Reflector,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(DB) private readonly db: DB,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest<Request>();
    if (!WRITE_METHODS.has(req.method)) return next.handle();
    const exempt = this.reflector.getAllAndOverride<string | undefined>(NO_AUDIT_KEY, [context.getHandler(), context.getClass()]);
    if (exempt) return next.handle();

    return next.handle().pipe(
      mergeMap(async (body) => {
        if (wasAudited()) return body;
        const res = context.switchToHttp().getResponse<Response>();
        const route = `${req.method} ${(req.route as { path?: string } | undefined)?.path ?? req.path}`;
        if (this.config.NODE_ENV === 'test') {
          throw new MissingAuditError(`Write route without an audit entry: ${route} (ADR-014)`);
        }
        this.logger.error(`Write route without an audit entry: ${route}`);
        const actor = req.actor;
        if (actor) {
          await this.db
            .insertInto('audit_logs')
            .values({
              tenant_id: actor.tenantId,
              actor_id: actor.userId,
              actor_email: actor.email,
              action: 'request.unaudited',
              resource_type: 'route',
              resource_id: null,
              ip_address: req.ip ?? null,
              user_agent: req.get('user-agent')?.slice(0, 255) ?? null,
              details: JSON.stringify({ route, status: res.statusCode }),
              created_at: clock.now(),
            })
            .execute()
            .catch((err: unknown) => this.logger.error(`Could not write fallback audit entry: ${String(err)}`));
        }
        return body;
      }),
    );
  }
}

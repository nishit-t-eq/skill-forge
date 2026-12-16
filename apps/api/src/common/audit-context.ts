import { AsyncLocalStorage } from 'node:async_hooks';
import { SetMetadata } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

/**
 * ADR-014: remembers, per request, whether an audit entry was written, so the coverage
 * interceptor can catch write endpoints that forget one.
 */
interface AuditRequestState {
  audited: boolean;
}

const storage = new AsyncLocalStorage<AuditRequestState>();

/** Express middleware: every request runs inside its own audit state. */
export function auditContextMiddleware(_req: Request, _res: Response, next: NextFunction): void {
  storage.run({ audited: false }, next);
}

/** Called by UnitOfWork after it writes an audit entry. */
export function markAudited(): void {
  const state = storage.getStore();
  if (state) state.audited = true;
}

/**
 * For a write request that turned out to change nothing (for example signing out without a
 * session). Only call this on a path that provably made no change.
 */
export function markNothingToAudit(): void {
  markAudited();
}

export function wasAudited(): boolean {
  return storage.getStore()?.audited ?? false;
}

export const NO_AUDIT_KEY = 'sf:no-audit';

/**
 * Marks a write route that intentionally writes no audit entry. The reason is required and is
 * reviewed by Security (ADR-014). Use sparingly.
 */
export const NoAuditNeeded = (reason: string) => SetMetadata(NO_AUDIT_KEY, reason);

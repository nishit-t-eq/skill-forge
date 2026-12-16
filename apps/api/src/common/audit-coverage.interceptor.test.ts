import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { firstValueFrom, of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../config/config';
import type { DB } from '../db/database';
import { auditContextMiddleware, markAudited, NO_AUDIT_KEY } from './audit-context';
import { AuditCoverageInterceptor, MissingAuditError } from './audit-coverage.interceptor';

function context(method: string, handler: () => void = () => undefined): ExecutionContext {
  const req = { method, path: '/x', route: { path: '/api/v1/x' }, ip: '127.0.0.1', get: () => 'agent', actor: { tenantId: 't', userId: 'u', email: 'e@x.test' } };
  return {
    getType: () => 'http',
    getHandler: () => handler,
    getClass: () => class {},
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({ statusCode: 200 }) }),
  } as unknown as ExecutionContext;
}

/** Runs `fn` inside a request's audit state, as the Express middleware does. */
function inRequest<T>(fn: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => auditContextMiddleware({} as never, {} as never, () => fn().then(resolve, reject)));
}

function interceptor(nodeEnv: string, insert = vi.fn()) {
  const db = { insertInto: () => ({ values: (v: unknown) => ({ execute: () => (insert(v), Promise.resolve()) }) }) } as unknown as DB;
  return { insert, subject: new AuditCoverageInterceptor(new Reflector(), { NODE_ENV: nodeEnv } as AppConfig, db) };
}

const handled = (body: unknown = { ok: true }): CallHandler => ({ handle: () => of(body) });

describe('AuditCoverageInterceptor (ADR-014)', () => {
  it('fails a write without an audit entry in tests', async () => {
    const { subject } = interceptor('test');
    await expect(inRequest(() => firstValueFrom(subject.intercept(context('POST'), handled())))).rejects.toBeInstanceOf(MissingAuditError);
  });

  it('passes a write that wrote an audit entry', async () => {
    const { subject } = interceptor('test');
    const body = await inRequest(() => {
      markAudited();
      return firstValueFrom(subject.intercept(context('PUT'), handled({ saved: 1 })));
    });
    expect(body).toEqual({ saved: 1 });
  });

  it('ignores reads and routes marked as needing no audit', async () => {
    const { subject } = interceptor('test');
    await expect(inRequest(() => firstValueFrom(subject.intercept(context('GET'), handled())))).resolves.toEqual({ ok: true });
    const exempt = () => undefined;
    Reflect.defineMetadata(NO_AUDIT_KEY, 'reason', exempt);
    await expect(inRequest(() => firstValueFrom(subject.intercept(context('POST', exempt), handled())))).resolves.toEqual({ ok: true });
  });

  it('writes a fallback entry in production instead of failing', async () => {
    const { subject, insert } = interceptor('production');
    const body = await inRequest(() => firstValueFrom(subject.intercept(context('DELETE'), handled({ gone: true }))));
    expect(body).toEqual({ gone: true });
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ action: 'request.unaudited', tenant_id: 't', actor_id: 'u' }));
  });
});

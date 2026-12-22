import { Inject, Injectable } from '@nestjs/common';
import type { Transaction } from 'kysely';
import { DB } from '../db/database';
import type { Database } from '../db/types';
import type { Actor, RequestMeta } from './actor';
import { markAudited } from './audit-context';
import { clock } from './clock';

export interface DomainEventInput {
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
}

export interface AuditInput {
  action: string;
  resourceType?: string;
  resourceId?: string;
  details?: Record<string, unknown>;
}

export interface UowContext {
  tx: Transaction<Database>;
  emit(event: DomainEventInput): Promise<void>;
  audit(entry: AuditInput): Promise<void>;
}

export interface UowActor {
  tenantId: string;
  userId: string | null;
  email: string | null;
}

export function toUowActor(actor: Actor): UowActor {
  return { tenantId: actor.tenantId, userId: actor.userId, email: actor.email };
}

/**
 * Runs business writes, domain events (outbox) and audit entries in one transaction (ADR-005).
 */
@Injectable()
export class UnitOfWork {
  constructor(@Inject(DB) private readonly db: DB) {}

  /**
   * `readCommitted`: for decisions that wait on row locks and must then see what the request ahead of them
   * committed. Under MySQL's default (repeatable read) the first plain read fixes the snapshot, so a request
   * that waited would still see the data from before the lock was released.
   */
  run<T>(actor: UowActor, meta: RequestMeta | null, fn: (ctx: UowContext) => Promise<T>, options?: { readCommitted?: boolean }): Promise<T> {
    const builder = options?.readCommitted ? this.db.transaction().setIsolationLevel('read committed') : this.db.transaction();
    return builder.execute(async (tx) => {
      const ctx: UowContext = {
        tx,
        emit: async (e) => {
          await tx
            .insertInto('domain_events')
            .values({
              tenant_id: actor.tenantId,
              aggregate_type: e.aggregateType,
              aggregate_id: e.aggregateId,
              event_type: e.eventType,
              actor_id: actor.userId,
              payload: JSON.stringify(e.payload),
              occurred_at: clock.now(),
            })
            .execute();
        },
        audit: async (a) => {
          await tx
            .insertInto('audit_logs')
            .values({
              tenant_id: actor.tenantId,
              actor_id: actor.userId,
              actor_email: actor.email,
              action: a.action,
              resource_type: a.resourceType ?? null,
              resource_id: a.resourceId ?? null,
              ip_address: meta?.ip ?? null,
              user_agent: meta?.userAgent ?? null,
              details: a.details ? JSON.stringify(a.details) : null,
              created_at: clock.now(),
            })
            .execute();
          markAudited();
        },
      };
      return fn(ctx);
    });
  }
}

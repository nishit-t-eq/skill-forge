import type { Selectable } from 'kysely';
import type { DB } from '../db/database';
import type { DomainEventsTable } from '../db/types';
import { clock } from '../common/clock';

export type DomainEvent = Selectable<DomainEventsTable>;
export type EventHandler = (event: DomainEvent) => Promise<void>;

/**
 * Relays unpublished domain events in id order (ADR-005). Handlers must be idempotent:
 * delivery is at least once. A failing handler leaves the event unpublished for retry.
 */
export async function relayBatch(db: DB, handlers: EventHandler[], batchSize = 100): Promise<number> {
  return db.transaction().execute(async (tx) => {
    const events = await tx
      .selectFrom('domain_events')
      .selectAll()
      .where('published_at', 'is', null)
      .orderBy('id')
      .limit(batchSize)
      .forUpdate()
      .skipLocked()
      .execute();
    const done: number[] = [];
    for (const event of events) {
      try {
        for (const h of handlers) await h(event);
        done.push(event.id);
      } catch {
        break; // keep order: stop at the first failure, retry next tick
      }
    }
    if (done.length > 0) {
      await tx.updateTable('domain_events').set({ published_at: clock.now() }).where('id', 'in', done).execute();
    }
    return done.length;
  });
}

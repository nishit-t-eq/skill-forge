import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { resetDatabase } from '../test/helpers';
import { relayBatch, type DomainEvent } from './outbox-relay';

describe('outbox relay', () => {
  let db: DB;
  let tenantId: string;

  beforeAll(async () => {
    ({ db, tenantId } = await resetDatabase());
  });
  afterAll(async () => db.destroy());

  const add = (type: string) =>
    db.insertInto('domain_events').values({ tenant_id: tenantId, aggregate_type: 't', aggregate_id: 'a', event_type: type, payload: '{}' }).execute();

  it('publishes events in order and stops at the first failure', async () => {
    await add('one');
    await add('two');
    await add('three');
    const seen: string[] = [];
    const failing = async (e: DomainEvent) => {
      if (e.event_type === 'two' && seen.filter((s) => s === 'two').length === 0) {
        seen.push('two');
        throw new Error('boom');
      }
      seen.push(e.event_type);
    };
    expect(await relayBatch(db, [failing])).toBe(1);
    expect(await relayBatch(db, [failing])).toBe(2);
    const left = await db.selectFrom('domain_events').select('id').where('published_at', 'is', null).execute();
    expect(left).toHaveLength(0);
    expect(seen).toEqual(['one', 'two', 'two', 'three']);
  });
});

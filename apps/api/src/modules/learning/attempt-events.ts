import type { IntegrityEventType } from '@skillforge/shared';
import { createHash } from 'node:crypto';
import type { Kysely } from 'kysely';
import { canonicalJson } from '../../common/canonical-json';
import type { Database } from '../../db/types';

/**
 * Tamper-evident attempt history (spec 5.5 point 8, master spec 6.2). Each event's hash covers the
 * previous event's hash, so changing or removing an event breaks every hash after it.
 * The caller must hold the attempt row lock, so sequence numbers cannot collide.
 */

export type AttemptEventType =
  | 'attempt.started'
  | 'answer.saved'
  | 'attempt.submitted'
  | 'attempt.auto_submitted'
  // SCORM attempts (ADR-026): launch, each commit, and the end of a session (Terminate or page left).
  | 'scorm.started'
  | 'scorm.commit'
  | 'scorm.terminated'
  // A reported pass faster than the company minimum time, held for review (ADR-029).
  | 'scorm.held_for_review'
  | IntegrityEventType;

export function eventHash(prevHash: string | null, e: { seq: number; type: string; at: Date; payload: Record<string, unknown> }): string {
  const body = canonicalJson({ seq: e.seq, type: e.type, at: e.at.toISOString(), payload: e.payload });
  return createHash('sha256')
    .update((prevHash ?? '') + body)
    .digest('hex');
}

export async function appendEvent(
  db: Kysely<Database>,
  attemptId: string,
  type: AttemptEventType,
  payload: Record<string, unknown>,
  at: Date,
): Promise<void> {
  await appendEvents(db, attemptId, [{ type, payload }], at);
}

/** Appends several events in order, in one insert. Same lock rule as appendEvent. */
export async function appendEvents(
  db: Kysely<Database>,
  attemptId: string,
  events: readonly { type: AttemptEventType; payload: Record<string, unknown> }[],
  at: Date,
): Promise<void> {
  if (events.length === 0) return;
  const last = await db
    .selectFrom('attempt_events')
    .select(['sequence_no', 'event_hash'])
    .where('attempt_id', '=', attemptId)
    .orderBy('sequence_no', 'desc')
    .limit(1)
    .executeTakeFirst();
  let seq = last?.sequence_no ?? 0;
  // occurred_at is DATETIME(3): milliseconds survive the round trip, so the hash can be checked later.
  const when = at;
  let prevHash = last?.event_hash ?? null;
  const rows = events.map(({ type, payload }) => {
    seq += 1;
    const hash = eventHash(prevHash, { seq, type, at: when, payload });
    const row = { attempt_id: attemptId, sequence_no: seq, event_type: type, occurred_at: when, payload: JSON.stringify(payload), prev_hash: prevHash, event_hash: hash };
    prevHash = hash;
    return row;
  });
  await db.insertInto('attempt_events').values(rows).execute();
}

/** Checks an attempt's whole chain. Returns the first broken sequence number, or null when intact. */
export async function verifyChain(db: Kysely<Database>, attemptId: string): Promise<number | null> {
  const rows = await db.selectFrom('attempt_events').selectAll().where('attempt_id', '=', attemptId).orderBy('sequence_no').execute();
  let prev: string | null = null;
  for (const [i, r] of rows.entries()) {
    const expected = eventHash(prev, {
      seq: r.sequence_no,
      type: r.event_type,
      at: new Date(r.occurred_at),
      payload: (r.payload ?? {}) as Record<string, unknown>,
    });
    if (r.sequence_no !== i + 1 || r.prev_hash !== prev || r.event_hash !== expected) return r.sequence_no;
    prev = r.event_hash;
  }
  return null;
}

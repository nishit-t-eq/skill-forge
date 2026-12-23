import { auditLogFloor, type RetentionDataClass } from '@skillforge/shared';
import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely';
import type { Database } from '../../db/types';
import { clock } from '../../common/clock';
import { companyDayStart, todayInZone } from '../../common/company-time';

/**
 * The data classes a retention purge may remove (ADR-022). Each one knows which rows are in scope for a
 * company and a cutoff, how to count them for the preview and how to take one batch for deletion.
 * Only these tables can ever be touched: the class is chosen from a fixed list, never from input text.
 */

export interface ScopeStats {
  rows: number;
  oldestAt: Date | null;
  newestAt: Date | null;
  people: number | null;
  courses: number | null;
  attempts: number | null;
}

export interface Batch {
  /** The rows as stored, for the archive. */
  rows: Record<string, unknown>[];
  /** Deletes exactly these rows; returns how many were deleted. */
  remove(tx: Transaction<Database>): Promise<number>;
}

export interface DataClassSpec {
  table: keyof Database & string;
  stats(db: Kysely<Database>, tenantId: string, cutoff: Date): Promise<ScopeStats>;
  /** Locks and returns the next rows in scope, at most about `limit` (an attempt's history is never split). */
  takeBatch(tx: Transaction<Database>, tenantId: string, cutoff: Date, limit: number): Promise<Batch | null>;
  /** Attempts that would be in scope but are kept because they still wait for a decision or a grade (TD-48). */
  skippedAttempts?(db: Kysely<Database>, tenantId: string, cutoff: Date): Promise<number>;
}

/** Start of a YYYY-MM-DD company day (ADR-030: cut-offs are company dates, compared against UTC timestamps). */
export const startOfCompanyDay = (ymd: string, timeZone: string) => companyDayStart(ymd, timeZone);

/**
 * The cutoff a batch uses: the job's, and never newer than one year back for the audit log, checked
 * against today's date on every batch (hard floor).
 */
export function effectiveCutoff(dataClass: RetentionDataClass, cutoff: Date, timeZone: string, now = clock.now()): Date {
  if (dataClass !== 'audit_logs') return cutoff;
  const floor = startOfCompanyDay(auditLogFloor(todayInZone(timeZone, now)), timeZone);
  return cutoff < floor ? cutoff : floor;
}

const num = (v: unknown) => Number(v ?? 0);
const dateOrNull = (v: unknown) => (v == null ? null : new Date(v as string | Date));

interface SimpleClass {
  table: 'audit_logs' | 'domain_events' | 'email_notifications' | 'flashcard_sessions' | 'guided_checkpoint_tries' | 'webhook_deliveries';
  time: string;
  /** Extra condition on the table alias `t`. */
  extra?: RawBuilder<unknown>;
  /** How people (and courses) are counted for the preview. */
  people: 'actor' | 'user' | 'enrollment' | null;
}

function simpleClass(c: SimpleClass): DataClassSpec {
  const table = sql.table(c.table);
  const time = sql.ref(`t.${c.time}`);
  const scope = (tenantId: string, cutoff: Date) =>
    sql`t.tenant_id = ${tenantId} AND ${time} < ${cutoff}${c.extra ? sql` AND ${c.extra}` : sql``}`;
  return {
    table: c.table,
    async stats(db, tenantId, cutoff) {
      const base = await sql<{ n: number; oldest: Date | null; newest: Date | null }>`
        SELECT COUNT(*) AS n, MIN(${time}) AS oldest, MAX(${time}) AS newest
        FROM ${table} AS t WHERE ${scope(tenantId, cutoff)}`.execute(db);
      const b = base.rows[0];
      let people: number | null = null;
      let courses: number | null = null;
      if (c.people === 'actor' || c.people === 'user') {
        const col = sql.ref(c.people === 'actor' ? 't.actor_id' : 't.user_id');
        const r = await sql<{ p: number }>`SELECT COUNT(DISTINCT ${col}) AS p FROM ${table} AS t WHERE ${scope(tenantId, cutoff)}`.execute(db);
        people = num(r.rows[0]?.p);
      } else if (c.people === 'enrollment') {
        const r = await sql<{ p: number; c: number }>`
          SELECT COUNT(DISTINCT a.assignee_id) AS p, COUNT(DISTINCT e.course_id) AS c
          FROM ${table} AS t
          JOIN enrollments e ON e.id = t.enrollment_id
          JOIN assignments a ON a.id = e.assignment_id
          WHERE ${scope(tenantId, cutoff)}`.execute(db);
        people = num(r.rows[0]?.p);
        courses = num(r.rows[0]?.c);
      }
      return { rows: num(b?.n), oldestAt: dateOrNull(b?.oldest), newestAt: dateOrNull(b?.newest), people, courses, attempts: null };
    },
    async takeBatch(tx, tenantId, cutoff, limit) {
      const r = await sql<Record<string, unknown>>`
        SELECT t.* FROM ${table} AS t WHERE ${scope(tenantId, cutoff)} ORDER BY t.id LIMIT ${limit} FOR UPDATE`.execute(tx);
      if (r.rows.length === 0) return null;
      const ids = r.rows.map((row) => row.id as string | number);
      return {
        rows: r.rows,
        async remove(t) {
          const res = await sql`DELETE FROM ${table} WHERE tenant_id = ${tenantId} AND id IN (${sql.join(ids)})`.execute(t);
          return num(res.numAffectedRows);
        },
      };
    },
  };
}

/** Handed in or finished, ended before the cutoff, and no event on or after it. */
const endedAttempts = (tenantId: string, cutoff: Date) => sql`
  asg.tenant_id = ${tenantId}
  AND at.status IN ('PASSED', 'FAILED', 'VOIDED', 'GRADING')
  AND COALESCE(at.reviewed_at, at.submitted_at, at.started_at) < ${cutoff}
  AND NOT EXISTS (SELECT 1 FROM attempt_events late WHERE late.attempt_id = at.id AND late.occurred_at >= ${cutoff})`;

/**
 * Still waiting in the review queue (TD-48): flagged or voided by the integrity check, or held for another
 * reason such as a SCORM pass under the minimum time (ADR-029), with no decision yet
 * (a note is not a decision), or written work waiting for a grade. Their events are the evidence the
 * reviewer reads, so the purge leaves them, whatever their age. Never NULL (it is negated).
 */
const awaitingDecision = sql`(
  at.status = 'GRADING'
  OR ((COALESCE(at.integrity_verdict, 'NONE') IN ('REVIEW', 'INVALID') OR at.review_reason IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM review_decisions d WHERE d.attempt_id = at.id AND d.action <> 'NOTE')))`;

/** Attempts whose history may go: ended before the cutoff, no later event, and not waiting for a decision. */
const finishedAttempts = (tenantId: string, cutoff: Date) => sql`${endedAttempts(tenantId, cutoff)} AND NOT ${awaitingDecision}`;

const attemptJoins = sql`JOIN enrollments e ON e.id = at.enrollment_id JOIN assignments asg ON asg.id = e.assignment_id`;

/** How many attempts to look at when packing one batch. */
const ATTEMPT_CANDIDATES = 500;

const attemptEvents: DataClassSpec = {
  table: 'attempt_events',
  async stats(db, tenantId, cutoff) {
    const r = await sql<{ n: number; oldest: Date | null; newest: Date | null; attempts: number; p: number; c: number }>`
      SELECT COUNT(*) AS n, MIN(ae.occurred_at) AS oldest, MAX(ae.occurred_at) AS newest,
             COUNT(DISTINCT at.id) AS attempts, COUNT(DISTINCT asg.assignee_id) AS p, COUNT(DISTINCT e.course_id) AS c
      FROM attempt_events ae
      JOIN attempts at ON at.id = ae.attempt_id
      ${attemptJoins}
      WHERE ${finishedAttempts(tenantId, cutoff)}`.execute(db);
    const b = r.rows[0];
    return {
      rows: num(b?.n),
      oldestAt: dateOrNull(b?.oldest),
      newestAt: dateOrNull(b?.newest),
      people: num(b?.p),
      courses: num(b?.c),
      attempts: num(b?.attempts),
    };
  },
  async takeBatch(tx, tenantId, cutoff, limit) {
    // Lock the attempts first: appending an event needs the same lock, so no chain grows meanwhile.
    const candidates = await sql<{ id: string }>`
      SELECT at.id FROM attempts at ${attemptJoins}
      WHERE ${finishedAttempts(tenantId, cutoff)}
        AND EXISTS (SELECT 1 FROM attempt_events x WHERE x.attempt_id = at.id)
      ORDER BY at.id LIMIT ${ATTEMPT_CANDIDATES}
      FOR UPDATE OF at`.execute(tx);
    if (candidates.rows.length === 0) return null;
    const counts = await sql<{ attempt_id: string; n: number }>`
      SELECT attempt_id, COUNT(*) AS n FROM attempt_events
      WHERE attempt_id IN (${sql.join(candidates.rows.map((c) => c.id))})
      GROUP BY attempt_id ORDER BY attempt_id`.execute(tx);
    // Whole chains only: add attempts while the batch stays within the limit (always at least one).
    const chosen: string[] = [];
    let total = 0;
    for (const c of counts.rows) {
      const n = num(c.n);
      if (chosen.length > 0 && total + n > limit) break;
      chosen.push(c.attempt_id);
      total += n;
    }
    const rows = await sql<Record<string, unknown>>`
      SELECT * FROM attempt_events WHERE attempt_id IN (${sql.join(chosen)}) ORDER BY attempt_id, sequence_no`.execute(tx);
    return {
      rows: rows.rows,
      async remove(t) {
        const res = await sql`DELETE FROM attempt_events WHERE attempt_id IN (${sql.join(chosen)})`.execute(t);
        return num(res.numAffectedRows);
      },
    };
  },
  async skippedAttempts(db, tenantId, cutoff) {
    const r = await sql<{ n: number }>`
      SELECT COUNT(*) AS n FROM attempts at ${attemptJoins}
      WHERE ${endedAttempts(tenantId, cutoff)} AND ${awaitingDecision}
        AND EXISTS (SELECT 1 FROM attempt_events x WHERE x.attempt_id = at.id)`.execute(db);
    return num(r.rows[0]?.n);
  },
};

export const DATA_CLASSES: Record<RetentionDataClass, DataClassSpec> = {
  attempt_events: attemptEvents,
  audit_logs: simpleClass({ table: 'audit_logs', time: 'created_at', people: 'actor' }),
  domain_events: simpleClass({ table: 'domain_events', time: 'occurred_at', extra: sql`t.published_at IS NOT NULL`, people: null }),
  email_notifications: simpleClass({
    table: 'email_notifications',
    time: 'created_at',
    extra: sql`t.status IN ('SENT', 'FAILED', 'SKIPPED')`,
    people: 'user',
  }),
  flashcard_sessions: simpleClass({ table: 'flashcard_sessions', time: 'started_at', people: 'enrollment' }),
  guided_checkpoint_tries: simpleClass({ table: 'guided_checkpoint_tries', time: 'submitted_at', people: 'enrollment' }),
  webhook_deliveries: simpleClass({ table: 'webhook_deliveries', time: 'created_at', extra: sql`t.status IN ('DELIVERED', 'FAILED')`, people: null }),
};

/** Rough bytes for `rows` rows of a table, from MySQL's average row size (300 bytes when unknown). */
export async function approxBytes(db: Kysely<Database>, table: string, rows: number): Promise<number> {
  if (rows === 0) return 0;
  const r = await sql<{ avg: number | null }>`
    SELECT AVG_ROW_LENGTH AS avg FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${table}`.execute(db);
  const avg = num(r.rows[0]?.avg) || 300;
  return Math.round(avg * rows);
}

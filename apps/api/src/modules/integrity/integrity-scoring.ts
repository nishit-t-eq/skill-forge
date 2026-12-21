import { fastAnswerThresholdSeconds, median, scoreIntegrity, secondsPerQuestion, type IntegrityResult } from '@skillforge/shared';
import type { Kysely } from 'kysely';
import type { Database } from '../../db/types';
import { appendEvents } from '../learning/attempt-events';
import { currentPolicy, policyById, type PolicyRow } from './integrity-policy';

/** Finished attempts whose answer times feed the median for "answered too fast". */
const MEDIAN_SAMPLE_ATTEMPTS = 100;
const FINISHED = ['PASSED', 'FAILED', 'NEEDS_REVIEW', 'VOIDED'] as const;

export interface ScoringInput {
  attemptId: string;
  tenantId: string;
  courseVersionId: string;
  policyId: string;
  startedAt: Date;
  questionKeys: string[];
}

async function savesOf(db: Kysely<Database>, attemptIds: string[]) {
  if (attemptIds.length === 0) return [];
  const rows = await db
    .selectFrom('attempt_events')
    .select(['attempt_id', 'occurred_at', 'payload'])
    .where('attempt_id', 'in', attemptIds)
    .where('event_type', '=', 'answer.saved')
    .orderBy('attempt_id')
    .orderBy('sequence_no')
    .execute();
  return rows.map((r) => ({ attemptId: r.attempt_id, questionKey: String((r.payload as { questionKey?: unknown } | null)?.questionKey ?? ''), at: new Date(r.occurred_at).getTime() }));
}

/**
 * Server signal IMPOSSIBLE_LATENCY (spec 6.3): questions answered in less than 15% of the median time
 * for that question, or under the floor (3 seconds) until 20 finished attempts exist. Times come from
 * the server's own answer-save times, never the browser's clock.
 */
export async function fastAnswers(db: Kysely<Database>, input: ScoringInput, policy: PolicyRow): Promise<{ questionKey: string; seconds: number; thresholdSeconds: number }[]> {
  const rule = policy.rules.rules.IMPOSSIBLE_LATENCY;
  const mine = secondsPerQuestion(
    input.startedAt.getTime(),
    (await savesOf(db, [input.attemptId])).filter((s) => input.questionKeys.includes(s.questionKey)),
  );
  if (mine.size === 0) return [];
  const finished = await db
    .selectFrom('attempts')
    .select(['id', 'started_at'])
    .where('course_version_id', '=', input.courseVersionId)
    .where('status', 'in', [...FINISHED])
    .where('id', '!=', input.attemptId)
    .orderBy('submitted_at', 'desc')
    .limit(MEDIAN_SAMPLE_ATTEMPTS)
    .execute();
  const medians = new Map<string, number | null>();
  if (finished.length >= rule.min_attempts_for_median) {
    const saves = await savesOf(
      db,
      finished.map((f) => f.id),
    );
    const perQuestion = new Map<string, number[]>();
    for (const f of finished) {
      const times = secondsPerQuestion(
        new Date(f.started_at).getTime(),
        saves.filter((s) => s.attemptId === f.id),
      );
      for (const [key, seconds] of times) perQuestion.set(key, [...(perQuestion.get(key) ?? []), seconds]);
    }
    for (const [key, list] of perQuestion) medians.set(key, median(list));
  }
  const out: { questionKey: string; seconds: number; thresholdSeconds: number }[] = [];
  for (const [questionKey, seconds] of mine) {
    const threshold = fastAnswerThresholdSeconds(rule, medians.get(questionKey) ?? null, finished.length);
    if (seconds < threshold) out.push({ questionKey, seconds: Math.round(seconds * 10) / 10, thresholdSeconds: Math.round(threshold * 10) / 10 });
  }
  return out;
}

/** An attempt's stored events in the shape the pure scorer reads. */
export async function scoredEvents(db: Kysely<Database>, attemptId: string) {
  const rows = await db.selectFrom('attempt_events').select(['event_type', 'occurred_at', 'payload']).where('attempt_id', '=', attemptId).orderBy('sequence_no').execute();
  return rows.map((r) => ({ type: r.event_type, at: new Date(r.occurred_at), payload: (r.payload ?? {}) as Record<string, unknown> }));
}

export async function policyFor(db: Kysely<Database>, policyId: string, tenantId: string): Promise<PolicyRow> {
  return (await policyById(db, policyId)) ?? currentPolicy(db, tenantId);
}

/**
 * Scores a proctored attempt at submission or at the deadline (API and worker alike): adds the
 * "answered too fast" events, then scores every recorded event with the policy version the attempt
 * started with. The caller holds the attempt row lock.
 */
export async function scoreAtSubmit(tx: Kysely<Database>, input: ScoringInput, now: Date): Promise<IntegrityResult & { policyVersion: number }> {
  const policy = await policyFor(tx, input.policyId, input.tenantId);
  const fast = await fastAnswers(tx, input, policy);
  await appendEvents(
    tx,
    input.attemptId,
    fast.map((f) => ({ type: 'IMPOSSIBLE_LATENCY' as const, payload: { ...f, source: 'server' } })),
    now,
  );
  const result = scoreIntegrity(await scoredEvents(tx, input.attemptId), policy.rules, { questionCount: input.questionKeys.length });
  return { ...result, policyVersion: policy.version };
}

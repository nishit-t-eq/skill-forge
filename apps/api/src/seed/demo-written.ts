import { draftRubricScore, drawAttempt, RETURNED_NOTE, type AttemptAnswers, type FrozenTest } from '@skillforge/shared';
import type { DB } from '../db/database';
import { newId } from '../db/ids';
import { appendEvent } from '../modules/learning/attempt-events';

/**
 * Written work demo (Content Studio Part 4b, ADR-025), loaded by `pnpm seed:demo` after the main demo data.
 * It adds attempts to two courses the main seed publishes and assigns:
 * - Sofia Rossi handed in the "Consultative Selling Exam" (proctored, clean); it waits for Daniela Cruz to grade.
 * - Nina Petrova's "Data Handling Reflection" homework was returned for changes by Marcus Reid; her next
 *   attempt starts from it.
 * The test suite does not load it; `demo-written.integration.test.ts` checks it.
 */
export const WRITTEN_DEMO_EXAM = 'Consultative Selling Exam';
export const WRITTEN_DEMO_HOMEWORK = 'Data Handling Reflection';

const EXAM_ANSWERS = [
  'I understand that the price matters to you. Before we talk about discounts, may I ask a question: what budget did you plan for, and what problem should this solve? Then I would show the value we bring, such as hours saved each week, so we compare the price with the result rather than with a cheaper tool that does less.',
  'What problem are you trying to solve, because that tells me if we can help at all. Who else takes part in the decision, because I need to plan for their questions. When do you need it working, because the timing shapes the plan.',
];

const HOMEWORK_ANSWER =
  'Customer data at our company is confidential. I keep it in the CRM only. When I export a list for a campaign I delete the file afterwards.';

const HOMEWORK_FEEDBACK =
  'A good start. Please say which data classes we use (confidential and internal), and explain who has access to the CRM and how that access is granted. Then hand it in again.';

async function enrollmentFor(db: DB, tenantId: string, userId: string, title: string) {
  return db
    .selectFrom('enrollments as e')
    .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
    .innerJoin('courses as c', 'c.id', 'e.course_id')
    .innerJoin('course_versions as v', 'v.id', 'e.course_version_id')
    .select(['e.id', 'e.course_version_id', 'v.config', 'v.integrity_policy_id', 'v.time_limit_minutes'])
    .where('a.tenant_id', '=', tenantId)
    .where('a.assignee_id', '=', userId)
    .where('c.title', '=', title)
    .executeTakeFirstOrThrow();
}

const plus = (d: Date, seconds: number) => new Date(d.getTime() + seconds * 1000);

export async function seedWrittenDemo(
  db: DB,
  seeded: { tenantId: string; users: Record<string, string> },
): Promise<{ examAttemptId: string; homeworkAttemptId: string }> {
  const { tenantId, users } = seeded;
  return db.transaction().execute(async (tx) => {
    const insertAttempt = async (opts: {
      enrollment: Awaited<ReturnType<typeof enrollmentFor>>;
      seed: string;
      started: Date;
      submitted: Date;
      texts: string[];
      proctored: boolean;
    }) => {
      const test = (opts.enrollment.config as { test: FrozenTest }).test;
      const draw = drawAttempt(test, opts.seed);
      const answers: AttemptAnswers = {};
      draw.questionKeys.forEach((key, i) => (answers[key] = opts.texts[i] ?? ''));
      const id = newId();
      await tx
        .insertInto('attempts')
        .values({
          id,
          enrollment_id: opts.enrollment.id,
          course_version_id: opts.enrollment.course_version_id,
          attempt_number: 1,
          status: 'GRADING',
          started_at: opts.started,
          deadline_at: opts.enrollment.time_limit_minutes ? plus(opts.started, opts.enrollment.time_limit_minutes * 60) : null,
          submitted_at: opts.submitted,
          score: null,
          passed: null,
          ...(opts.proctored ? { integrity_score: 100, integrity_verdict: 'CLEAN' as const, integrity_policy_id: opts.enrollment.integrity_policy_id, client_device: 'DESKTOP' as const } : {}),
          client_ip: '203.0.113.20',
          client_user_agent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Demo',
          randomization_seed: opts.seed,
          question_order: JSON.stringify(draw.questionKeys),
          draw: JSON.stringify(draw),
          answers_json: JSON.stringify(answers),
        })
        .execute();
      // Draft rubric points, as the server suggests them on hand-in.
      const rows = draw.questionKeys.flatMap((key) => {
        const q = test.questions.find((x) => x.key === key)!;
        return draftRubricScore(String(answers[key] ?? ''), q.written!).map((d) => ({ attempt_id: id, question_key: key, item_key: d.itemKey, draft_points: d.draftPoints }));
      });
      await tx.insertInto('attempt_rubric_scores').values(rows).execute();
      const draftPoints = Math.round(rows.reduce((s, r) => s + r.draft_points, 0) * 100) / 100;

      await appendEvent(tx, id, 'attempt.started', { attemptNumber: 1, questionKeys: draw.questionKeys, proctored: opts.proctored }, opts.started);
      for (const [i, key] of draw.questionKeys.entries()) {
        await appendEvent(tx, id, 'answer.saved', { questionKey: key, chars: String(answers[key]).length }, plus(opts.started, 240 + i * 420));
      }
      await appendEvent(
        tx,
        id,
        'attempt.submitted',
        { attemptStatus: 'GRADING', draftPoints, files: 0, ...(opts.proctored ? { integrityScore: 100, integrityVerdict: 'CLEAN', integrityPolicyVersion: 1 } : {}) },
        opts.submitted,
      );
      await tx.updateTable('enrollments').set({ status: 'IN_PROGRESS', started_at: opts.started }).where('id', '=', opts.enrollment.id).execute();
      return { id, rows };
    };

    // Sofia's exam: handed in, waiting for her manager to grade.
    const exam = await enrollmentFor(tx, tenantId, users.sofia!, WRITTEN_DEMO_EXAM);
    const examStart = new Date('2026-12-17T14:00:00Z');
    const examAttempt = await insertAttempt({ enrollment: exam, seed: 'b417e001', started: examStart, submitted: plus(examStart, 22 * 60), texts: EXAM_ANSWERS, proctored: true });

    // Nina's homework: returned for changes by her manager, with the final points kept for the record.
    const homework = await enrollmentFor(tx, tenantId, users.nina!, WRITTEN_DEMO_HOMEWORK);
    const hwStart = new Date('2026-12-10T10:00:00Z');
    const hwSubmitted = plus(hwStart, 40 * 60);
    const returnedAt = new Date('2026-12-11T09:30:00Z');
    const hw = await insertAttempt({ enrollment: homework, seed: 'b417e002', started: hwStart, submitted: hwSubmitted, texts: [HOMEWORK_ANSWER], proctored: false });
    for (const r of hw.rows) {
      await tx
        .updateTable('attempt_rubric_scores')
        .set({ final_points: r.draft_points })
        .where('attempt_id', '=', hw.id)
        .where('question_key', '=', r.question_key)
        .where('item_key', '=', r.item_key)
        .execute();
    }
    await tx
      .updateTable('attempts')
      .set({ status: 'FAILED', passed: false, result_note: RETURNED_NOTE, grader_notes: HOMEWORK_FEEDBACK, graded_by: users.mgrEng!, reviewed_at: returnedAt, reviewed_by: users.mgrEng! })
      .where('id', '=', hw.id)
      .execute();
    await tx
      .insertInto('review_decisions')
      .values({
        id: newId(),
        tenant_id: tenantId,
        attempt_id: hw.id,
        action: 'RETURN',
        decided_by: users.mgrEng!,
        decided_as: 'MANAGER',
        note: HOMEWORK_FEEDBACK,
        status_before: 'GRADING',
        status_after: 'FAILED',
        previous_decision_id: null,
        created_at: returnedAt,
      })
      .execute();
    return { examAttemptId: examAttempt.id, homeworkAttemptId: hw.id };
  });
}

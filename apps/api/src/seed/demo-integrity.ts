import { DEFAULT_INTEGRITY_RULES, drawAttempt, gradeAttempt, isPassingScore, scoreIntegrity, type AttemptAnswers, type FrozenTest, type IntegrityRules } from '@skillforge/shared';
import type { UowContext } from '../common/unit-of-work';
import { DEV_CERT_SIGNING_SECRET } from '../config/config';
import type { DB } from '../db/database';
import { newId } from '../db/ids';
import type { AttemptStatus } from '../db/types';
import { CertificateIssuer } from '../modules/certificates/certificate-issuer';
import { snapshotHash, type CourseSnapshot } from '../modules/content/course-snapshot';
import { loadBank, publishSnapshot } from '../modules/content/test-freeze';
import { appendEvent } from '../modules/learning/attempt-events';
import { SECURITY_TEST } from './demo-tests';

/**
 * Exam integrity demo (spec 17.3, ADR-024), loaded by `pnpm seed:demo` after the main demo data.
 * One proctored quiz, "Data Protection Exam", with five attempts that show every path:
 * - Ravi Kumar Shah: clean pass, certificate issued.
 * - Tomas Lindqvist: under review (focus lost three times and a long paste), waiting for Marcus Reid.
 * - Priya Mehra Desai: under review for 4+ working days, so L&D can step in.
 * - Kiran Joshi: voided, the exam was opened in a second tab.
 * - Liam OConnor: was under review, approved by Daniela Cruz with a note, certificate issued.
 * The test suite does not load it, so its counts stay as they are; `demo-integrity.integration.test.ts` checks it.
 */
export const INTEGRITY_DEMO_COURSE = 'Data Protection Exam';
export const INTEGRITY_DEMO_BUNDLE = 'DATA-PROTECTION-EXAM';

type DemoEvent = { type: string; at: string; payload: Record<string, unknown> };

interface Scenario {
  user: string;
  manager: string;
  start: string;
  /** Pick a wrong answer for this many questions. */
  wrong: number;
  events: (start: Date) => DemoEvent[];
  decision?: { by: string; at: string; note: string };
}

const plus = (d: Date, seconds: number) => new Date(d.getTime() + seconds * 1000).toISOString();
const SESSION = '6f1d2c3b-4a5e-4f60-8a71-92b3c4d5e6f7';
const SECOND_TAB = '0a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d';
const browser = (type: string, at: string, fields: Record<string, unknown>): DemoEvent => ({
  type,
  at,
  payload: { ...fields, clientAt: at, sessionId: SESSION, source: 'browser' },
});

const SCENARIOS: Scenario[] = [
  { user: 'ravi', manager: 'mgrEng', start: '2026-12-15T10:00:00Z', wrong: 0, events: (s) => [browser('FOCUS_LOST', plus(s, 240), { durationMs: 3000 })] },
  {
    user: 'tomas',
    manager: 'mgrEng',
    start: '2026-12-17T11:00:00Z',
    wrong: 0,
    events: (s) => [
      browser('FOCUS_LOST', plus(s, 120), { durationMs: 5000 }),
      browser('FOCUS_LOST', plus(s, 300), { durationMs: 6000 }),
      browser('FOCUS_LOST', plus(s, 420), { durationMs: 4000 }),
      browser('PASTE_DETECTED', plus(s, 430), { chars: 240 }),
    ],
  },
  {
    user: 'priya',
    manager: 'mgrEng',
    start: '2026-12-11T14:00:00Z',
    wrong: 1,
    events: (s) => [browser('FULLSCREEN_EXIT', plus(s, 200), { durationMs: 9000 }), browser('FULLSCREEN_EXIT', plus(s, 500), { durationMs: 12000 })],
  },
  {
    user: 'kiran',
    manager: 'mgrEng',
    start: '2026-12-16T09:30:00Z',
    wrong: 0,
    events: (s) => [{ type: 'DUPLICATE_SESSION', at: plus(s, 180), payload: { sessionId: SECOND_TAB, holder: SESSION, source: 'server' } }],
  },
  {
    user: 'liam',
    manager: 'mgrSales',
    start: '2026-12-14T15:00:00Z',
    wrong: 0,
    events: (s) => [browser('FOCUS_LOST', plus(s, 60), { durationMs: 70000 }), browser('FOCUS_LOST', plus(s, 400), { durationMs: 40000 }), browser('COPY_DETECTED', plus(s, 410), { kind: 'COPY' })],
    decision: { by: 'mgrSales', at: '2026-12-15T09:10:00Z', note: 'Liam said the Wi-Fi dropped twice. Answers match his work.' },
  },
];

export async function seedIntegrityDemo(
  db: DB,
  seeded: { tenantId: string; users: Record<string, string> },
  opts: { certSigningSecret?: string; appBaseUrl?: string } = {},
): Promise<{ courseId: string; attempts: Record<string, string> }> {
  const { tenantId, users } = seeded;
  return db.transaction().execute(async (tx) => {
    const policy = await tx.selectFrom('integrity_policies').select(['id', 'rules']).where('tenant_id', '=', tenantId).where('is_current', '=', 1).executeTakeFirstOrThrow();
    const rules = (policy.rules ?? DEFAULT_INTEGRITY_RULES) as IntegrityRules;
    const adminId = users.admin!;

    const draft: CourseSnapshot = {
      moduleType: 'ASSET_QUIZ',
      estimatedHours: 1,
      passingScore: 80,
      maxAttempts: 3,
      timeLimitMinutes: 20,
      isProctored: true,
      config: { contentItems: [], test: SECURITY_TEST, flashcards: null, guided: null, certificate: { enabled: true, validMonths: 12 } },
    };
    const published = publishSnapshot(draft, await loadBank(tx, tenantId));
    if (published.problems.length) throw new Error(`${INTEGRITY_DEMO_COURSE}: ${published.problems.map((p) => p.message).join(' ')}`);
    const courseId = newId();
    const versionId = newId();
    await tx.insertInto('courses').values({ id: courseId, tenant_id: tenantId, title: INTEGRITY_DEMO_COURSE, category: 'Compliance', created_by: adminId }).execute();
    await tx
      .insertInto('course_versions')
      .values({
        id: versionId,
        course_id: courseId,
        version_number: 1,
        module_type: 'ASSET_QUIZ',
        estimated_hours: 1,
        config: JSON.stringify(published.snapshot.config),
        passing_score: 80,
        time_limit_minutes: 20,
        max_attempts: 3,
        is_proctored: true,
        integrity_policy_id: policy.id,
        content_hash: snapshotHash(published.snapshot),
        change_summary: JSON.stringify([{ field: 'initial', label: 'First published version' }]),
        published_at: new Date('2026-12-07T09:00:00Z'),
        published_by: adminId,
        created_by: adminId,
      })
      .execute();
    await tx
      .insertInto('course_drafts')
      .values({ course_id: courseId, tenant_id: tenantId, module_type: 'ASSET_QUIZ', config: JSON.stringify(draft.config), estimated_hours: 1, passing_score: 80, max_attempts: 3, time_limit_minutes: 20, is_proctored: true, updated_by: adminId })
      .execute();
    await tx.updateTable('courses').set({ current_version_id: versionId }).where('id', '=', courseId).execute();
    const bundleId = newId();
    await tx
      .insertInto('bundles')
      .values({ id: bundleId, tenant_id: tenantId, title: `${INTEGRITY_DEMO_BUNDLE} · Data Protection Exam`, description: 'A proctored exam on handling customer data.', target_stack: null, created_by: adminId })
      .execute();
    await tx.insertInto('bundle_items').values({ id: newId(), bundle_id: bundleId, course_id: courseId, sequence_order: 1 }).execute();

    const test = (published.snapshot.config as { test: FrozenTest }).test;
    const issuer = new CertificateIssuer({ secret: opts.certSigningSecret ?? DEV_CERT_SIGNING_SECRET, appBaseUrl: opts.appBaseUrl ?? 'http://localhost:5173' });
    const seedCtx: UowContext = { tx, audit: async () => {}, emit: async () => {} };
    const attempts: Record<string, string> = {};

    for (const [i, s] of SCENARIOS.entries()) {
      const started = new Date(s.start);
      const submitted = new Date(started.getTime() + 15 * 60_000);
      const assignmentId = newId();
      const enrollmentId = newId();
      const attemptId = newId();
      attempts[s.user] = attemptId;
      await tx
        .insertInto('assignments')
        .values({ id: assignmentId, tenant_id: tenantId, assignee_id: users[s.user]!, assigned_by_id: users[s.manager]!, bundle_id: bundleId, reason: 'MANDATORY', start_date: '2026-12-07', due_date: '2026-12-31', scheduled_hours_per_day: null })
        .execute();
      await tx
        .insertInto('enrollments')
        .values({ id: enrollmentId, assignment_id: assignmentId, course_id: courseId, course_version_id: versionId, allowed_attempts: 3, status: 'IN_PROGRESS', progress_pct: 0, started_at: started })
        .execute();

      const draw = drawAttempt(test, `d0a1e5${String(i).padStart(2, '0')}`);
      const answers: AttemptAnswers = {};
      for (const [n, key] of draw.questionKeys.entries()) {
        const q = test.questions.find((x) => x.key === key)!;
        answers[key] = q.options.filter((o) => (n < s.wrong ? !o.isCorrect : o.isCorrect)).map((o) => o.id).slice(0, n < s.wrong ? 1 : undefined);
      }
      const grade = gradeAttempt(test, draw, answers);
      const events = s.events(started);
      const integrity = scoreIntegrity(events, rules, { questionCount: draw.questionKeys.length });
      const held: AttemptStatus = integrity.verdict === 'REVIEW' ? 'NEEDS_REVIEW' : integrity.verdict === 'INVALID' ? 'VOIDED' : isPassingScore(grade.score, 80) ? 'PASSED' : 'FAILED';
      const final: AttemptStatus = s.decision ? 'PASSED' : held;

      await tx
        .insertInto('attempts')
        .values({
          id: attemptId,
          enrollment_id: enrollmentId,
          course_version_id: versionId,
          attempt_number: 1,
          status: final,
          started_at: started,
          deadline_at: new Date(started.getTime() + 20 * 60_000),
          submitted_at: submitted,
          score: grade.score,
          passed: final === 'PASSED' ? true : final === 'NEEDS_REVIEW' ? null : false,
          integrity_score: integrity.score,
          integrity_verdict: integrity.verdict,
          integrity_policy_id: policy.id,
          client_device: 'DESKTOP',
          client_ip: '203.0.113.10',
          client_user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Demo',
          randomization_seed: `d0a1e5${String(i).padStart(2, '0')}`,
          question_order: JSON.stringify(draw.questionKeys),
          draw: JSON.stringify(draw),
          answers_json: JSON.stringify(answers),
          ...(s.decision ? { reviewed_at: new Date(s.decision.at), reviewed_by: users[s.decision.by]! } : {}),
        })
        .execute();

      // The hash-chained timeline, in time order, as the exam runner and the server would have written it.
      await appendEvent(tx, attemptId, 'attempt.started', { attemptNumber: 1, questionKeys: draw.questionKeys, proctored: true, policyVersion: 1, sessionId: SESSION, clientDevice: 'DESKTOP' }, started);
      const answerTimes = draw.questionKeys.map((key, n) => ({ type: 'answer.saved', at: plus(started, 90 + n * 150), payload: { questionKey: key, optionIds: answers[key] } }));
      for (const e of [...answerTimes, ...events].sort((a, b) => a.at.localeCompare(b.at))) {
        await appendEvent(tx, attemptId, e.type as Parameters<typeof appendEvent>[2], e.payload, new Date(e.at));
      }
      await appendEvent(
        tx,
        attemptId,
        'attempt.submitted',
        { score: grade.score, passed: held === 'PASSED' ? true : held === 'NEEDS_REVIEW' ? null : false, pointsEarned: grade.pointsEarned, pointsPossible: grade.pointsPossible, attemptStatus: held, integrityScore: integrity.score, integrityVerdict: integrity.verdict, integrityPolicyVersion: 1 },
        submitted,
      );

      if (s.decision) {
        await tx
          .insertInto('review_decisions')
          .values({ id: newId(), tenant_id: tenantId, attempt_id: attemptId, action: 'APPROVE_PASS', decided_by: users[s.decision.by]!, decided_as: 'MANAGER', note: s.decision.note, status_before: held, status_after: 'PASSED', previous_decision_id: null, created_at: new Date(s.decision.at) })
          .execute();
      }
      if (final === 'PASSED') {
        const at = s.decision ? new Date(s.decision.at) : submitted;
        await tx.updateTable('enrollments').set({ status: 'PASSED', progress_pct: 100, completed_at: at }).where('id', '=', enrollmentId).execute();
        await tx.updateTable('assignments').set({ status: 'COMPLETED' }).where('id', '=', assignmentId).execute();
        await issuer.issue(seedCtx, {
          enrollmentId,
          tenantId,
          userId: users[s.user]!,
          course: { id: courseId, title: INTEGRITY_DEMO_COURSE },
          version: { id: versionId, number: 1, moduleType: 'ASSET_QUIZ', passingScore: 80, estimatedHours: 1, certificate: { enabled: true, validMonths: 12 } },
          attemptId,
          now: at,
        });
      }
    }
    return { courseId, attempts };
  });
}

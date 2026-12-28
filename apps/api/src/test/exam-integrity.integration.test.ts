import type { NestExpressApplication } from '@nestjs/platform-express';
import { DEFAULT_INTEGRITY_RULES, type IntegrityPolicyView, type LearnerAttempt, type ReviewDetail, type ReviewQueueResponse } from '@skillforge/shared';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clock } from '../common/clock';
import type { DB } from '../db/database';
import { CertificateIssuer } from '../modules/certificates/certificate-issuer';
import { AccessRevocation } from '../modules/iam/access-revocation';
import { autoSubmitter } from '../modules/learning/attempt.service';
import { EmailNotifier } from '../modules/notifications/email-notifier';
import type { MailTransport } from '../modules/notifications/mail-transport';
import { relayBatch } from '../worker/outbox-relay';
import { pdf } from './fixtures/files';
import { bootApp, login, resetDatabase, TEST_FILE_DIR, testConfig } from './helpers';
import { enroll, mcq, publishCourse, type PublishedCourse } from './learning-fixtures';
import { TEST_NOW } from './setup-clock';

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';
/** Anything a learner must never see about integrity (Q7.5). */
const INTEGRITY_LEAK = /integrity|FOCUS_LOST|DUPLICATE_SESSION|IMPOSSIBLE_LATENCY|verdict/i;

describe('exam integrity and the review queue (ADR-024)', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  const tokens: Record<string, string> = {};
  let exam: PublishedCourse;
  const sent: unknown[] = [];
  const fake: MailTransport = { send: async (m) => void sent.push(m) };
  let notifier: EmailNotifier;

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    app = await bootApp();
    for (const who of ['admin', 'lnd', 'auditor', 'manager.eng', 'manager.sales', 'ravi', 'priya', 'tomas', 'kiran', 'nina', 'omar', 'sofia']) {
      tokens[who] = (await login(app, who)).token;
    }
    exam = await publishCourse(app, tokens.lnd!, {
      title: 'Secure Coding Exam',
      files: [{ body: pdf(1), name: 'Reading.pdf', role: 'SUPPLEMENTAL' }],
      questions: [mcq('S1', 'a', 2), mcq('S2', 'b'), mcq('S3', 'c')],
      test: { shuffle: false, revealRule: 'AFTER_PASS_OR_LAST', hintsAllowed: false },
      passingScore: 60,
      maxAttempts: 2,
      certificate: { enabled: true, validMonths: null },
      isProctored: true,
    });
    notifier = new EmailNotifier(db, { enabled: true, appBaseUrl: 'http://localhost:5173', maxPerMinute: 20, secrets: [] }, fake);
  });
  afterAll(async () => {
    clock.pin(TEST_NOW);
    await app.close();
    await db.destroy();
    await rm(TEST_FILE_DIR, { recursive: true, force: true });
  });

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}`, 'user-agent': DESKTOP_UA });
  const advance = (seconds: number) => clock.pin(new Date(clock.ms() + seconds * 1000));
  const nowIso = () => clock.now().toISOString();
  const correct = (key: string) => ['a', 'b', 'c'][exam.questions.findIndex((q) => q.id === key)] ?? 'a';
  const wrong = (key: string) => (correct(key) === 'a' ? 'b' : 'a');

  const start = (who: string, enrollmentId: string, sessionId: string, extra: Record<string, unknown> = {}) =>
    http().post(`/api/v1/my/enrollments/${enrollmentId}/attempts`).set(as(who)).send({ sessionId, ...extra });
  const save = (who: string, attemptId: string, key: string, optionId: string, sessionId?: string) => {
    const req = http().put(`/api/v1/my/attempts/${attemptId}/answers/${key}`).set(as(who));
    if (sessionId) req.set('x-exam-session', sessionId);
    return req.send({ optionIds: [optionId] });
  };
  const events = (who: string, attemptId: string, sessionId: string, list: Record<string, unknown>[]) =>
    http().post(`/api/v1/my/attempts/${attemptId}/events`).set(as(who)).send({ sessionId, events: list });
  const heartbeat = (who: string, attemptId: string, sessionId: string) => http().post(`/api/v1/my/attempts/${attemptId}/heartbeat`).set(as(who)).send({ sessionId, visible: true });
  const submit = (who: string, attemptId: string, sessionId: string) => http().post(`/api/v1/my/attempts/${attemptId}/submit`).set(as(who)).set('x-exam-session', sessionId);
  const decide = (who: string, attemptId: string, body: Record<string, unknown>) => http().post(`/api/v1/reviews/${attemptId}/decision`).set(as(who)).send(body);
  const queue = async (who: string, filter = 'waiting') => (await http().get(`/api/v1/reviews?filter=${filter}`).set(as(who)).expect(200)).body as ReviewQueueResponse;
  const detail = async (who: string, attemptId: string) => (await http().get(`/api/v1/reviews/${attemptId}`).set(as(who)).expect(200)).body as ReviewDetail;
  const eventTypes = async (attemptId: string) =>
    (await db.selectFrom('attempt_events').select('event_type').where('attempt_id', '=', attemptId).orderBy('sequence_no').execute()).map((e) => e.event_type);
  const audits = (action: string, resourceId: string) => db.selectFrom('audit_logs').select(['details', 'actor_id']).where('action', '=', action).where('resource_id', '=', resourceId).execute();
  const certificateOf = (enrollmentId: string) => db.selectFrom('certificates').select(['id', 'revoked_at', 'revoke_reason']).where('enrollment_id', '=', enrollmentId).executeTakeFirst();

  /** Starts, answers (one minute per question unless `fast`) and leaves the attempt open. */
  async function takeExam(who: string, pick: 'right' | 'wrong', opts: { fast?: boolean } = {}) {
    const enrollmentId = await enroll(db, { tenantId, userId: users[who === 'manager.sales' ? 'mgrSales' : who]!, byUserId: users.lnd!, courseId: exam.courseId });
    const sessionId = randomUUID();
    const attempt = (await start(who, enrollmentId, sessionId).expect(201)).body as LearnerAttempt;
    for (const q of attempt.questions) {
      if (!opts.fast) advance(60);
      await save(who, attempt.id, q.key, pick === 'right' ? correct(q.key) : wrong(q.key), sessionId).expect(200);
    }
    return { enrollmentId, sessionId, attempt };
  }

  describe('publishing', () => {
    it('publishes a proctored Quiz and keeps a Practice Test unproctored', async () => {
      const version = await db.selectFrom('course_versions').select('is_proctored').where('id', '=', exam.versionId).executeTakeFirstOrThrow();
      expect(version.is_proctored).toBe(1);
      const practice = (await http().post('/api/v1/courses').set(as('lnd')).send({ title: 'Drill', moduleType: 'PRACTICE_TEST' }).expect(201)).body;
      const saved = await http()
        .put(`/api/v1/courses/${practice.id}/draft`)
        .set(as('lnd'))
        .send({ config: { contentItems: [], test: null }, estimatedHours: 1, passingScore: null, maxAttempts: null, timeLimitMinutes: null, isProctored: true })
        .expect(200);
      expect(saved.body.draft.isProctored).toBe(false);
    });
  });

  describe('starting a proctored exam', () => {
    let nina: string;
    beforeAll(async () => {
      nina = await enroll(db, { tenantId, userId: users.nina!, byUserId: users.lnd!, courseId: exam.courseId });
    });

    it('refuses phones and tablets, by user agent, client hint or the page’s own check', async () => {
      const id = randomUUID();
      const byUa = await http().post(`/api/v1/my/enrollments/${nina}/attempts`).set({ authorization: `Bearer ${tokens.nina}`, 'user-agent': IPHONE_UA }).send({ sessionId: id }).expect(422);
      expect(byUa.body.error).toMatchObject({ code: 'DESKTOP_REQUIRED', message: 'Please open this exam on a desktop or laptop computer.' });
      await http().post(`/api/v1/my/enrollments/${nina}/attempts`).set(as('nina')).set('sec-ch-ua-mobile', '?1').send({ sessionId: id }).expect(422);
      await start('nina', nina, id, { mobile: true }).expect(422);
      expect(await db.selectFrom('attempts').select('id').where('enrollment_id', '=', nina).execute()).toHaveLength(0);
    });

    it('needs the tab’s session id', async () => {
      const res = await http().post(`/api/v1/my/enrollments/${nina}/attempts`).set(as('nina')).send({}).expect(422);
      expect(res.body.error.code).toBe('SESSION_REQUIRED');
    });

    it('records the policy version, device and browser, and tells the learner it is proctored', async () => {
      const a = (await start('nina', nina, randomUUID()).expect(201)).body as LearnerAttempt;
      expect(a.proctored).toBe(true);
      const row = await db.selectFrom('attempts').select(['integrity_policy_id', 'client_device', 'client_user_agent']).where('id', '=', a.id).executeTakeFirstOrThrow();
      const v1 = await db.selectFrom('integrity_policies').select(['id', 'version']).where('tenant_id', '=', tenantId).where('is_current', '=', 1).executeTakeFirstOrThrow();
      expect(row).toEqual({ integrity_policy_id: v1.id, client_device: 'DESKTOP', client_user_agent: DESKTOP_UA });
      const view = (await http().get(`/api/v1/my/enrollments/${nina}`).set(as('nina')).expect(200)).body;
      expect(view.test.proctored).toBe(true);
      const [audit] = await audits('attempt.start', a.id);
      expect(audit!.details).toMatchObject({ proctored: true, integrityPolicyVersion: v1.version, clientDevice: 'DESKTOP' });
    });

    it('answers 503 when the exam lock cannot be taken (Redis down)', async () => {
      const broken = await bootApp(testConfig({ REDIS_URL: 'redis://127.0.0.1:6399/1' }));
      try {
        const omar = await enroll(db, { tenantId, userId: users.omar!, byUserId: users.lnd!, courseId: exam.courseId });
        const start = () => request(broken.getHttpServer()).post(`/api/v1/my/enrollments/${omar}/attempts`).set(as('omar')).send({ sessionId: randomUUID() }).expect(503);
        // Without Redis the access-token revocation check fails closed first (runbook section 28)...
        expect((await start()).body.error.code).toBe('AUTH_UNAVAILABLE');
        // ...and, past it, the exam lock refuses to start the exam.
        broken.get(AccessRevocation).assertNotRevoked = async () => {};
        const res = await start();
        expect(res.body.error.code).toBe('EXAM_LOCK_UNAVAILABLE');
        expect(await db.selectFrom('attempts').select('id').where('enrollment_id', '=', omar).execute()).toHaveLength(0);
      } finally {
        await broken.close();
      }
    }, 30_000);
  });

  describe('a clean pass', () => {
    let ravi: { enrollmentId: string; sessionId: string; attempt: LearnerAttempt };
    let submitted: LearnerAttempt;

    it('scores the events at submit and issues the certificate', async () => {
      ravi = await takeExam('ravi', 'right');
      await events('ravi', ravi.attempt.id, ravi.sessionId, [
        { type: 'FOCUS_LOST', at: nowIso(), durationMs: 4000 },
        { type: 'VISIBILITY_HIDDEN', at: nowIso(), durationMs: 3800 },
        { type: 'ANSWER_CHANGED', at: nowIso(), questionKey: ravi.attempt.questions[0]!.key },
      ]).expect(204);
      await heartbeat('ravi', ravi.attempt.id, ravi.sessionId).expect(200);
      submitted = (await submit('ravi', ravi.attempt.id, ravi.sessionId).expect(200)).body;
      expect(submitted).toMatchObject({ status: 'PASSED', passed: true, score: 100, givenBack: false });
      expect(JSON.stringify(submitted)).not.toMatch(INTEGRITY_LEAK);
      const row = await db.selectFrom('attempts').select(['integrity_score', 'integrity_verdict']).where('id', '=', ravi.attempt.id).executeTakeFirstOrThrow();
      expect(row).toEqual({ integrity_score: 100, integrity_verdict: 'CLEAN' });
      const cert = await certificateOf(ravi.enrollmentId);
      expect(cert).toBeTruthy();
      const payload = (await db.selectFrom('certificates').select('payload_json').where('id', '=', cert!.id).executeTakeFirstOrThrow()).payload_json as { evidence: { integrity_verdict: string } };
      expect(payload.evidence.integrity_verdict).toBe('CLEAN');
      const [audit] = await audits('attempt.submit', ravi.attempt.id);
      expect(audit!.details).toMatchObject({ integrityScore: 100, integrityVerdict: 'CLEAN', attemptStatus: 'PASSED' });
    });

    it('ignores events after submission and events for someone else’s attempt', async () => {
      const before = (await eventTypes(ravi.attempt.id)).length;
      await events('ravi', ravi.attempt.id, ravi.sessionId, [{ type: 'FULLSCREEN_EXIT', at: nowIso() }]).expect(204);
      await events('priya', ravi.attempt.id, ravi.sessionId, [{ type: 'FULLSCREEN_EXIT', at: nowIso() }]).expect(204);
      expect(await eventTypes(ravi.attempt.id)).toHaveLength(before);
      await heartbeat('ravi', ravi.attempt.id, ravi.sessionId).expect(409);
    });

    it('keeps clean attempts out of the review queue', async () => {
      expect((await queue('lnd', 'all')).items.map((i) => i.attemptId)).not.toContain(ravi.attempt.id);
      await http().get(`/api/v1/reviews/${ravi.attempt.id}`).set(as('manager.eng')).expect(404);
    });
  });

  describe('a flagged attempt: manager decides, L&D overrides', () => {
    let priya: { enrollmentId: string; sessionId: string; attempt: LearnerAttempt };

    it('holds the result under review, with no certificate, and shows the learner the status only', async () => {
      priya = await takeExam('priya', 'right');
      await events('priya', priya.attempt.id, priya.sessionId, [
        { type: 'FOCUS_LOST', at: nowIso(), durationMs: 50_000 },
        { type: 'PASTE_DETECTED', at: new Date(clock.ms() + 120_000).toISOString(), chars: 180, questionKey: priya.attempt.questions[1]!.key },
      ]).expect(204);
      const res = (await submit('priya', priya.attempt.id, priya.sessionId).expect(200)).body as LearnerAttempt;
      expect(res).toMatchObject({ status: 'NEEDS_REVIEW', score: null, passed: null, result: null, review: null });
      expect(JSON.stringify(res)).not.toMatch(INTEGRITY_LEAK);
      const row = await db.selectFrom('attempts').select(['status', 'integrity_score', 'integrity_verdict', 'passed', 'score']).where('id', '=', priya.attempt.id).executeTakeFirstOrThrow();
      // 50 s away: 10; one paste of 180 characters: 25.
      expect(row).toMatchObject({ status: 'NEEDS_REVIEW', integrity_score: 65, integrity_verdict: 'REVIEW', passed: null });
      expect(await certificateOf(priya.enrollmentId)).toBeUndefined();
      const view = (await http().get(`/api/v1/my/enrollments/${priya.enrollmentId}`).set(as('priya')).expect(200)).body;
      expect(view.status).toBe('IN_PROGRESS');
      expect(view.attempts[0]).toMatchObject({ status: 'NEEDS_REVIEW', score: null, passed: null });
      expect(view.test.lockedReason).toBe('Your last attempt is under review. You can try again once your manager has decided.');
      expect(JSON.stringify(view)).not.toMatch(INTEGRITY_LEAK);
      const again = await start('priya', priya.enrollmentId, randomUUID()).expect(422);
      expect(again.body.error.code).toBe('UNDER_REVIEW');
    });

    it('emails the manager once', async () => {
      await relayBatch(db, [notifier.handleEvent]);
      await notifier.handleEvent((await db.selectFrom('domain_events').selectAll().where('event_type', '=', 'attempt.flagged').where('aggregate_id', '=', priya.attempt.id).executeTakeFirstOrThrow()));
      const emails = await db.selectFrom('email_notifications').select(['user_id', 'template', 'data']).where('dedupe_key', '=', `review-needed:${priya.attempt.id}`).execute();
      expect(emails).toHaveLength(1);
      expect(emails[0]).toMatchObject({ user_id: users.mgrEng, template: 'REVIEW_NEEDED' });
      expect(emails[0]!.data).toMatchObject({ learnerName: 'PRIYA MEHRA DESAI', courseTitle: 'Secure Coding Exam', status: 'NEEDS_REVIEW' });
    });

    it('shows it to the manager, not to another team, L&D only under All, and not to the learner', async () => {
      const mine = await queue('manager.eng');
      const item = mine.items.find((i) => i.attemptId === priya.attempt.id)!;
      expect(item).toMatchObject({ status: 'NEEDS_REVIEW', integrityScore: 65, integrityVerdict: 'REVIEW', overdue: false, noManager: false, canDecide: true, decision: null });
      expect((await http().get('/api/v1/reviews/summary').set(as('manager.eng')).expect(200)).body.waiting).toBeGreaterThanOrEqual(1);

      expect((await queue('manager.sales', 'all')).items.map((i) => i.attemptId)).not.toContain(priya.attempt.id);
      await http().get(`/api/v1/reviews/${priya.attempt.id}`).set(as('manager.sales')).expect(404);
      await decide('manager.sales', priya.attempt.id, { action: 'APPROVE_PASS', note: 'Looks fine to me.' }).expect(404);

      expect((await queue('lnd')).items.map((i) => i.attemptId)).not.toContain(priya.attempt.id);
      const all = (await queue('lnd', 'all')).items.find((i) => i.attemptId === priya.attempt.id)!;
      expect(all).toMatchObject({ canDecide: false, canOverride: false });
      const early = await decide('lnd', priya.attempt.id, { action: 'APPROVE_PASS', note: 'Approving it early.' }).expect(409);
      expect(early.body.error.code).toBe('WAITING_FOR_MANAGER');

      expect((await queue('auditor')).items).toEqual([]);
      await http().get(`/api/v1/reviews/${priya.attempt.id}`).set(as('auditor')).expect(404);
      await http().get('/api/v1/reviews').set(as('priya')).expect(403);
      await decide('auditor', priya.attempt.id, { action: 'NOTE', note: 'Auditors only read.' }).expect(403);
    });

    it('gives the manager the evidence: timeline, summary per rule, chain check and answers', async () => {
      const d = await detail('manager.eng', priya.attempt.id);
      expect(d.chain).toEqual({ intact: true, brokenAt: null });
      expect(d.integrity).toMatchObject({ score: 65, verdict: 'REVIEW' });
      expect(d.integrity!.breakdown).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ rule: 'TAB_AWAY_TOTAL_SECONDS', count: 50, pointsLost: 10 }),
          expect.objectContaining({ rule: 'PASTE_DETECTED', count: 1, pointsLost: 25 }),
        ]),
      );
      expect(d.events.map((e) => e.type)).toEqual(expect.arrayContaining(['attempt.started', 'FOCUS_LOST', 'PASTE_DETECTED', 'attempt.submitted']));
      expect(d.answers).toHaveLength(3);
      expect(d).toMatchObject({ attemptsUsed: 1, allowedAttempts: 2, passMarkReached: true, policy: { version: 1 }, clientDevice: 'DESKTOP' });
      expect(d.allowedActions).toEqual(['APPROVE_PASS', 'CONFIRM_FAIL', 'VOID', 'NOTE']);
    });

    it('needs a note of at least 10 characters, and audits notes', async () => {
      await decide('manager.eng', priya.attempt.id, { action: 'APPROVE_PASS', note: 'ok' }).expect(400);
      const noted = (await decide('manager.eng', priya.attempt.id, { action: 'NOTE', note: 'Asked Priya about the paste.' }).expect(200)).body as ReviewDetail;
      expect(noted).toMatchObject({ status: 'NEEDS_REVIEW', decision: null });
      expect(noted.history).toEqual([expect.objectContaining({ action: 'NOTE', decidedAs: 'MANAGER', note: 'Asked Priya about the paste.' })]);
      expect(await audits('review.note', priya.attempt.id)).toHaveLength(1);
    });

    it('approves the pass: the course is passed and the certificate issued', async () => {
      const d = (await decide('manager.eng', priya.attempt.id, { action: 'APPROVE_PASS', note: 'She pasted her own notes from the reading; fine.' }).expect(200)).body as ReviewDetail;
      expect(d).toMatchObject({ status: 'PASSED', decision: { action: 'APPROVE_PASS', decidedAs: 'MANAGER' }, canDecide: false, canOverride: false });
      expect(d.certificate).toMatchObject({ status: 'VALID' });
      const enrollment = await db.selectFrom('enrollments').select(['status']).where('id', '=', priya.enrollmentId).executeTakeFirstOrThrow();
      expect(enrollment.status).toBe('PASSED');
      const [audit] = await audits('review.decide', priya.attempt.id);
      expect(audit!.details).toMatchObject({ decision: 'APPROVE_PASS', statusBefore: 'NEEDS_REVIEW', statusAfter: 'PASSED', attemptsUsed: 1, allowedAttempts: 2, givenBack: false });
      const payload = (await db.selectFrom('certificates').select('payload_json').where('enrollment_id', '=', priya.enrollmentId).executeTakeFirstOrThrow()).payload_json as {
        evidence: { integrity_verdict: string; attempt_id: string };
      };
      expect(payload.evidence).toMatchObject({ integrity_verdict: 'REVIEW', attempt_id: priya.attempt.id });
      const learner = (await http().get(`/api/v1/my/attempts/${priya.attempt.id}`).set(as('priya')).expect(200)).body as LearnerAttempt;
      expect(learner).toMatchObject({ status: 'PASSED', passed: true, score: 100 });

      const again = await decide('manager.eng', priya.attempt.id, { action: 'CONFIRM_FAIL', note: 'Changed my mind on this.' }).expect(409);
      expect(again.body.error.code).toBe('ALREADY_DECIDED');
      // Decided items are readable by Auditors.
      expect((await queue('auditor', 'decided')).items.map((i) => i.attemptId)).toContain(priya.attempt.id);
      expect((await detail('auditor', priya.attempt.id)).allowedActions).toEqual([]);
    });

    it('lets L&D change the decision: the certificate is revoked and the manager is emailed', async () => {
      // The learner heard about the pass, without a word about the integrity checks.
      const toLearner = () =>
        db.selectFrom('email_notifications').select(['user_id', 'data']).where('dedupe_key', 'like', `review-decided:${priya.attempt.id}:%`).orderBy('created_at').orderBy('id').execute();
      await relayBatch(db, [notifier.handleEvent]);
      expect(await toLearner()).toEqual([
        { user_id: users.priya, data: { learnerName: 'PRIYA MEHRA DESAI', courseTitle: 'Secure Coding Exam', attemptNumber: priya.attempt.attemptNumber, outcome: 'PASSED', canTryAgain: false, changed: false } },
      ]);
      const d = (await decide('lnd', priya.attempt.id, { action: 'CONFIRM_FAIL', note: 'The paste was from a shared answer sheet.' }).expect(200)).body as ReviewDetail;
      expect(d).toMatchObject({ status: 'FAILED', decision: { action: 'CONFIRM_FAIL', decidedAs: 'LND' } });
      expect(d.history.map((h) => h.action)).toEqual(['NOTE', 'APPROVE_PASS', 'CONFIRM_FAIL']);
      expect(d.history[2]!.previousDecisionId).toBe(d.history[1]!.id);
      const cert = await certificateOf(priya.enrollmentId);
      expect(cert).toMatchObject({ revoke_reason: 'Review decision changed' });
      expect(cert!.revoked_at).not.toBeNull();
      const enrollment = await db.selectFrom('enrollments as e').innerJoin('assignments as a', 'a.id', 'e.assignment_id').select(['e.status', 'e.completed_at', 'a.status as assignment']).where('e.id', '=', priya.enrollmentId).executeTakeFirstOrThrow();
      expect(enrollment).toMatchObject({ status: 'IN_PROGRESS', completed_at: null, assignment: 'ACTIVE' });
      const [audit] = await audits('review.override', priya.attempt.id);
      expect(audit!.details).toMatchObject({ decision: 'CONFIRM_FAIL', previousDecision: 'APPROVE_PASS', statusBefore: 'PASSED', statusAfter: 'FAILED', certificateRevoked: cert!.id });
      expect(await audits('certificate.revoke', cert!.id)).toHaveLength(1);

      await relayBatch(db, [notifier.handleEvent]);
      const emails = await db.selectFrom('email_notifications').select(['user_id', 'template', 'data']).where('template', '=', 'REVIEW_OVERRIDDEN').execute();
      expect(emails).toEqual([expect.objectContaining({ user_id: users.mgrEng })]);
      expect(emails[0]!.data).toMatchObject({ previousDecision: 'Approved pass', newDecision: 'Confirmed fail', certificateRevoked: true, decidedByName: 'HELENA BROOKS' });
      const learner = await toLearner();
      expect(learner).toHaveLength(2);
      expect(learner[1]!.data).toMatchObject({ outcome: 'TRY_AGAIN', canTryAgain: true, changed: true });
      expect(JSON.stringify(learner)).not.toMatch(/paste|answer sheet|integrity|void/i);
      // The same event again (at least once delivery) adds nothing.
      const again = await db.selectFrom('domain_events').selectAll().where('event_type', '=', 'review.decided').where('aggregate_id', '=', priya.attempt.id).execute();
      expect(again).toHaveLength(2);
      for (const e of again) await notifier.handleEvent(e);
      expect(await toLearner()).toHaveLength(2);

      const same = await decide('lnd', priya.attempt.id, { action: 'CONFIRM_FAIL', note: 'Still a fail, for the record.' }).expect(409);
      expect(same.body.error.code).toBe('DECISION_UNCHANGED');
    });

    it('issues a new certificate when L&D changes it back to pass; the revoked one stays (TD-47)', async () => {
      const revoked = (await certificateOf(priya.enrollmentId))!;
      const d = (await decide('lnd', priya.attempt.id, { action: 'APPROVE_PASS', note: 'The answer sheet was her own revision notes after all.' }).expect(200))
        .body as ReviewDetail;
      expect(d).toMatchObject({ status: 'PASSED', decision: { action: 'APPROVE_PASS', decidedAs: 'LND' } });
      expect(d.certificate).toMatchObject({ status: 'VALID' });
      expect(d.certificate!.id).not.toBe(revoked.id);

      const certs = await db.selectFrom('certificates').select(['id', 'revoked_at', 'revoke_reason']).where('enrollment_id', '=', priya.enrollmentId).orderBy('issued_at').execute();
      expect(certs).toHaveLength(2);
      expect(certs.find((c) => c.id === revoked.id)).toMatchObject({ revoke_reason: 'Review decision changed' });
      expect(certs.find((c) => c.id !== revoked.id)).toMatchObject({ id: d.certificate!.id, revoked_at: null });
      expect(await audits('certificate.issue', d.certificate!.id)).toHaveLength(1);
      const overrides = await audits('review.override', priya.attempt.id);
      expect(overrides.map((o) => (o.details as { decision: string }).decision).sort()).toEqual(['APPROVE_PASS', 'CONFIRM_FAIL']);
      const enrollment = await db.selectFrom('enrollments').select('status').where('id', '=', priya.enrollmentId).executeTakeFirstOrThrow();
      expect(enrollment.status).toBe('PASSED');

      // The database still allows only one certificate in force per enrollment.
      const current = await db.selectFrom('certificates').selectAll().where('id', '=', d.certificate!.id).executeTakeFirstOrThrow();
      await expect(
        db
          .insertInto('certificates')
          .values({ ...current, payload_json: JSON.stringify(current.payload_json), id: randomUUID(), credential_uuid: randomUUID() })
          .execute(),
      ).rejects.toThrow(/Duplicate entry/);

      // My certificates shows the one in force.
      const mine = (await http().get('/api/v1/my/certificates').set(as('priya')).expect(200)).body as { id: string; status: string }[];
      expect(mine.find((c) => c.id === d.certificate!.id)).toMatchObject({ status: 'VALID' });
    });
  });

  describe('answering too fast and the pass mark', () => {
    let tomas: { enrollmentId: string; sessionId: string; attempt: LearnerAttempt };

    it('flags answers under the 3-second floor', async () => {
      tomas = await takeExam('tomas', 'wrong', { fast: true });
      await submit('tomas', tomas.attempt.id, tomas.sessionId).expect(200);
      const types = await eventTypes(tomas.attempt.id);
      expect(types.filter((t) => t === 'IMPOSSIBLE_LATENCY')).toHaveLength(3);
      // Every question too fast (more than 30%): 60 points.
      const row = await db.selectFrom('attempts').select(['status', 'integrity_score']).where('id', '=', tomas.attempt.id).executeTakeFirstOrThrow();
      expect(row).toEqual({ status: 'NEEDS_REVIEW', integrity_score: 40 });
    });

    it('does not offer Approve pass below the pass mark', async () => {
      const d = await detail('manager.eng', tomas.attempt.id);
      expect(d.passMarkReached).toBe(false);
      expect(d.allowedActions).toEqual(['CONFIRM_FAIL', 'VOID', 'NOTE']);
      const res = await decide('manager.eng', tomas.attempt.id, { action: 'APPROVE_PASS', note: 'Approve it anyway please.' }).expect(422);
      expect(res.body.error.code).toBe('BELOW_PASS_MARK');
    });

    it('shows L&D an item waiting 3 working days, marked overdue, and lets them decide', async () => {
      // Submitted Wednesday 16 December; Monday 21 December is the third working day after it.
      clock.pin('2026-12-21T09:00:00Z');
      const item = (await queue('lnd')).items.find((i) => i.attemptId === tomas.attempt.id)!;
      expect(item).toMatchObject({ overdue: true, workingDaysWaiting: 3, canDecide: true });
      expect((await queue('lnd', 'overdue')).items.map((i) => i.attemptId)).toContain(tomas.attempt.id);
      const d = (await decide('lnd', tomas.attempt.id, { action: 'CONFIRM_FAIL', note: 'Answers came in faster than reading speed.' }).expect(200)).body as ReviewDetail;
      expect(d.decision).toMatchObject({ action: 'CONFIRM_FAIL', decidedAs: 'LND' });
      clock.pin(TEST_NOW);
    });
  });

  describe('a second tab, voiding and giving the attempt back', () => {
    let kiran: { enrollmentId: string; sessionId: string; attempt: LearnerAttempt };

    it('blocks a second tab and records it once', async () => {
      kiran = await takeExam('kiran', 'right');
      const other = randomUUID();
      const blocked = await heartbeat('kiran', kiran.attempt.id, other).expect(409);
      expect(blocked.body.error.code).toBe('DUPLICATE_SESSION');
      await heartbeat('kiran', kiran.attempt.id, other).expect(409);
      await start('kiran', kiran.enrollmentId, other).expect(409);
      await save('kiran', kiran.attempt.id, kiran.attempt.questions[0]!.key, 'a', other).expect(409);
      const missing = await save('kiran', kiran.attempt.id, kiran.attempt.questions[0]!.key, 'a').expect(422);
      expect(missing.body.error.code).toBe('SESSION_REQUIRED');
      expect((await eventTypes(kiran.attempt.id)).filter((t) => t === 'DUPLICATE_SESSION')).toHaveLength(1);
      await heartbeat('kiran', kiran.attempt.id, kiran.sessionId).expect(200);
    });

    it('voids the attempt at submit; it counts as used', async () => {
      const res = (await submit('kiran', kiran.attempt.id, kiran.sessionId).expect(200)).body as LearnerAttempt;
      expect(res).toMatchObject({ status: 'VOIDED', score: null, passed: null, attemptsUsed: 1 });
      expect(await certificateOf(kiran.enrollmentId)).toBeUndefined();
      const item = (await queue('manager.eng')).items.find((i) => i.attemptId === kiran.attempt.id)!;
      expect(item).toMatchObject({ status: 'VOIDED', integrityVerdict: 'INVALID', canDecide: true });
    });

    it('gives the attempt back when voiding with the box ticked, and audits attempts used', async () => {
      await decide('manager.eng', kiran.attempt.id, { action: 'APPROVE_PASS', note: 'nope', giveBack: true }).expect(400);
      const d = (await decide('manager.eng', kiran.attempt.id, { action: 'VOID', note: 'The second tab was a reload on a slow network.', giveBack: true }).expect(200)).body as ReviewDetail;
      expect(d).toMatchObject({ status: 'VOIDED', givenBack: true, attemptsUsed: 0 });
      const [audit] = await audits('review.decide', kiran.attempt.id);
      expect(audit!.details).toMatchObject({ decision: 'VOID', givenBack: true, attemptsUsedBefore: 1, attemptsUsed: 0, allowedAttempts: 2 });
      const view = (await http().get(`/api/v1/my/enrollments/${kiran.enrollmentId}`).set(as('kiran')).expect(200)).body;
      expect(view.test).toMatchObject({ attemptsUsed: 0, lockedReason: null });
      expect(view.attempts[0]).toMatchObject({ status: 'VOIDED', givenBack: true });
      const history = (await http().get(`/api/v1/enrollments/${kiran.enrollmentId}/attempts`).set(as('manager.eng')).expect(200)).body;
      expect(history.attemptsUsed).toBe(0);
    });
  });

  describe('people without a manager and the worker', () => {
    it('sends an attempt of someone without a manager straight to L&D, with no email', async () => {
      const r = await takeExam('manager.sales', 'right');
      await events('manager.sales', r.attempt.id, r.sessionId, [{ type: 'DEVTOOLS_SUSPECTED', at: nowIso(), widthDelta: 400 }]).expect(204);
      await submit('manager.sales', r.attempt.id, r.sessionId).expect(200);
      const item = (await queue('lnd')).items.find((i) => i.attemptId === r.attempt.id)!;
      expect(item).toMatchObject({ noManager: true, overdue: false, canDecide: true, integrityScore: 60 });
      expect((await queue('manager.eng', 'all')).items.map((i) => i.attemptId)).not.toContain(r.attempt.id);
      await relayBatch(db, [notifier.handleEvent]);
      expect(await db.selectFrom('email_notifications').select('id').where('dedupe_key', '=', `review-needed:${r.attempt.id}`).execute()).toHaveLength(0);
    });

    it('scores attempts the worker submits at the deadline', async () => {
      const r = await takeExam('sofia', 'right');
      await events('sofia', r.attempt.id, r.sessionId, [
        { type: 'FULLSCREEN_EXIT', at: nowIso(), durationMs: 1000 },
        { type: 'FULLSCREEN_EXIT', at: nowIso(), durationMs: 1000 },
        { type: 'FULLSCREEN_EXIT', at: nowIso(), durationMs: 1000 },
        { type: 'DEVTOOLS_SUSPECTED', at: nowIso() },
      ]).expect(204);
      await db.updateTable('attempts').set({ deadline_at: new Date(clock.ms() - 10 * 60_000) }).where('id', '=', r.attempt.id).execute();
      const worker = autoSubmitter(db, CertificateIssuer.fromConfig(testConfig()));
      expect(await worker.submitExpired()).toBeGreaterThanOrEqual(1);
      const row = await db.selectFrom('attempts').select(['status', 'integrity_score', 'integrity_verdict']).where('id', '=', r.attempt.id).executeTakeFirstOrThrow();
      // 3 exits: 60; developer tools: 40.
      expect(row).toEqual({ status: 'VOIDED', integrity_score: 0, integrity_verdict: 'INVALID' });
      expect(await eventTypes(r.attempt.id)).toContain('attempt.auto_submitted');
      expect(await certificateOf(r.enrollmentId)).toBeUndefined();
    });

    it('records a change of browser mid-attempt once', async () => {
      const r = await takeExam('omar', 'right');
      const other = { authorization: `Bearer ${tokens.omar}`, 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Firefox/133.0' };
      await http().post(`/api/v1/my/attempts/${r.attempt.id}/heartbeat`).set(other).send({ sessionId: r.sessionId }).expect(200);
      await http().post(`/api/v1/my/attempts/${r.attempt.id}/heartbeat`).set(other).send({ sessionId: r.sessionId }).expect(200);
      const changes = await db.selectFrom('attempt_events').select('payload').where('attempt_id', '=', r.attempt.id).where('event_type', '=', 'IP_UA_CHANGE').execute();
      expect(changes).toHaveLength(1);
      expect(changes[0]!.payload).toMatchObject({ userAgentChanged: true, fromUserAgent: DESKTOP_UA });
    });
  });

  describe('Settings → Exam integrity', () => {
    it('shows version 1 with the defaults to L&D, and nothing to managers', async () => {
      const p = (await http().get('/api/v1/settings/integrity-policy').set(as('lnd')).expect(200)).body as IntegrityPolicyView;
      expect(p).toMatchObject({ version: 1, isDefault: true, rules: DEFAULT_INTEGRITY_RULES });
      await http().get('/api/v1/settings/integrity-policy').set(as('manager.eng')).expect(403);
      await http().put('/api/v1/settings/integrity-policy').set(as('auditor')).send({ rules: DEFAULT_INTEGRITY_RULES }).expect(403);
    });

    it('saves a change as a new version, audited with old and new rules; attempts keep their version', async () => {
      const v1 = (await db.selectFrom('integrity_policies').select('id').where('tenant_id', '=', tenantId).where('version', '=', 1).executeTakeFirstOrThrow()).id;
      const rules = { ...DEFAULT_INTEGRITY_RULES, verdicts: { CLEAN_MIN_SCORE: 85, REVIEW_MIN_SCORE: 50, INVALID_BELOW: 50 } };
      const bad = { ...DEFAULT_INTEGRITY_RULES, verdicts: { CLEAN_MIN_SCORE: 40, REVIEW_MIN_SCORE: 50, INVALID_BELOW: 50 } };
      await http().put('/api/v1/settings/integrity-policy').set(as('lnd')).send({ rules: bad }).expect(400);
      const saved = (await http().put('/api/v1/settings/integrity-policy').set(as('lnd')).send({ rules }).expect(200)).body as IntegrityPolicyView;
      expect(saved).toMatchObject({ version: 2, isDefault: false, createdBy: { fullName: 'HELENA BROOKS' } });
      expect(saved.history.map((h) => h.version)).toEqual([2, 1]);
      const [audit] = await audits('integrity_policy.update', saved.id);
      expect(audit!.details).toMatchObject({ oldVersion: 1, newVersion: 2, oldRules: { verdicts: { CLEAN_MIN_SCORE: 80 } }, newRules: { verdicts: { CLEAN_MIN_SCORE: 85 } } });
      const unchanged = await http().put('/api/v1/settings/integrity-policy').set(as('lnd')).send({ rules }).expect(409);
      expect(unchanged.body.error.code).toBe('POLICY_UNCHANGED');
      // Every attempt so far was started under version 1 and keeps it.
      const versions = await db.selectFrom('attempts').select('integrity_policy_id').where('integrity_policy_id', 'is not', null).execute();
      expect(new Set(versions.map((v) => v.integrity_policy_id))).toEqual(new Set([v1]));
    });

    it('resets to the defaults as a new version', async () => {
      const reset = (await http().post('/api/v1/settings/integrity-policy/reset').set(as('admin')).expect(200)).body as IntegrityPolicyView;
      expect(reset).toMatchObject({ version: 3, isDefault: true, rules: DEFAULT_INTEGRITY_RULES });
      await http().post('/api/v1/settings/integrity-policy/reset').set(as('lnd')).expect(409);
    });
  });
});

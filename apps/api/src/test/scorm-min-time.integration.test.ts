import type { NestExpressApplication } from '@nestjs/platform-express';
import type { CourseDetail, LearnerEnrollment, ReviewDetail, ReviewQueueResponse, ScormCommitResult, ScormLaunch, ScormSettingsView } from '@skillforge/shared';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clock } from '../common/clock';
import type { DB } from '../db/database';
import { starterTemplateDir, starterZip } from '../seed/demo-scorm';
import { bootApp, login, resetDatabase, TEST_FILE_DIR } from './helpers';
import { enroll } from './learning-fixtures';
import { TEST_NOW } from './setup-clock';

const PASS = { 'cmi.completion_status': 'completed', 'cmi.success_status': 'passed', 'cmi.score.scaled': '0.9' };

/** SCORM minimum time for a pass (TD-SC8, ADR-029): fast passes wait in the review queue. */
describe('SCORM minimum pass time', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  let courseId: string;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    app = await bootApp();
    for (const who of ['admin', 'lnd', 'auditor', 'manager.eng', 'ravi', 'priya', 'tomas', 'kiran']) tokens[who] = (await login(app, who)).token;
    const course = (await http().post('/api/v1/courses').set(as('lnd')).send({ title: 'Timed SCORM', moduleType: 'SCORM_2004' }).expect(201)).body as CourseDetail;
    courseId = course.id;
    await http().post(`/api/v1/courses/${courseId}/scorm-package`).set(as('lnd')).attach('file', starterZip(starterTemplateDir()!), 'timed.zip').expect(201);
    await http()
      .put(`/api/v1/courses/${courseId}/draft`)
      .set(as('lnd'))
      .send({ config: {}, estimatedHours: 1, passingScore: 70, maxAttempts: 2, timeLimitMinutes: null, isProctored: false })
      .expect(200);
    await http().post(`/api/v1/courses/${courseId}/publish`).set(as('lnd')).expect(200);
  });
  afterAll(async () => {
    clock.pin(TEST_NOW);
    await app.close();
    await db.destroy();
    await rm(TEST_FILE_DIR, { recursive: true, force: true });
  });

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const audits = (action: string) => db.selectFrom('audit_logs').select(['details', 'resource_id']).where('action', '=', action).execute();
  const later = (minutes: number) => clock.pin(new Date(clock.ms() + minutes * 60_000));

  /** Enrolls the learner, launches an attempt, waits `minutes` on the server clock and reports a pass. */
  async function passAfter(who: string, minutes: number) {
    const enrollmentId = await enroll(db, { tenantId, userId: users[who]!, byUserId: users.lnd!, courseId });
    const res = await http().post(`/api/v1/my/enrollments/${enrollmentId}/scorm/launch`).set(as(who));
    expect(res.status).toBeLessThan(300);
    const launch = res.body as ScormLaunch;
    later(minutes);
    const result = (
      await http().post(`/api/v1/my/scorm-attempts/${launch.attemptId}/commit`).set(as(who)).send({ sessionId: launch.sessionId, kind: 'terminate', values: PASS }).expect(200)
    ).body as ScormCommitResult;
    return { enrollmentId, attemptId: launch.attemptId!, result };
  }
  const finishAudit = async (attemptId: string) => (await audits('scorm.attempt_finish')).find((a) => a.resource_id === attemptId)!.details as Record<string, unknown>;
  const enrollmentStatus = async (id: string) => (await db.selectFrom('enrollments').select('status').where('id', '=', id).executeTakeFirstOrThrow()).status;

  describe('the setting', () => {
    it('defaults to 10 minutes and is read and changed by L&D and Super Admins only', async () => {
      const view = (await http().get('/api/v1/settings/scorm').set(as('lnd')).expect(200)).body as ScormSettingsView;
      expect(view).toEqual({ minPassMinutes: 10, defaultMinPassMinutes: 10 });
      await http().get('/api/v1/settings/scorm').set(as('manager.eng')).expect(403);
      await http().get('/api/v1/settings/scorm').set(as('ravi')).expect(403);
      await http().put('/api/v1/settings/scorm').set(as('auditor')).send({ minPassMinutes: 5 }).expect(403);
      await http().put('/api/v1/settings/scorm').set(as('manager.eng')).send({ minPassMinutes: 5 }).expect(403);
    });

    it('accepts whole minutes from 0 to 240 and audits a change with the old and new value', async () => {
      for (const bad of [-1, 241, 2.5, '10', null]) {
        await http().put('/api/v1/settings/scorm').set(as('lnd')).send({ minPassMinutes: bad }).expect(400);
      }
      await http().put('/api/v1/settings/scorm').set(as('lnd')).send({}).expect(400);
      const saved = (await http().put('/api/v1/settings/scorm').set(as('admin')).send({ minPassMinutes: 240 }).expect(200)).body as ScormSettingsView;
      expect(saved.minPassMinutes).toBe(240);
      const back = (await http().put('/api/v1/settings/scorm').set(as('lnd')).send({ minPassMinutes: 10 }).expect(200)).body as ScormSettingsView;
      expect(back.minPassMinutes).toBe(10);
      const changes = await audits('scorm_settings.update');
      expect(changes.map((a) => a.details)).toEqual([
        { oldMinPassMinutes: 10, newMinPassMinutes: 240 },
        { oldMinPassMinutes: 240, newMinPassMinutes: 10 },
      ]);
      // Saving the same value changes nothing and writes no audit entry.
      await http().put('/api/v1/settings/scorm').set(as('lnd')).send({ minPassMinutes: 10 }).expect(200);
      expect(await audits('scorm_settings.update')).toHaveLength(2);
    });
  });

  describe('a pass under the minimum', () => {
    let held: Awaited<ReturnType<typeof passAfter>>;

    it('does not pass the course: the attempt waits for review with the reason', async () => {
      held = await passAfter('ravi', 3);
      expect(held.result).toMatchObject({ completed: false, attemptClosed: true, held: true, status: 'IN_PROGRESS' });
      const attempt = await db.selectFrom('attempts').select(['status', 'passed', 'review_reason', 'submitted_at', 'score']).where('id', '=', held.attemptId).executeTakeFirstOrThrow();
      expect(attempt).toMatchObject({ status: 'NEEDS_REVIEW', passed: null, review_reason: 'Finished in 3 min, under the company minimum of 10 min' });
      expect(Number(attempt.score)).toBe(90);
      expect(attempt.submitted_at).not.toBeNull();
      expect(await enrollmentStatus(held.enrollmentId)).toBe('IN_PROGRESS');
      expect((await audits('enrollment.completed')).some((a) => a.resource_id === held.enrollmentId)).toBe(false);
      expect(await finishAudit(held.attemptId)).toMatchObject({ passed: false, success: 'passed', serverSeconds: 180, minPassMinutes: 10, heldForReview: true });
      const events = await db.selectFrom('domain_events').select('event_type').where('aggregate_id', '=', held.attemptId).orderBy('id').execute();
      expect(events.map((e) => e.event_type)).toEqual(['attempt.submitted', 'attempt.flagged']);
      // A closed attempt takes no more commits.
      await http().post(`/api/v1/my/scorm-attempts/${held.attemptId}/commit`).set(as('ravi')).send({ sessionId: randomUUID(), kind: 'commit', values: PASS }).expect(409);
    });

    it('tells the learner the result is being checked and blocks a new attempt meanwhile', async () => {
      const view = (await http().get(`/api/v1/my/enrollments/${held.enrollmentId}`).set(as('ravi')).expect(200)).body as LearnerEnrollment;
      expect(view.scorm).toMatchObject({ action: null, underReview: true, attemptsUsed: 1 });
      expect(view.scorm?.lockedReason).toMatch(/^Your result is being checked/);
      expect(view.attempts.at(-1)).toMatchObject({ status: 'NEEDS_REVIEW', score: null, passed: null });
      await http().post(`/api/v1/my/enrollments/${held.enrollmentId}/scorm/launch`).set(as('ravi')).expect(422);
    });

    it('shows the reason in the review queue, and the reviewer approves the pass', async () => {
      const queue = (await http().get('/api/v1/reviews?filter=waiting').set(as('manager.eng')).expect(200)).body as ReviewQueueResponse;
      const item = queue.items.find((i) => i.attemptId === held.attemptId)!;
      expect(item).toMatchObject({ moduleType: 'SCORM_2004', reviewReason: 'Finished in 3 min, under the company minimum of 10 min', integrityScore: null, canDecide: true });
      const detail = (await http().get(`/api/v1/reviews/${held.attemptId}`).set(as('manager.eng')).expect(200)).body as ReviewDetail;
      expect(detail.passMarkReached).toBe(true);
      expect(detail.allowedActions).toEqual(['APPROVE_PASS', 'CONFIRM_FAIL', 'VOID', 'NOTE']);
      expect(detail.events.map((e) => e.type)).toContain('scorm.held_for_review');

      const decided = (await http().post(`/api/v1/reviews/${held.attemptId}/decision`).set(as('manager.eng')).send({ action: 'APPROVE_PASS', note: 'Ravi built this tool; a quick finish is fine.' }).expect(200))
        .body as ReviewDetail;
      expect(decided.status).toBe('PASSED');
      expect(await enrollmentStatus(held.enrollmentId)).toBe('PASSED');
      expect((await audits('enrollment.completed')).some((a) => a.resource_id === held.enrollmentId)).toBe(true);
      const view = (await http().get(`/api/v1/my/enrollments/${held.enrollmentId}`).set(as('ravi')).expect(200)).body as LearnerEnrollment;
      expect(view.scorm).toMatchObject({ action: 'review', underReview: false });
    });

    it('a confirmed fail lets the learner try again while attempts are left', async () => {
      const p = await passAfter('priya', 0);
      expect(p.result.held).toBe(true);
      expect((await db.selectFrom('attempts').select('review_reason').where('id', '=', p.attemptId).executeTakeFirstOrThrow()).review_reason).toBe(
        'Finished in under 1 min, under the company minimum of 10 min',
      );
      await http().post(`/api/v1/reviews/${p.attemptId}/decision`).set(as('manager.eng')).send({ action: 'CONFIRM_FAIL', note: 'Clicked straight through.' }).expect(200);
      expect(await enrollmentStatus(p.enrollmentId)).toBe('IN_PROGRESS');
      const view = (await http().get(`/api/v1/my/enrollments/${p.enrollmentId}`).set(as('priya')).expect(200)).body as LearnerEnrollment;
      expect(view.scorm).toMatchObject({ action: 'start', underReview: false, attemptsUsed: 1 });
    });
  });

  it('a pass at or over the minimum passes at once, with the minimum in the audit', async () => {
    const p = await passAfter('tomas', 11);
    expect(p.result).toMatchObject({ completed: true, attemptClosed: true, held: false, status: 'PASSED' });
    expect(await enrollmentStatus(p.enrollmentId)).toBe('PASSED');
    expect(await finishAudit(p.attemptId)).toMatchObject({ passed: true, minPassMinutes: 10, heldForReview: false });
    expect((await finishAudit(p.attemptId)).serverSeconds).toBeGreaterThanOrEqual(660);
  });

  it('0 turns the check off', async () => {
    await http().put('/api/v1/settings/scorm').set(as('lnd')).send({ minPassMinutes: 0 }).expect(200);
    try {
      const p = await passAfter('kiran', 1);
      expect(p.result).toMatchObject({ completed: true, held: false, status: 'PASSED' });
      expect(await finishAudit(p.attemptId)).toMatchObject({ passed: true, serverSeconds: 60, minPassMinutes: 0, heldForReview: false });
    } finally {
      await http().put('/api/v1/settings/scorm').set(as('lnd')).send({ minPassMinutes: 10 }).expect(200);
    }
  });
});

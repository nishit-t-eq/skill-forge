import type { NestExpressApplication } from '@nestjs/platform-express';
import type { LearnerEnrollment, MyAssignment, ProgressResult } from '@skillforge/shared';
import { rm } from 'node:fs/promises';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { pdf } from './fixtures/files';
import { bootApp, login, resetDatabase, TEST_FILE_DIR } from './helpers';
import { enroll, mcq, publishCourse, type PublishedCourse } from './learning-fixtures';
import { clock } from '../common/clock';

describe('My Learning: course view and viewing progress', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  const tokens: Record<string, string> = {};
  let quiz: PublishedCourse;
  let reading: PublishedCourse;
  let enrollmentId: string;

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    app = await bootApp();
    for (const who of ['lnd', 'ravi', 'priya', 'manager.eng']) tokens[who] = (await login(app, who)).token;
    quiz = await publishCourse(app, tokens.lnd!, {
      title: 'Clean Desk Quiz',
      files: [{ body: pdf(4), name: 'Guide.pdf' }, { body: pdf(1), name: 'Extra.pdf', role: 'SUPPLEMENTAL' }],
      questions: [mcq('Q1'), mcq('Q2')],
      test: { shuffle: true, revealRule: 'AFTER_PASS_OR_LAST', hintsAllowed: false },
    });
    reading = await publishCourse(app, tokens.lnd!, { title: 'Reading Only', files: [{ body: pdf(1), name: 'Policy.pdf', requiredPct: 100 }] });
    enrollmentId = await enroll(db, { tenantId, userId: users.ravi!, byUserId: users.lnd!, courseId: quiz.courseId });
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
    await rm(TEST_FILE_DIR, { recursive: true, force: true });
  });

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const report = (id: string, body: object, who = 'ravi') => http().post(`/api/v1/my/enrollments/${id}/progress`).set(as(who)).send(body);
  /** Moves the last report back in time, standing in for real seconds passing. */
  const rewind = (id: string, assetId: string, seconds: number) =>
    db
      .updateTable('asset_progress')
      .set({ last_report_at: new Date(clock.ms() - seconds * 1000) })
      .where('enrollment_id', '=', id)
      .where('asset_id', '=', assetId)
      .execute();
  const readPage = async (id: string, assetId: string, page: number) => {
    await rewind(id, assetId, 10);
    return (await report(id, { kind: 'PDF', assetId, page }).expect(200)).body as ProgressResult;
  };

  it('shows the course, its files and a locked test, with no answers in the response', async () => {
    const res = await http().get(`/api/v1/my/enrollments/${enrollmentId}`).set(as('ravi')).expect(200);
    const view = res.body as LearnerEnrollment;
    expect(view).toMatchObject({ status: 'NOT_STARTED', progressPct: 0, versionNumber: 1, course: { title: 'Clean Desk Quiz', moduleType: 'ASSET_QUIZ' } });
    expect(view.contentItems.map((i) => [i.name, i.role, i.requiredPct, i.percent, i.pageCount])).toEqual([
      ['Guide.pdf', 'PRIMARY', 90, 0, 4],
      ['Extra.pdf', 'SUPPLEMENTAL', 0, 0, 1],
    ]);
    expect(view.test).toEqual({
      questionCount: 2,
      passingScore: 70,
      timeLimitMinutes: null,
      hintsAllowed: false,
      proctored: false,
      attemptsUsed: 0,
      allowedAttempts: 3,
      lockedReason: 'Finish the main content first: Guide.pdf (0% of 90%).',
      openAttemptId: null,
    });
    expect(JSON.stringify(res.body)).not.toMatch(/isCorrect|explanation|hint"|Because of|Hint for/);
  });

  it('lists the enrollment id in My Learning', async () => {
    const mine = (await http().get('/api/v1/me/assignments').set(as('ravi')).expect(200)).body as MyAssignment[];
    expect(mine.flatMap((a) => a.courses).find((c) => c.courseId === quiz.courseId)?.enrollmentId).toBe(enrollmentId);
  });

  it('hides other people’s enrollments', async () => {
    await http().get(`/api/v1/my/enrollments/${enrollmentId}`).set(as('priya')).expect(404);
    await http().get(`/api/v1/my/enrollments/${enrollmentId}`).set(as('manager.eng')).expect(404);
    await report(enrollmentId, { kind: 'PDF', assetId: quiz.assetIds[0], page: 1 }, 'priya').expect(404);
    await http().get('/api/v1/my/enrollments/not-a-uuid').set(as('ravi')).expect(400);
  });

  it('refuses a file outside the course and a report of the wrong kind', async () => {
    await report(enrollmentId, { kind: 'PDF', assetId: reading.assetIds[0], page: 1 }).expect(404);
    const wrong = await report(enrollmentId, { kind: 'VIDEO', assetId: quiz.assetIds[0], from: 0, to: 10 }).expect(422);
    expect(wrong.body.error.code).toBe('WRONG_PROGRESS_KIND');
    await report(enrollmentId, { kind: 'PDF', assetId: quiz.assetIds[0], page: 0 }).expect(400);
  });

  it('credits only real time: the first report starts the clock and a long gap earns at most 30 seconds', async () => {
    const guide = quiz.assetIds[0]!;
    const first = (await report(enrollmentId, { kind: 'PDF', assetId: guide, page: 1 }).expect(200)).body as ProgressResult;
    expect(first).toMatchObject({ status: 'IN_PROGRESS', progressPct: 0, item: { percent: 0 } });
    // An immediate second report earns only the grace allowance, which is below the page time.
    await report(enrollmentId, { kind: 'PDF', assetId: guide, page: 1 }).expect(200);
    await rewind(enrollmentId, guide, 600);
    const long = (await report(enrollmentId, { kind: 'PDF', assetId: guide, page: 1 }).expect(200)).body as ProgressResult;
    expect(long.item.percent).toBe(25);
    const row = await db.selectFrom('asset_progress').select('units_seen').where('enrollment_id', '=', enrollmentId).where('asset_id', '=', guide).executeTakeFirstOrThrow();
    const seconds = (row.units_seen as { pages: Record<string, number> }).pages['1']!;
    expect(seconds).toBeGreaterThan(30);
    expect(seconds).toBeLessThan(36);
    const started = await db.selectFrom('enrollments').select('started_at').where('id', '=', enrollmentId).executeTakeFirstOrThrow();
    expect(started.started_at).not.toBeNull();
  });

  it('unlocks the test once the main file reaches its required percent', async () => {
    const guide = quiz.assetIds[0]!;
    expect((await readPage(enrollmentId, guide, 2)).testUnlocked).toBe(false);
    expect((await readPage(enrollmentId, guide, 3)).item.percent).toBe(75);
    const done = await readPage(enrollmentId, guide, 4);
    expect(done).toMatchObject({ testUnlocked: true, status: 'IN_PROGRESS', progressPct: 90, item: { percent: 100 } });
    const view = (await http().get(`/api/v1/my/enrollments/${enrollmentId}`).set(as('ravi')).expect(200)).body as LearnerEnrollment;
    expect(view.test!.lockedReason).toBeNull();
    expect((await readPage(enrollmentId, guide, 4)).testUnlocked).toBe(false);
  });

  it('passes a course without a test when its content is done, and completes the assignment', async () => {
    const id = await enroll(db, { tenantId, userId: users.priya!, byUserId: users.lnd!, courseId: reading.courseId });
    const policy = reading.assetIds[0]!;
    await report(id, { kind: 'PDF', assetId: policy, page: 1 }, 'priya').expect(200);
    await rewind(id, policy, 10);
    const res = (await report(id, { kind: 'PDF', assetId: policy, page: 1 }, 'priya').expect(200)).body as ProgressResult;
    expect(res).toMatchObject({ status: 'PASSED', progressPct: 100, testUnlocked: false });
    const e = await db
      .selectFrom('enrollments as e')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .select(['e.completed_at', 'a.status', 'a.id'])
      .where('e.id', '=', id)
      .executeTakeFirstOrThrow();
    expect(e.completed_at).not.toBeNull();
    expect(e.status).toBe('COMPLETED');
    const audits = await db.selectFrom('audit_logs').select(['action', 'resource_id']).where('action', 'in', ['enrollment.completed', 'assignment.completed']).execute();
    expect(audits).toEqual(
      expect.arrayContaining([
        { action: 'enrollment.completed', resource_id: id },
        { action: 'assignment.completed', resource_id: e.id },
      ]),
    );
    // The outbox event that webhooks are sent from (ADR-023).
    const events = await db.selectFrom('domain_events').select('event_type').where('aggregate_id', '=', e.id).where('event_type', '=', 'assignment.completed').execute();
    expect(events).toHaveLength(1);
    // A completed course stays completed; more viewing is still allowed.
    await rewind(id, policy, 10);
    expect(((await report(id, { kind: 'PDF', assetId: policy, page: 1 }, 'priya').expect(200)).body as ProgressResult).status).toBe('PASSED');
  });
});

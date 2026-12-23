import { clock } from '../common/clock';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { CourseDetail, LearnerEnrollment, ScormCommitResult, ScormLaunch } from '@skillforge/shared';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { buildZip } from '../modules/scorm/zip-writer';
import { starterTemplateDir, starterZip } from '../seed/demo-scorm';
import { bootApp, login, resetDatabase, TEST_FILE_DIR, testConfig } from './helpers';
import { enroll } from './learning-fixtures';

/** SCORM player (ADR-026): upload, publish, launch, package files, commits and completion. */
describe('SCORM courses', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  const tokens: Record<string, string> = {};
  const zip = starterZip(starterTemplateDir()!);

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    app = await bootApp();
    for (const who of ['lnd', 'ravi', 'priya', 'manager.eng']) tokens[who] = (await login(app, who)).token;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
    await rm(TEST_FILE_DIR, { recursive: true, force: true });
  });

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const audits = (action: string) => db.selectFrom('audit_logs').select(['details', 'resource_id']).where('action', '=', action).execute();
  const userId = (who: string) => users[who]!;

  let course: CourseDetail;
  let enrollmentId: string;
  let launch: ScormLaunch;

  it('creates a SCORM course with no package and refuses to publish it', async () => {
    course = (await http().post('/api/v1/courses').set(as('lnd')).send({ title: 'Starter SCORM', moduleType: 'SCORM_2004' }).expect(201)).body as CourseDetail;
    expect(course.draft.moduleType).toBe('SCORM_2004');
    const res = await http().post(`/api/v1/courses/${course.id}/publish`).set(as('lnd')).expect(422);
    expect(JSON.stringify(res.body)).toMatch(/Upload a SCORM package/);
  });

  it('refuses a file that is not a usable package, with plain-English reasons, and audits the refusal', async () => {
    const notZip = await http().post(`/api/v1/courses/${course.id}/scorm-package`).set(as('lnd')).attach('file', Buffer.from('%PDF-1.7 hello'), 'course.zip').expect(422);
    expect(notZip.body.error.code).toBe('SCORM_INVALID');
    expect(notZip.body.error.details.problems[0]).toMatch(/ZIP/);

    const noManifest = buildZip([{ name: 'index.html', data: '<p>x</p>' }]);
    const res = await http().post(`/api/v1/courses/${course.id}/scorm-package`).set(as('lnd')).attach('file', noManifest, 'course.zip').expect(422);
    expect(res.body.error.details.problems[0]).toMatch(/no imsmanifest\.xml/);

    const slip = buildZip([{ name: 'imsmanifest.xml', data: '<manifest/>' }, { name: '../evil.html', data: 'x' }]);
    await http().post(`/api/v1/courses/${course.id}/scorm-package`).set(as('lnd')).attach('file', slip, 'course.zip').expect(422);
    expect((await audits('scorm.package_rejected')).length).toBe(3);
  });

  it('only authors can upload', async () => {
    await http().post(`/api/v1/courses/${course.id}/scorm-package`).set(as('ravi')).attach('file', zip, 'course.zip').expect(403);
  });

  it('uploads the starter package, previews it, and publishes', async () => {
    const res = await http().post(`/api/v1/courses/${course.id}/scorm-package`).set(as('lnd')).attach('file', zip, 'git-starter.zip').expect(201);
    const ref = (res.body as CourseDetail).draft.config.scorm!;
    expect(ref).toMatchObject({ fileName: 'git-starter.zip', version: '2004', launchHref: 'index.html' });
    expect(ref.sha256).toMatch(/^[0-9a-f]{64}$/);
    const [audit] = await audits('scorm.package_upload');
    expect(audit!.resource_id).toBe(course.id);

    // The package ZIP is not listed in the file library.
    const lib = await http().get('/api/v1/assets').set(as('lnd')).expect(200);
    expect(JSON.stringify(lib.body)).not.toContain('git-starter.zip');

    const preview = (await http().post(`/api/v1/courses/${course.id}/scorm-preview`).set(as('lnd')).expect(200)).body as ScormLaunch;
    expect(preview.mode).toBe('browse');
    const page = await http().get(preview.launchUrl).expect(200);
    expect(page.text).toContain('API_1484_11');
    await http().post(`/api/v1/courses/${course.id}/scorm-preview`).set(as('ravi')).expect(403);

    await http()
      .put(`/api/v1/courses/${course.id}/draft`)
      .set(as('lnd'))
      .send({ config: {}, estimatedHours: 1, passingScore: 70, maxAttempts: 2, timeLimitMinutes: null, isProctored: false })
      .expect(200);
    await http().post(`/api/v1/courses/${course.id}/publish`).set(as('lnd')).expect(200);
    enrollmentId = await enroll(db, { tenantId, userId: userId('ravi'), byUserId: userId('lnd'), courseId: course.id });
  });

  it('shows the learner a Start action and launches a new attempt', async () => {
    const view = (await http().get(`/api/v1/my/enrollments/${enrollmentId}`).set(as('ravi')).expect(200)).body as LearnerEnrollment;
    expect(view.scorm).toMatchObject({ action: 'start' });
    const res = await http().post(`/api/v1/my/enrollments/${enrollmentId}/scorm/launch`).set(as('ravi'));
    expect(res.status).toBeLessThan(300);
    launch = res.body as ScormLaunch;
    expect(launch.mode).toBe('normal');
    expect(launch.launchUrl).toMatch(/^\/api\/v1\/scorm\/play\/[^/]+\/index\.html$/);
    expect((await audits('scorm.attempt_start')).length).toBe(1);
  });

  it('serves package files with strict headers, the runtime in pages, and 404 for bad links or paths', async () => {
    const page = await http().get(launch.launchUrl).expect(200);
    expect(page.headers['content-security-policy']).toMatch(/sandbox allow-scripts allow-forms;/);
    expect(page.headers['content-security-policy']).not.toMatch(/allow-same-origin/);
    expect(page.headers['x-content-type-options']).toBe('nosniff');
    expect(page.headers['content-type']).toMatch(/text\/html/);
    expect(page.headers['set-cookie']).toBeUndefined();
    // The player posts to the app's own origin from APP_BASE_URL, not to whatever the Host header says.
    expect(page.text).toContain('"parentOrigin":"http://localhost:5173"');
    expect(page.headers['content-security-policy']).toContain('frame-ancestors \'self\' http://localhost:5173');
    const proxied = await http().get(launch.launchUrl).set('host', 'localhost').expect(200);
    expect(proxied.text).toContain('"parentOrigin":"http://localhost:5173"');
    expect(page.text).toContain('"cmi.entry":"ab-initio"');
    expect(page.text.indexOf('API_1484_11')).toBeLessThan(page.text.indexOf('scorm-api-wrapper.js'));

    const base = launch.launchUrl.replace(/index\.html$/, '');
    const css = await http().get(`${base}styles.css`).expect(200);
    expect(css.headers['content-type']).toMatch(/text\/css/);
    const part = await http().get(`${base}styles.css`).set('range', 'bytes=0-9').expect(206);
    expect(part.body.length ?? part.text.length).toBe(10);

    await http().get(`${base}missing.js`).expect(404);
    await http().get(`${base}..%2F..%2Fetc%2Fpasswd`).expect(404);
    await http().get('/api/v1/scorm/play/not-a-token/index.html').expect(404);
    const forged = launch.launchUrl.replace(/play\/[^.]+\.[^.]+\.([^/]+)/, 'play/eyJhbGciOiJIUzI1NiJ9.eyJ4IjoxfQ.$1');
    await http().get(forged).expect(404);
  });

  it('on a site with a non-standard port, the player posts to that port even when the proxy drops it from Host', async () => {
    const onPort = await bootApp(testConfig({ APP_BASE_URL: 'http://localhost:8088' }));
    try {
      const page = await request(onPort.getHttpServer()).get(launch.launchUrl).set('host', 'localhost').expect(200);
      expect(page.text).toContain('"parentOrigin":"http://localhost:8088"');
      expect(page.headers['content-security-policy']).toContain('frame-ancestors \'self\' http://localhost:8088');
    } finally {
      await onPort.close();
    }
  });

  it('refuses a commit from another person with 404', async () => {
    await http()
      .post(`/api/v1/my/scorm-attempts/${launch.attemptId}/commit`)
      .set(as('priya'))
      .send({ sessionId: launch.sessionId, kind: 'commit', values: { 'cmi.location': '2' } })
      .expect(404);
  });

  it('saves progress, refuses read-only values, and resumes where the learner left off', async () => {
    // Reported time is capped at the time the server measured since the attempt started.
    clock.pin(new Date(clock.ms() + 3 * 60_000));
    const res = await http()
      .post(`/api/v1/my/scorm-attempts/${launch.attemptId}/commit`)
      .set(as('ravi'))
      .send({
        sessionId: launch.sessionId,
        kind: 'terminate',
        values: { 'cmi.location': '3', 'cmi.suspend_data': '{"q":3}', 'cmi.exit': 'suspend', 'cmi.progress_measure': '0.4', 'cmi.session_time': 'PT2M', 'cmi.credit': 'no-credit' },
      })
      .expect(200);
    const r = res.body as ScormCommitResult;
    expect(r).toMatchObject({ saved: true, completed: false, attemptClosed: false });
    expect(r.progressPct).toBe(40);

    const view = (await http().get(`/api/v1/my/enrollments/${enrollmentId}`).set(as('ravi')).expect(200)).body as LearnerEnrollment;
    expect(view.scorm).toMatchObject({ action: 'resume' });

    const again = (await http().post(`/api/v1/my/enrollments/${enrollmentId}/scorm/launch`).set(as('ravi'))).body as ScormLaunch;
    expect(again.attemptId).toBe(launch.attemptId);
    const page = await http().get(again.launchUrl).expect(200);
    expect(page.text).toContain('"cmi.entry":"resume"');
    expect(page.text).toContain('"cmi.location":"3"');
    expect(page.text).toContain('"cmi.total_time":"PT0H2M0S"');
    expect(page.text).not.toContain('no-credit');
    launch = again;

    const events = await db.selectFrom('attempt_events').select('event_type').where('attempt_id', '=', launch.attemptId!).execute();
    expect(events.map((e) => e.event_type)).toEqual(expect.arrayContaining(['scorm.started', 'scorm.terminated']));
  });

  it('a link stops working when the learner is no longer active', async () => {
    const fresh = (await http().post(`/api/v1/my/enrollments/${enrollmentId}/scorm/launch`).set(as('ravi'))).body as ScormLaunch;
    await db.updateTable('users').set({ status: 'SUSPENDED' }).where('id', '=', userId('ravi')).execute();
    try {
      await http().get(fresh.launchUrl).expect(404);
    } finally {
      await db.updateTable('users').set({ status: 'ACTIVE' }).where('id', '=', userId('ravi')).execute();
    }
  });

  it('a passing commit completes the course through the normal completion path', async () => {
    // Past the company minimum time for a SCORM pass (10 minutes, ADR-029); faster passes wait for review.
    clock.pin(new Date(clock.ms() + 10 * 60_000));
    const res = await http()
      .post(`/api/v1/my/scorm-attempts/${launch.attemptId}/commit`)
      .set(as('ravi'))
      .send({
        sessionId: launch.sessionId,
        kind: 'commit',
        values: { 'cmi.completion_status': 'completed', 'cmi.success_status': 'passed', 'cmi.score.scaled': '0.8', 'cmi.score.raw': '4', 'cmi.score.max': '5', 'cmi.score.min': '0' },
      })
      .expect(200);
    expect(res.body as ScormCommitResult).toMatchObject({ completed: true, attemptClosed: true, scorePct: 80, status: 'PASSED' });
    const e = await db.selectFrom('enrollments').select(['status', 'progress_pct']).where('id', '=', enrollmentId).executeTakeFirstOrThrow();
    expect(e.status).toBe('PASSED');
    expect((await audits('enrollment.completed')).some((a) => a.resource_id === enrollmentId)).toBe(true);
    expect((await audits('scorm.attempt_finish')).length).toBe(1);

    const view = (await http().get(`/api/v1/my/enrollments/${enrollmentId}`).set(as('ravi')).expect(200)).body as LearnerEnrollment;
    expect(view.scorm).toMatchObject({ action: 'review' });
    const review = (await http().post(`/api/v1/my/enrollments/${enrollmentId}/scorm/launch`).set(as('ravi'))).body as ScormLaunch;
    expect(review.mode).toBe('review');
  });

  it('a failed result closes the attempt, and the last allowed attempt fails the course', async () => {
    const other = await enroll(db, { tenantId, userId: userId('priya'), byUserId: userId('lnd'), courseId: course.id });
    for (let i = 1; i <= 2; i++) {
      const l = (await http().post(`/api/v1/my/enrollments/${other}/scorm/launch`).set(as('priya'))).body as ScormLaunch;
      expect(l.mode).toBe('normal');
      const r = (
        await http()
          .post(`/api/v1/my/scorm-attempts/${l.attemptId}/commit`)
          .set(as('priya'))
          .send({ sessionId: l.sessionId, kind: 'terminate', values: { 'cmi.completion_status': 'completed', 'cmi.success_status': 'failed', 'cmi.score.scaled': '0.4' } })
          .expect(200)
      ).body as ScormCommitResult;
      expect(r).toMatchObject({ completed: false, attemptClosed: true });
      // A closed attempt takes no more commits.
      await http()
        .post(`/api/v1/my/scorm-attempts/${l.attemptId}/commit`)
        .set(as('priya'))
        .send({ sessionId: randomUUID(), kind: 'commit', values: { 'cmi.location': '1' } })
        .expect(409);
    }
    const e = await db.selectFrom('enrollments').select('status').where('id', '=', other).executeTakeFirstOrThrow();
    expect(e.status).toBe('FAILED');
    const view = (await http().get(`/api/v1/my/enrollments/${other}`).set(as('priya')).expect(200)).body as LearnerEnrollment;
    expect(view.scorm?.action).toBe('review');
    expect(view.scorm?.lockedReason ?? '').toMatch(/No attempts left/);
  });
});

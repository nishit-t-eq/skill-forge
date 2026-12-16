import type { NestExpressApplication } from '@nestjs/platform-express';
import type { CourseDetail, CourseListItem, CourseVersionDetail, CourseVersionItem } from '@skillforge/shared';
import { rm } from 'node:fs/promises';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { pdf } from './fixtures/files';
import { bootApp, login, resetDatabase, TEST_FILE_DIR } from './helpers';

describe('courses, drafts and published versions', () => {
  let app: NestExpressApplication;
  let db: DB;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    ({ db } = await resetDatabase());
    app = await bootApp();
    for (const who of ['lnd', 'manager.eng']) tokens[who] = (await login(app, who)).token;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
    await rm(TEST_FILE_DIR, { recursive: true, force: true });
  });

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const settings = (over: object = {}) => ({
    config: { contentItems: [] as object[] },
    estimatedHours: 2,
    passingScore: 70,
    maxAttempts: 3,
    timeLimitMinutes: null,
    isProctored: false,
    ...over,
  });
  const auditActions = async (courseId: string) =>
    (await db.selectFrom('audit_logs').select('action').where('resource_id', '=', courseId).orderBy('id').execute()).map((r) => r.action);

  let course: CourseDetail;
  let fileId: string;

  it('lists the seeded courses as published with no pending changes', async () => {
    const res = await http().get('/api/v1/courses').set(as('lnd')).expect(200);
    const list = res.body as CourseListItem[];
    expect(list.length).toBeGreaterThanOrEqual(8);
    expect(list.every((c) => c.currentVersion === 1 && !c.hasUnpublishedChanges)).toBe(true);
  });

  it('keeps managers out of Content Studio', async () => {
    await http().get('/api/v1/courses').set(as('manager.eng')).expect(403);
    await http().post('/api/v1/courses').set(as('manager.eng')).send({ title: 'Nope', moduleType: 'ASSET_QUIZ' }).expect(403);
  });

  it('creates a course with an empty draft', async () => {
    const res = await http().post('/api/v1/courses').set(as('lnd')).send({ title: 'Docker Basics', moduleType: 'ASSET_QUIZ', category: 'Engineering' }).expect(201);
    course = res.body;
    expect(course).toMatchObject({ title: 'Docker Basics', currentVersion: null, hasUnpublishedChanges: true, activeAssignments: 0 });
    expect(course.draft).toMatchObject({ moduleType: 'ASSET_QUIZ', estimatedHours: null, maxAttempts: 3, config: { contentItems: [] } });
  });

  it('explains every reason a draft cannot be published', async () => {
    const res = await http().post(`/api/v1/courses/${course.id}/publish`).set(as('lnd')).expect(422);
    expect(res.body.error.code).toBe('PUBLISH_BLOCKED');
    expect(res.body.error.details.problems.map((p: { field: string }) => p.field).sort()).toEqual(['content', 'estimatedHours']);
  });

  it('refuses files that are not in the library', async () => {
    const res = await http()
      .put(`/api/v1/courses/${course.id}/draft`)
      .set(as('lnd'))
      .send(settings({ config: { contentItems: [{ assetId: '01900000-0000-7000-8000-000000000000', role: 'PRIMARY', requiredPct: 100 }] } }))
      .expect(422);
    expect(res.body.error.code).toBe('UNKNOWN_FILE');
  });

  it('blocks proctored courses until the Exam Runner ships, then publishes version 1', async () => {
    fileId = (await http().post('/api/v1/assets').set(as('lnd')).attach('file', pdf(4), 'Docker intro.pdf').expect(201)).body.asset.id;
    const items = [{ assetId: fileId, role: 'PRIMARY', requiredPct: 100 }];
    await http().put(`/api/v1/courses/${course.id}/draft`).set(as('lnd')).send(settings({ config: { contentItems: items }, isProctored: true })).expect(200);
    const blocked = await http().post(`/api/v1/courses/${course.id}/publish`).set(as('lnd')).expect(422);
    expect(blocked.body.error.details.problems).toEqual([expect.objectContaining({ field: 'isProctored' })]);

    const saved = await http().put(`/api/v1/courses/${course.id}/draft`).set(as('lnd')).send(settings({ config: { contentItems: items } })).expect(200);
    expect(saved.body.assets).toEqual([expect.objectContaining({ id: fileId, name: 'Docker intro.pdf', kind: 'PDF', pageCount: 4 })]);

    const published = (await http().post(`/api/v1/courses/${course.id}/publish`).set(as('lnd')).expect(200)).body as CourseDetail;
    expect(published.hasUnpublishedChanges).toBe(false);
    expect(published.currentVersion).toMatchObject({
      versionNumber: 1,
      estimatedHours: 2,
      changeSummary: [{ field: 'initial', label: 'First published version' }],
      publishedBy: { fullName: 'HELENA BROOKS' },
    });
    const linked = await db.selectFrom('course_version_assets').selectAll().where('course_version_id', '=', published.currentVersion!.id).execute();
    expect(linked.map((l) => l.asset_id)).toEqual([fileId]);

    await http().post(`/api/v1/courses/${course.id}/publish`).set(as('lnd')).expect(409);
    await http().delete(`/api/v1/assets/${fileId}`).set(as('lnd')).expect(409);
  });

  it('publishes version 2 with a change summary and keeps version 1 unchanged', async () => {
    const items = [{ assetId: fileId, role: 'PRIMARY', requiredPct: 80 }];
    const draft = await http()
      .put(`/api/v1/courses/${course.id}/draft`)
      .set(as('lnd'))
      .send(settings({ config: { contentItems: items }, estimatedHours: 3, maxAttempts: null }))
      .expect(200);
    expect(draft.body.hasUnpublishedChanges).toBe(true);
    const v2 = (await http().post(`/api/v1/courses/${course.id}/publish`).set(as('lnd')).expect(200)).body as CourseDetail;
    expect(v2.currentVersion!.versionNumber).toBe(2);
    expect(v2.currentVersion!.changeSummary).toEqual([
      { field: 'estimatedHours', label: 'Estimated hours', before: 2, after: 3 },
      { field: 'maxAttempts', label: 'Allowed attempts', before: 3, after: 'Unlimited' },
      { field: 'content', label: 'File settings changed: Docker intro.pdf', before: 'Main, 100% required', after: 'Main, 80% required' },
    ]);

    const versions = (await http().get(`/api/v1/courses/${course.id}/versions`).set(as('lnd')).expect(200)).body as CourseVersionItem[];
    expect(versions.map((v) => v.versionNumber)).toEqual([2, 1]);
    const v1 = (await http().get(`/api/v1/courses/${course.id}/versions/1`).set(as('lnd')).expect(200)).body as CourseVersionDetail;
    expect(v1).toMatchObject({ maxAttempts: 3, estimatedHours: 2, config: { contentItems: [{ requiredPct: 100 }] } });
    await http().get(`/api/v1/courses/${course.id}/versions/9`).set(as('lnd')).expect(404);
  });

  it('discards draft changes back to the current version', async () => {
    await http().put(`/api/v1/courses/${course.id}/draft`).set(as('lnd')).send(settings({ estimatedHours: 6 })).expect(200);
    const back = (await http().post(`/api/v1/courses/${course.id}/draft/discard`).set(as('lnd')).expect(200)).body as CourseDetail;
    expect(back.draft).toMatchObject({ estimatedHours: 3, maxAttempts: null });
    expect(back.hasUnpublishedChanges).toBe(false);
  });

  it('updates details and records every step in the audit log', async () => {
    const res = await http()
      .put(`/api/v1/courses/${course.id}`)
      .set(as('lnd'))
      .send({ title: 'Docker Basics for Developers', category: 'Engineering', description: 'Images and containers.', skillTags: ['docker'] })
      .expect(200);
    expect(res.body).toMatchObject({ title: 'Docker Basics for Developers', skillTags: ['docker'] });
    expect(await auditActions(course.id)).toEqual([
      'course.create',
      'course.draft_save',
      'course.draft_save',
      'course.publish',
      'course.draft_save',
      'course.publish',
      'course.draft_save',
      'course.draft_discard',
      'course.update',
    ]);
    const publishAudit = await db
      .selectFrom('audit_logs')
      .select('details')
      .where('resource_id', '=', course.id)
      .where('action', '=', 'course.publish')
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow();
    expect(publishAudit.details).toMatchObject({ versionNumber: 2 });
  });

  it('does not publish Practice Tests before questions exist', async () => {
    const pt = (await http().post('/api/v1/courses').set(as('lnd')).send({ title: 'Kubernetes Drill', moduleType: 'PRACTICE_TEST' }).expect(201)).body as CourseDetail;
    expect(pt.draft.maxAttempts).toBeNull();
    await http().put(`/api/v1/courses/${pt.id}/draft`).set(as('lnd')).send(settings({ maxAttempts: null })).expect(200);
    const res = await http().post(`/api/v1/courses/${pt.id}/publish`).set(as('lnd')).expect(422);
    expect(res.body.error.details.problems[0].message).toMatch(/Practice Tests can be published once questions/);
  });

  it('deletes unused courses but not ones in active assignments', async () => {
    const inUse = await db
      .selectFrom('enrollments as e')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .select('e.course_id')
      .where('a.status', '=', 'ACTIVE')
      .executeTakeFirstOrThrow();
    const blocked = await http().delete(`/api/v1/courses/${inUse.course_id}`).set(as('lnd')).expect(409);
    expect(blocked.body.error.code).toBe('COURSE_IN_USE');

    await http().delete(`/api/v1/courses/${course.id}`).set(as('lnd')).expect(204);
    await http().get(`/api/v1/courses/${course.id}`).set(as('lnd')).expect(404);
    const list = (await http().get('/api/v1/courses').set(as('lnd')).expect(200)).body as CourseListItem[];
    expect(list.some((c) => c.id === course.id)).toBe(false);
  });
});

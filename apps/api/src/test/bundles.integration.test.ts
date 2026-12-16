import type { NestExpressApplication } from '@nestjs/platform-express';
import type { BundleDetail, BundleSummary, CourseListItem } from '@skillforge/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { bootApp, login, resetDatabase } from './helpers';

describe('bundle builder', () => {
  let app: NestExpressApplication;
  let db: DB;
  const tokens: Record<string, string> = {};
  let courses: CourseListItem[];

  beforeAll(async () => {
    ({ db } = await resetDatabase());
    app = await bootApp();
    for (const who of ['lnd', 'manager.eng']) tokens[who] = (await login(app, who)).token;
    courses = (await request(app.getHttpServer()).get('/api/v1/courses').set('authorization', `Bearer ${tokens.lnd}`).expect(200)).body;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const course = (title: string) => courses.find((c) => c.title === title)!;
  let bundle: BundleDetail;

  it('lists bundles with required and optional hours and active assignments', async () => {
    const list = (await http().get('/api/v1/bundles').set(as('manager.eng')).expect(200)).body as BundleSummary[];
    expect(list).toHaveLength(4);
    for (const b of list) {
      const required = b.courses.filter((c) => c.isRequired).reduce((n, c) => n + (c.estimatedHours ?? 0), 0);
      expect(b.requiredHours).toBe(required);
      expect(b.coursesMissingHours).toBe(0);
    }
    expect(list.some((b) => b.activeAssignments > 0)).toBe(true);
  });

  it('creates a bundle from published courses in the chosen order', async () => {
    const res = await http()
      .post('/api/v1/bundles')
      .set(as('lnd'))
      .send({
        title: 'DEVOPS-STARTER',
        description: 'First steps.',
        targetStack: 'Engineering',
        items: [
          { courseId: course('Security Awareness').id, isRequired: true },
          { courseId: course('Git Fundamentals').id, isRequired: true },
          { courseId: course('CRM Scenarios').id, isRequired: false },
        ],
      })
      .expect(201);
    bundle = res.body;
    expect(bundle.items.map((i) => i.title)).toEqual(['Security Awareness', 'Git Fundamentals', 'CRM Scenarios']);
    expect(bundle).toMatchObject({ requiredHours: 4.5, optionalHours: 2, activeAssignments: 0 });
  });

  it('refuses courses that are not published', async () => {
    const draft = (await http().post('/api/v1/courses').set(as('lnd')).send({ title: 'Unpublished Course', moduleType: 'ASSET_QUIZ' }).expect(201)).body;
    const res = await http()
      .put(`/api/v1/bundles/${bundle.id}`)
      .set(as('lnd'))
      .send({ title: 'DEVOPS-STARTER', description: null, targetStack: null, items: [{ courseId: draft.id, isRequired: true }] })
      .expect(422);
    expect(res.body.error.code).toBe('COURSE_NOT_PUBLISHED');
    await http()
      .post('/api/v1/bundles')
      .set(as('lnd'))
      .send({ title: 'TWICE', description: null, targetStack: null, items: [{ courseId: course('Git Fundamentals').id, isRequired: true }, { courseId: course('Git Fundamentals').id, isRequired: false }] })
      .expect(400);
  });

  it('reorders and edits a bundle and audits before and after', async () => {
    const res = await http()
      .put(`/api/v1/bundles/${bundle.id}`)
      .set(as('lnd'))
      .send({
        title: 'DEVOPS-STARTER',
        description: null,
        targetStack: 'Engineering',
        items: [
          { courseId: course('Git Fundamentals').id, isRequired: true },
          { courseId: course('Security Awareness').id, isRequired: false },
        ],
      })
      .expect(200);
    expect(res.body.items.map((i: { title: string }) => i.title)).toEqual(['Git Fundamentals', 'Security Awareness']);
    expect(res.body).toMatchObject({ requiredHours: 3, optionalHours: 1.5 });
    const audit = await db.selectFrom('audit_logs').select('details').where('action', '=', 'bundle.update').executeTakeFirstOrThrow();
    expect((audit.details as { before: { items: unknown[] } }).before.items).toHaveLength(3);
  });

  it('keeps managers to reading', async () => {
    await http().get(`/api/v1/bundles/${bundle.id}`).set(as('manager.eng')).expect(200);
    await http().post('/api/v1/bundles').set(as('manager.eng')).send({ title: 'NOPE', description: null, targetStack: null, items: [] }).expect(403);
    await http().delete(`/api/v1/bundles/${bundle.id}`).set(as('manager.eng')).expect(403);
  });

  it('deletes unused bundles but not ones with active assignments', async () => {
    const inUse = (await http().get('/api/v1/bundles').set(as('lnd')).expect(200)).body.find((b: BundleSummary) => b.activeAssignments > 0);
    expect((await http().delete(`/api/v1/bundles/${inUse.id}`).set(as('lnd')).expect(409)).body.error.code).toBe('BUNDLE_IN_USE');
    await http().delete(`/api/v1/bundles/${bundle.id}`).set(as('lnd')).expect(204);
    await http().get(`/api/v1/bundles/${bundle.id}`).set(as('lnd')).expect(404);
  });
});

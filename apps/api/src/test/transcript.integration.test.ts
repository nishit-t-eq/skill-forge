import type { NestExpressApplication } from '@nestjs/platform-express';
import type { LearnerAttempt } from '@skillforge/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { pdf as pdfFile } from './fixtures/files';
import { bootApp, login, resetDatabase } from './helpers';
import { enroll, mcq, publishCourse, type PublishedCourse } from './learning-fixtures';
import { binary, readPdf } from './read-pdf';

describe('training transcript PDF (spec 10.3)', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  let quiz: PublishedCourse;
  let course: (title: string, certificate: boolean) => Promise<PublishedCourse>;
  const tokens: Record<string, string> = {};

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const get = (who: string, path: string) => http().get(`/api/v1/${path}`).set(as(who)).buffer(true).parse(binary);
  const lines = async (who: string, path: string) => readPdf((await get(who, path).expect(200)).body as Buffer).text.split('\n');
  const exports = () => db.selectFrom('audit_logs').select(['actor_id', 'details']).where('action', '=', 'report.export').where('resource_id', '=', 'transcript').orderBy('id').execute();
  const assignmentOf = async (enrollmentId: string) => (await db.selectFrom('enrollments').select('assignment_id').where('id', '=', enrollmentId).executeTakeFirstOrThrow()).assignment_id;
  const answer = async (who: string, enrollmentId: string, option: string) => {
    const a = (await http().post(`/api/v1/my/enrollments/${enrollmentId}/attempts`).set(as(who)).expect(201)).body as LearnerAttempt;
    for (const q of a.questions) await http().put(`/api/v1/my/attempts/${a.id}/answers/${q.key}`).set(as(who)).send({ optionIds: [option] }).expect(200);
    await http().post(`/api/v1/my/attempts/${a.id}/submit`).set(as(who)).expect(200);
    return a.id;
  };

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    app = await bootApp();
    for (const who of ['admin', 'lnd', 'auditor', 'manager.eng', 'manager.sales', 'ravi', 'priya', 'nina']) tokens[who] = (await login(app, who)).token;
    course = (title, certificate) =>
      publishCourse(app, tokens.lnd!, {
        title,
        files: [{ body: pdfFile(1), name: 'Safety.pdf', role: 'SUPPLEMENTAL' }],
        questions: [mcq('Lock your screen')],
        test: { shuffle: false, revealRule: 'NEVER', hintsAllowed: false },
        passingScore: 50,
        certificate: certificate ? { enabled: true, validMonths: null } : null,
      });
    quiz = await course('कार्यस्थल सुरक्षा Quiz', true);
    // Only the courses made here, so every line can be checked.
    await db.deleteFrom('certificates').execute();
    await db.updateTable('assignments').set({ deleted_at: new Date() }).execute();
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('shows courses, status, company dates, score, hours and the certificate number', async () => {
    const e = await enroll(db, { tenantId, userId: users.ravi!, byUserId: users.mgrEng!, courseId: quiz.courseId });
    await answer('ravi', e, 'a');
    // 20:00 UTC is already the next day in India.
    await db.updateTable('enrollments').set({ started_at: new Date('2026-12-14T20:00:00Z'), completed_at: new Date('2026-12-15T20:00:00Z') }).where('id', '=', e).execute();
    const cert = await db.selectFrom('certificates').select('credential_uuid').where('enrollment_id', '=', e).executeTakeFirstOrThrow();

    const res = await get('ravi', 'my/transcript/pdf').expect(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="training-transcript-ravi-kumar-shah-\d{4}-\d\d-\d\d\.pdf"$/);
    expect(res.headers['cache-control']).toBe('private, no-store');
    const pdf = readPdf(res.body as Buffer);
    const text = pdf.text.split('\n');
    expect(text).toEqual(expect.arrayContaining(['Training transcript', 'RAVI KUMAR SHAH', 'E101', '1 of 1, 1h of training', 'Courses passed', 'कार्यस्थल सुरक्षा ', 'Quiz', 'Passed', '15 Dec 2026', '16 Dec 2026', '31 Dec 2026', '100%', '1h', 'Page 1 of 1']));
    expect(pdf.text.replace(/\n/g, '')).toContain(cert.credential_uuid);
    expect(pdf.text).toContain('Asia/Kolkata');
    expect(pdf.text).not.toContain('Marked complete by L&D');
    expect((res.body as Buffer).length).toBeLessThan(60_000);
  });

  it('says when L&D marked a course complete by hand', async () => {
    const e = await enroll(db, { tenantId, userId: users.nina!, byUserId: users.mgrEng!, courseId: quiz.courseId });
    await http().post(`/api/v1/assignments/${await assignmentOf(e)}/complete`).set(as('lnd')).send({ note: 'Classroom training' }).expect(200);
    const text = await lines('nina', 'my/transcript/pdf');
    expect(text).toEqual(expect.arrayContaining(['Passed', 'Marked complete by L&D']));
    // The reason L&D wrote is not part of the transcript.
    expect(text.join(' ')).not.toContain('Classroom');
  });

  it('keeps passed courses of a cancelled assignment and drops the unfinished ones', async () => {
    const other = await course('Never Finished Quiz', false);
    const open = await enroll(db, { tenantId, userId: users.ravi!, byUserId: users.mgrEng!, courseId: other.courseId });
    expect(await lines('ravi', 'my/transcript/pdf')).toEqual(expect.arrayContaining(['Courses not passed yet', 'Never Finished Quiz', 'Not started']));
    await db.updateTable('assignments').set({ status: 'CANCELLED' }).where('assignee_id', '=', users.ravi!).execute();
    const after = await lines('ravi', 'my/transcript/pdf');
    expect(after).toContain('कार्यस्थल सुरक्षा ');
    expect(after).not.toContain('Never Finished Quiz');
    await db.updateTable('assignments').set({ status: 'ACTIVE' }).where('assignee_id', '=', users.ravi!).execute();
    await db.deleteFrom('enrollments').where('id', '=', open).execute();
  });

  it('never shows a score that is still waiting for review', async () => {
    const e = await enroll(db, { tenantId, userId: users.priya!, byUserId: users.mgrEng!, courseId: quiz.courseId });
    const attempt = await answer('priya', e, 'a');
    await db.deleteFrom('certificates').where('enrollment_id', '=', e).execute();
    await db.updateTable('attempts').set({ status: 'NEEDS_REVIEW', passed: null, score: 87 }).where('id', '=', attempt).execute();
    await db.updateTable('enrollments').set({ status: 'IN_PROGRESS', completed_at: null }).where('id', '=', e).execute();
    for (const [who, path] of [['priya', 'my/transcript/pdf'], ['manager.eng', `people/${users.priya}/transcript/pdf`]] as const) {
      const text = await lines(who, path);
      expect(text).toContain('In progress');
      expect(text).not.toContain('87%');
    }
  });

  describe('who may download whose', () => {
    const status = async (who: string, person: string) => (await get(who, `people/${users[person]}/transcript/pdf`)).status;

    it('L&D Admins, Super Admins and Auditors: everyone', async () => {
      for (const who of ['lnd', 'admin', 'auditor']) for (const person of ['ravi', 'sofia', 'mgrEng']) expect(await status(who, person), `${who} → ${person}`).toBe(200);
    });

    it('managers: their direct reports, nobody else', async () => {
      expect(await status('manager.eng', 'ravi')).toBe(200);
      expect(await status('manager.eng', 'sofia')).toBe(404);
      expect(await status('manager.eng', 'lnd')).toBe(404);
      expect(await status('manager.sales', 'ravi')).toBe(404);
    });

    it('employees: only their own', async () => {
      expect(await status('ravi', 'priya')).toBe(403);
      expect(await status('ravi', 'ravi')).toBe(403);
      await get('ravi', 'my/transcript/pdf').expect(200);
    });

    it('nobody without signing in, and unknown people are not found', async () => {
      await http().get('/api/v1/my/transcript/pdf').expect(401);
      await http().get(`/api/v1/people/${users.ravi}/transcript/pdf`).expect(401);
      await get('lnd', 'people/0190a000-0000-7000-8000-000000000001/transcript/pdf').expect(404);
      await get('lnd', 'people/not-an-id/transcript/pdf').expect(400);
    });
  });

  it('audits each download like the other exports, and nothing for a refused one', async () => {
    const before = (await exports()).length;
    await get('manager.sales', `people/${users.ravi}/transcript/pdf`).expect(404);
    expect(await exports()).toHaveLength(before);
    await get('auditor', `people/${users.ravi}/transcript/pdf`).expect(200);
    await get('ravi', 'my/transcript/pdf').expect(200);
    const added = (await exports()).slice(before);
    expect(added.map((a) => a.actor_id)).toEqual([users.auditor, users.ravi]);
    for (const a of added) expect(a.details).toEqual({ report: 'transcript', title: 'Training transcript', format: 'pdf', filters: { personId: users.ravi, person: 'RAVI KUMAR SHAH' }, rowCount: 1 });
  });
});

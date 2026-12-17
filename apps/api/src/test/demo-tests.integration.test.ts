import type { NestExpressApplication } from '@nestjs/platform-express';
import type { LearnerAttempt, MyAssignment } from '@skillforge/shared';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pdfPageCount } from '../modules/content/storage/file-sniff';
import { makeDemoPdf, SECURITY_HANDBOOK } from '../seed/demo-tests';
import { bootApp, login, resetDatabase } from './helpers';

describe('demo quiz and practice test (seed)', () => {
  let app: NestExpressApplication;
  const tokens: Record<string, string> = {};
  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });

  beforeAll(async () => {
    await resetDatabase();
    app = await bootApp();
    for (const who of ['lnd', 'omar', 'sofia']) tokens[who] = (await login(app, who)).token;
  });
  afterAll(async () => {
    await app.close();
  });

  const enrollmentFor = async (who: string, title: string) => {
    const mine = (await http().get('/api/v1/me/assignments').set(as(who)).expect(200)).body as MyAssignment[];
    const course = mine.flatMap((a) => a.courses).find((c) => c.title === title);
    expect(course?.enrollmentId).toBeTruthy();
    return course!.enrollmentId!;
  };

  it('fills the question bank with 18 questions', async () => {
    const res = await http().get('/api/v1/questions').set(as('lnd')).expect(200);
    const items = res.body as { tags: string[] }[];
    expect(items.filter((q) => q.tags.includes('security'))).toHaveLength(8);
    expect(items.filter((q) => q.tags.includes('crm'))).toHaveLength(10);
  });

  it('draws five of the eight security questions for each quiz attempt', async () => {
    const enrollmentId = await enrollmentFor('omar', 'Security Awareness');
    const attempt = (await http().post(`/api/v1/my/enrollments/${enrollmentId}/attempts`).set(as('omar')).expect(201)).body as LearnerAttempt;
    expect(attempt.questions).toHaveLength(5);
    const view = (await http().get(`/api/v1/my/enrollments/${enrollmentId}`).set(as('omar')).expect(200)).body;
    expect(view.test).toMatchObject({ allowedAttempts: 3, attemptsUsed: 1 });
    expect(attempt.questions.every((q) => q.hint === undefined)).toBe(true);
  });

  it('gives the CRM practice test all ten questions, with hints and no attempt limit', async () => {
    const enrollmentId = await enrollmentFor('sofia', 'CRM Scenarios');
    const view = (await http().get(`/api/v1/my/enrollments/${enrollmentId}`).set(as('sofia')).expect(200)).body;
    expect(view.test).toMatchObject({ allowedAttempts: null, hintsAllowed: true, questionCount: 10 });
    const attempt = (await http().post(`/api/v1/my/enrollments/${enrollmentId}/attempts`).set(as('sofia')).expect(201)).body as LearnerAttempt;
    expect(attempt.questions).toHaveLength(10);
    expect(attempt.questions.every((q) => typeof q.hint === 'string')).toBe(true);
  });

  it('writes a handbook PDF with one page per section', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-demo-pdf-'));
    try {
      const file = join(dir, 'handbook.pdf');
      await writeFile(file, makeDemoPdf(SECURITY_HANDBOOK));
      expect(await pdfPageCount(file)).toBe(SECURITY_HANDBOOK.length);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

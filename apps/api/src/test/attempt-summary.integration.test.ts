import type { NestExpressApplication } from '@nestjs/platform-express';
import type { LearnerAttempt } from '@skillforge/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { seedIntegrityDemo } from '../seed/demo-integrity';
import { seedWrittenDemo } from '../seed/demo-written';
import { bootApp, login, resetDatabase } from './helpers';
import { enroll } from './learning-fixtures';
import { binary, readPdf } from './read-pdf';

/** Words only reviewers may read. */
const REVIEWER_ONLY = /Integrity|Points lost|Pass mark|Decisions and notes|Wi-Fi|Recorded history/;

describe('attempt summary PDF (spec 10.3)', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  let courseId: string;
  let attempts: Record<string, string>;
  const tokens: Record<string, string> = {};

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const get = (who: string, path: string) => http().get(`/api/v1/${path}`).set(as(who)).buffer(true).parse(binary);
  const mine = async (who: string, id: string) => readPdf((await get(who, `my/attempts/${id}/pdf`).expect(200)).body as Buffer).text;
  const review = async (who: string, id: string) => readPdf((await get(who, `reviews/${id}/pdf`).expect(200)).body as Buffer).text;
  const audits = () => db.selectFrom('audit_logs').select(['actor_id', 'details']).where('action', '=', 'report.export').where('resource_id', '=', 'attempt-summary').orderBy('id').execute();
  /** Every prompt, option and explanation of the test behind an attempt. */
  const secrets = async (id: string) => {
    const row = await db.selectFrom('attempts as t').innerJoin('course_versions as v', 'v.id', 't.course_version_id').select('v.config').where('t.id', '=', id).executeTakeFirstOrThrow();
    const test = (row.config as unknown as { test: { questions: { prompt: string; explanation: string | null; options: { text: string }[]; written?: { modelAnswer: string | null } }[] } }).test;
    return test.questions.flatMap((q) => [q.prompt, q.explanation, q.written?.modelAnswer, ...q.options.map((o) => o.text)]).filter((s): s is string => !!s && s.length > 3);
  };
  const expectNoAnswers = async (text: string, id: string) => {
    const flat = text.replace(/\s+/g, ' ');
    const list = await secrets(id);
    expect(list.length).toBeGreaterThan(0);
    for (const s of list) expect(flat).not.toContain(s.replace(/\s+/g, ' '));
  };

  beforeAll(async () => {
    const seeded = await resetDatabase();
    ({ db, users, tenantId } = seeded);
    ({ attempts, courseId } = await seedIntegrityDemo(db, seeded));
    await seedWrittenDemo(db, seeded);
    app = await bootApp();
    for (const who of ['admin', 'lnd', 'auditor', 'manager.eng', 'manager.sales', 'ravi', 'tomas', 'kiran', 'liam', 'nina', 'sofia']) tokens[who] = (await login(app, who)).token;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  describe('the learner’s own', () => {
    it('gives the result, never the answers, even when the screen reveals them', async () => {
      const id = attempts.ravi!;
      const screen = (await http().get(`/api/v1/my/attempts/${id}`).set(as('ravi')).expect(200)).body as LearnerAttempt;
      // The screen shows the correct answers after a pass; the PDF still does not.
      expect(screen.review).not.toBeNull();
      const res = await get('ravi', `my/attempts/${id}/pdf`).expect(200);
      expect(res.headers['content-type']).toBe('application/pdf');
      expect(res.headers['content-disposition']).toBe('attachment; filename="attempt-summary-ravi-kumar-shah-data-protection-exam-1.pdf"');
      expect(res.headers['cache-control']).toBe('private, no-store');
      const pdf = readPdf(res.body as Buffer);
      expect(pdf.pages).toBe(1);
      expect(pdf.text.split('\n')).toEqual(
        expect.arrayContaining(['Attempt summary', 'RAVI KUMAR SHAH', 'Data Protection Exam, version 1', 'Number 1', '15 Dec 2026, 15:30', 'Passed', `${screen.score}%`, `${screen.result!.pointsEarned} of ${screen.result!.pointsPossible}`]),
      );
      expect(pdf.text).not.toMatch(REVIEWER_ONLY);
      await expectNoAnswers(pdf.text, id);
    });

    it('says only "Under review" or "Voided" while the screen hides the result', async () => {
      for (const [who, result] of [['tomas', 'Under review'], ['kiran', 'Voided']] as const) {
        const text = await mine(who, attempts[who]!);
        expect(text.split('\n')).toContain(result);
        expect(text).not.toMatch(/%|Score|Points/);
        expect(text).not.toMatch(REVIEWER_ONLY);
        await expectNoAnswers(text, attempts[who]!);
      }
    });

    it('shows the grade and feedback of written work once graded, and nothing before', async () => {
      const of = async (user: string, status: string) =>
        (
          await db
            .selectFrom('attempts as t')
            .innerJoin('enrollments as e', 'e.id', 't.enrollment_id')
            .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
            .select('t.id')
            .where('a.assignee_id', '=', users[user]!)
            .where('t.status', '=', status as never)
            .orderBy('t.submitted_at', 'desc')
            .executeTakeFirstOrThrow()
        ).id;
      const waiting = await mine('sofia', await of('sofia', 'GRADING'));
      expect(waiting).toContain('Handed in, waiting to be graded');
      expect(waiting).not.toMatch(/%|Score|Feedback/);
      const returned = await mine('nina', await of('nina', 'FAILED'));
      expect(returned.split('\n')).toEqual(expect.arrayContaining(['Returned for changes', 'Feedback']));
      expect(returned.replace(/\s+/g, ' ')).toContain('Please say which data classes we use');

      // The grader's version of waiting work has no draft points and no model answer either.
      const grader = await review('manager.sales', await of('sofia', 'GRADING'));
      expect(grader).toContain('Waiting to be graded');
      expect(grader).not.toMatch(/Graded on|Draft/i);
      await expectNoAnswers(grader, await of('sofia', 'GRADING'));
    });

    it('is refused until the attempt is handed in, and for anyone else', async () => {
      const e = await enroll(db, { tenantId, userId: users.ravi!, byUserId: users.lnd!, courseId });
      const before = (await audits()).length;
      const open = (await http().post(`/api/v1/my/enrollments/${e}/attempts`).set(as('ravi')).send({ sessionId: '6f1d2c3b-4a5e-4f60-8a71-92b3c4d5e6f7' }).expect(201)).body as LearnerAttempt;
      const res = await http().get(`/api/v1/my/attempts/${open.id}/pdf`).set(as('ravi')).expect(409);
      expect(res.body.error.code).toBe('ATTEMPT_NOT_FINISHED');
      await get('tomas', `my/attempts/${attempts.ravi}/pdf`).expect(404);
      await get('manager.eng', `my/attempts/${attempts.ravi}/pdf`).expect(404);
      await get('auditor', `my/attempts/${attempts.ravi}/pdf`).expect(403);
      await http().get(`/api/v1/my/attempts/${attempts.ravi}/pdf`).expect(401);
      expect(await audits()).toHaveLength(before);
    });
  });

  describe('the reviewer’s', () => {
    it('adds the integrity check and the decisions, still without answers', async () => {
      const id = attempts.liam!;
      const text = await review('manager.sales', id);
      expect(text.split('\n')).toEqual(expect.arrayContaining(['LIAM OCONNOR', 'Passed', 'Pass mark', '80%', 'Integrity', 'Complete and unchanged', 'What was recorded', 'Points lost', 'Decisions and notes']));
      expect(text.replace(/\s+/g, ' ')).toContain('Liam said the Wi-Fi dropped twice. Answers match his work.');
      expect(text).toContain('Approved pass: DANIELA CRUZ as manager, 15 Dec 2026, 14:40');
      await expectNoAnswers(text, id);
      expect(await review('manager.eng', attempts.tomas!)).toContain('No decision yet.');
    });

    it('follows the access rules of the review screen for every role', async () => {
      const roles = ['admin', 'lnd', 'auditor', 'manager.eng', 'manager.sales', 'ravi', 'liam'];
      const seen: Record<string, number[]> = {};
      for (const who of roles) {
        seen[who] = [];
        for (const id of [attempts.tomas!, attempts.liam!, attempts.ravi!]) {
          const screen = (await http().get(`/api/v1/reviews/${id}`).set(as(who))).status;
          const pdf = (await get(who, `reviews/${id}/pdf`)).status;
          expect(pdf, `${who} ${id}`).toBe(screen);
          seen[who]!.push(pdf);
        }
      }
      // Undecided (Tomas), decided (Liam), never flagged (Ravi).
      expect(seen['manager.eng']!.slice(0, 2)).toEqual([200, 404]);
      expect(seen['manager.sales']!.slice(0, 2)).toEqual([404, 200]);
      expect(seen.auditor!.slice(0, 2)).toEqual([404, 200]);
      expect(seen.lnd!.slice(0, 2)).toEqual([200, 200]);
      expect(seen.admin!.slice(0, 2)).toEqual([200, 200]);
      expect(seen.ravi).toEqual([403, 403, 403]);
      expect(seen.liam).toEqual([403, 403, 403]);
      await http().get(`/api/v1/reviews/${attempts.liam}/pdf`).expect(401);
    });
  });

  it('audits each download with whose attempt it was, and no result', async () => {
    const before = (await audits()).length;
    await review('auditor', attempts.liam!);
    await mine('liam', attempts.liam!);
    const added = (await audits()).slice(before);
    expect(added.map((a) => a.actor_id)).toEqual([users.auditor, users.liam]);
    for (const a of added) expect(a.details).toEqual({ report: 'attempt-summary', title: 'Attempt summary', format: 'pdf', filters: { attemptId: attempts.liam, personId: users.liam, person: 'LIAM OCONNOR' }, rowCount: 1 });
  });
});

import type { NestExpressApplication } from '@nestjs/platform-express';
import type { CourseDetail, LearnerAttempt, LearnerEnrollment, QuestionItem, ReviewDetail, ReviewQueueResponse } from '@skillforge/shared';
import { rm } from 'node:fs/promises';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clock } from '../common/clock';
import type { DB } from '../db/database';
import { EmailNotifier } from '../modules/notifications/email-notifier';
import { docx, pdf, png, zip } from './fixtures/files';
import { bootApp, login, resetDatabase, TEST_FILE_DIR } from './helpers';
import { enroll, publishCourse, type PublishedCourse } from './learning-fixtures';
import { TEST_NOW } from './setup-clock';

const written = (prompt: string, items: { key: string; label: string; maxPoints: number; keywords: string[] }[], minWords = 3) => ({
  type: 'WRITTEN',
  prompt,
  options: [],
  explanation: null,
  hint: null,
  points: items.reduce((s, i) => s + i.maxPoints, 0),
  difficulty: 'MEDIUM',
  tags: ['writing'],
  written: { modelAnswer: `Model answer for ${prompt}`, answerSize: 'LONG', minWords, items },
});

/** Anything a learner must never see of a rubric (ADR-025). */
const RUBRIC_LEAK = /Model answer|secretword|draftPoints|keywords/;

describe('written answers, Descriptive Exam and Homework (ADR-025)', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  const tokens: Record<string, string> = {};
  let exam: PublishedCourse;

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    app = await bootApp();
    for (const who of ['lnd', 'auditor', 'manager.eng', 'manager.sales', 'ravi', 'priya', 'tomas', 'nina', 'omar']) tokens[who] = (await login(app, who)).token;
    exam = await publishCourse(app, tokens.lnd!, {
      title: 'Writing Exam',
      moduleType: 'DESCRIPTIVE_EXAM',
      questions: [
        written('Explain the first rule', [
          { key: 'a', label: 'Names the rule', maxPoints: 2, keywords: ['secretword'] },
          { key: 'b', label: 'Clear writing', maxPoints: 2, keywords: [] },
        ]),
      ],
      test: { shuffle: false, revealRule: 'NEVER', hintsAllowed: false },
      passingScore: 70,
      maxAttempts: 2,
      timeLimitMinutes: 30,
      certificate: { enabled: true, validMonths: null },
      isProctored: false,
    });
  });
  afterAll(async () => {
    clock.pin(TEST_NOW);
    await app.close();
    await db.destroy();
    await rm(TEST_FILE_DIR, { recursive: true, force: true });
  });

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const start = (who: string, enrollmentId: string) => http().post(`/api/v1/my/enrollments/${enrollmentId}/attempts`).set(as(who)).send({});
  const saveText = (who: string, attemptId: string, key: string, text: string) => http().put(`/api/v1/my/attempts/${attemptId}/answers/${key}`).set(as(who)).send({ text });
  const submit = (who: string, attemptId: string) => http().post(`/api/v1/my/attempts/${attemptId}/submit`).set(as(who));
  const queue = async (who: string, filter: string) => (await http().get(`/api/v1/reviews?filter=${filter}`).set(as(who)).expect(200)).body as ReviewQueueResponse;
  const detail = async (who: string, attemptId: string) => (await http().get(`/api/v1/reviews/${attemptId}`).set(as(who)).expect(200)).body as ReviewDetail;
  const emails = () => new EmailNotifier(db, { enabled: true, appBaseUrl: 'http://localhost:5173', maxPerMinute: 20, secrets: [] }, { send: async () => undefined });
  const grade = (who: string, attemptId: string, body: Record<string, unknown>) => http().post(`/api/v1/reviews/${attemptId}/grade`).set(as(who)).send(body);
  const audits = (action: string, resourceId: string) => db.selectFrom('audit_logs').select(['details']).where('action', '=', action).where('resource_id', '=', resourceId).execute();
  const key = () => exam.questions[0]!.id;

  describe('question bank', () => {
    it('stores a written answer question with its rubric, and checks the points', async () => {
      const q = exam.questions[0] as QuestionItem;
      expect(q.type).toBe('WRITTEN');
      expect(q.written?.items.map((i) => i.key)).toEqual(['a', 'b']);
      expect(q.points).toBe(4);
      const bad = written('Points off', [{ key: 'a', label: 'X', maxPoints: 2, keywords: [] }]);
      await http().post('/api/v1/questions').set(as('lnd')).send({ ...bad, points: 3 }).expect(400);
      const list = (await http().get('/api/v1/questions?type=WRITTEN').set(as('lnd')).expect(200)).body as QuestionItem[];
      expect(list.some((x) => x.id === q.id)).toBe(true);
    });

    it('keeps written answers out of Quizzes and choice questions out of Descriptive Exams', async () => {
      const quiz = (await http().post('/api/v1/courses').set(as('lnd')).send({ title: 'Mixed quiz', moduleType: 'ASSET_QUIZ' }).expect(201)).body as CourseDetail;
      await http()
        .put(`/api/v1/courses/${quiz.id}/draft`)
        .set(as('lnd'))
        .send({ config: { contentItems: [], test: { selection: { mode: 'FIXED', questionIds: [key()] }, shuffle: false, revealRule: 'NEVER', hintsAllowed: false } }, estimatedHours: 1, passingScore: 50, maxAttempts: 3, timeLimitMinutes: null, isProctored: false })
        .expect(200);
      const res = await http().post(`/api/v1/courses/${quiz.id}/publish`).set(as('lnd')).expect(422);
      expect(JSON.stringify(res.body)).toContain('Written answer questions can be used in a Descriptive Exam only');
    });
  });

  describe('Descriptive Exam', () => {
    it('starts with the spec defaults: proctored, 70% pass mark, 3 attempts, 30 minutes', async () => {
      const c = (await http().post('/api/v1/courses').set(as('lnd')).send({ title: 'New written exam', moduleType: 'DESCRIPTIVE_EXAM' }).expect(201)).body as CourseDetail;
      expect(c.draft).toMatchObject({ isProctored: true, passingScore: 70, maxAttempts: 3, timeLimitMinutes: 30 });
    });

    let ravi: string;
    let attemptId: string;
    it('takes the exam: text boxes without the model answer or keywords, saved as you type', async () => {
      ravi = await enroll(db, { tenantId, userId: users.ravi!, byUserId: users.lnd!, courseId: exam.courseId });
      const a = (await start('ravi', ravi).expect(201)).body as LearnerAttempt;
      attemptId = a.id;
      expect(a.questions[0]).toMatchObject({ type: 'WRITTEN', options: [], answerSize: 'LONG', minWords: 3 });
      expect(JSON.stringify(a)).not.toMatch(RUBRIC_LEAK);
      await saveText('ravi', a.id, key(), 'The SecretWord rule matters here.').expect(200);
      await http().put(`/api/v1/my/attempts/${a.id}/answers/${key()}`).set(as('ravi')).send({ optionIds: ['a'] }).expect(422);
      await saveText('ravi', a.id, key(), 'x'.repeat(20_001)).expect(400);
    });

    it('hands in: waiting to be graded, draft points stored, status only for the learner, email to the manager', async () => {
      const a = (await submit('ravi', attemptId).expect(200)).body as LearnerAttempt;
      expect(a).toMatchObject({ status: 'GRADING', score: null, passed: null, grading: null });
      const drafts = await db.selectFrom('attempt_rubric_scores').select(['item_key', 'draft_points', 'final_points']).where('attempt_id', '=', attemptId).orderBy('item_key').execute();
      expect(drafts.map((d) => [d.item_key, Number(d.draft_points), d.final_points])).toEqual([
        ['a', 2, null],
        ['b', 2, null],
      ]);
      const view = (await http().get(`/api/v1/my/enrollments/${ravi}`).set(as('ravi')).expect(200)).body as LearnerEnrollment;
      expect(view.test?.lockedReason).toContain('waiting to be graded');
      expect(JSON.stringify(view)).not.toMatch(RUBRIC_LEAK);
      const event = await db.selectFrom('domain_events').selectAll().where('aggregate_id', '=', attemptId).where('event_type', '=', 'attempt.grading').executeTakeFirstOrThrow();
      await emails().handleEvent(event as never);
      await emails().handleEvent(event as never);
      const mails = await db.selectFrom('email_notifications').select(['template', 'user_id']).where('template', '=', 'GRADING_NEEDED').execute();
      expect(mails).toEqual([{ template: 'GRADING_NEEDED', user_id: users.mgrEng }]);
    });

    it('shows in the manager’s "To grade" list, not yet for L&D, and not for another team', async () => {
      expect((await queue('manager.eng', 'grade')).items.map((i) => i.attemptId)).toEqual([attemptId]);
      expect((await queue('manager.eng', 'waiting')).items[0]).toMatchObject({ attemptId, toGrade: true, moduleType: 'DESCRIPTIVE_EXAM' });
      expect((await queue('lnd', 'grade')).items).toHaveLength(0);
      await http().get(`/api/v1/reviews/${attemptId}`).set(as('manager.sales')).expect(404);
      await grade('manager.sales', attemptId, { items: [{ questionKey: key(), itemKey: 'a', points: 1 }], feedback: 'Not my team at all.' }).expect(404);
    });

    it('gives graders the answer, model answer, keywords and draft points; decisions go through grading', async () => {
      const d = await detail('manager.eng', attemptId);
      expect(d.grading).toMatchObject({ kind: 'DESCRIPTIVE_EXAM', pointsPossible: 4, canGrade: true, canReturn: false, integrityDecisionNeeded: false });
      expect(d.grading!.questions[0]).toMatchObject({ answer: 'The SecretWord rule matters here.', wordCount: 5, modelAnswer: 'Model answer for Explain the first rule' });
      expect(d.grading!.questions[0]!.items[0]).toMatchObject({ keywords: ['secretword'], draftPoints: 2, finalPoints: null });
      expect(d.allowedActions).toEqual(['NOTE']);
      const res = await http().post(`/api/v1/reviews/${attemptId}/decision`).set(as('manager.eng')).send({ action: 'CONFIRM_FAIL', note: 'Trying the old way.' }).expect(409);
      expect(res.body.error.code).toBe('USE_GRADING');
    });

    it('hides answers from a manager who is still taking the same course, and lets L&D grade at once', async () => {
      const mine = await enroll(db, { tenantId, userId: users.mgrEng!, byUserId: users.lnd!, courseId: exam.courseId });
      try {
        const d = await detail('manager.eng', attemptId);
        expect(d.grading).toBeNull();
        expect(d.answers).toEqual([]);
        expect(d.blockedReason).toContain('also taking this course');
        const leak = JSON.stringify(d).match(RUBRIC_LEAK);
        expect(leak?.[0] ?? null).toBeNull();
        const k = key();
        const body = { items: [{ questionKey: k, itemKey: 'a', points: 2 }, { questionKey: k, itemKey: 'b', points: 2 }], feedback: 'Good start, more detail.' };
        expect((await grade('manager.eng', attemptId, body).expect(409)).body.error.code).toBe('WAITING_FOR_MANAGER');
        expect((await detail('lnd', attemptId)).grading).toMatchObject({ canGrade: true });
      } finally {
        const row = await db.selectFrom('enrollments').select('assignment_id').where('id', '=', mine).executeTakeFirstOrThrow();
        await db.deleteFrom('enrollments').where('id', '=', mine).execute();
        await db.deleteFrom('assignments').where('id', '=', row.assignment_id).execute();
      }
    });

    it('refuses incomplete or too high points', async () => {
      const k = key();
      expect((await grade('manager.eng', attemptId, { items: [{ questionKey: k, itemKey: 'a', points: 2 }], feedback: 'Good start, more detail.' }).expect(422)).body.error.code).toBe('GRADE_INCOMPLETE');
      const high = await grade('manager.eng', attemptId, { items: [{ questionKey: k, itemKey: 'a', points: 2.5 }, { questionKey: k, itemKey: 'b', points: 2 }], feedback: 'Good start, more detail.' }).expect(422);
      expect(high.body.error.code).toBe('POINTS_TOO_HIGH');
      await grade('manager.eng', attemptId, { items: [{ questionKey: k, itemKey: 'a', points: 2 }, { questionKey: k, itemKey: 'b', points: 2 }], feedback: 'Good start, more detail.', integrity: 'ACCEPT' }).expect(422);
    });

    it('finalizes: PASSED from the total, certificate, audit with attempts, learner sees points and feedback only', async () => {
      const k = key();
      const d = (await grade('manager.eng', attemptId, { items: [{ questionKey: k, itemKey: 'a', points: 2 }, { questionKey: k, itemKey: 'b', points: 1.5 }], feedback: 'Clear and correct. Well done.' }).expect(200)).body as ReviewDetail;
      expect(d.status).toBe('PASSED');
      expect(d.decision).toMatchObject({ action: 'GRADE', decidedAs: 'MANAGER' });
      const enrollment = await db.selectFrom('enrollments').select('status').where('id', '=', ravi).executeTakeFirstOrThrow();
      expect(enrollment.status).toBe('PASSED');
      const cert = await db.selectFrom('certificates').select(['revoked_at']).where('enrollment_id', '=', ravi).executeTakeFirstOrThrow();
      expect(cert.revoked_at).toBeNull();
      const [audit] = await audits('review.grade', attemptId);
      expect(audit!.details).toMatchObject({ score: 87.5, pointsEarned: 3.5, pointsPossible: 4, statusAfter: 'PASSED', attemptsUsed: 1, allowedAttempts: 2 });
      const mine = (await http().get(`/api/v1/my/attempts/${attemptId}`).set(as('ravi')).expect(200)).body as LearnerAttempt;
      expect(mine.grading).toEqual({
        items: [
          { questionKey: k, itemKey: 'a', label: 'Names the rule', maxPoints: 2, points: 2 },
          { questionKey: k, itemKey: 'b', label: 'Clear writing', maxPoints: 2, points: 1.5 },
        ],
        pointsEarned: 3.5,
        pointsPossible: 4,
        feedback: 'Clear and correct. Well done.',
        resultNote: null,
      });
      expect(mine.score).toBe(87.5);
      expect(JSON.stringify(mine)).not.toMatch(RUBRIC_LEAK);
    });

    it('only L&D can change a grade; a fail revokes the certificate', async () => {
      const k = key();
      const low = { items: [{ questionKey: k, itemKey: 'a', points: 0 }, { questionKey: k, itemKey: 'b', points: 1 }], feedback: 'The rule is not named, so this fails.' };
      expect((await grade('manager.eng', attemptId, low).expect(409)).body.error.code).toBe('ALREADY_DECIDED');
      const d = (await grade('lnd', attemptId, low).expect(200)).body as ReviewDetail;
      expect(d.status).toBe('FAILED');
      expect(d.history.filter((h) => h.action === 'GRADE')).toHaveLength(2);
      const cert = await db.selectFrom('certificates').select(['revoked_at']).where('enrollment_id', '=', ravi).executeTakeFirstOrThrow();
      expect(cert.revoked_at).not.toBeNull();
      const [audit] = await audits('review.grade_override', attemptId);
      expect(audit!.details).toMatchObject({ previousDecision: 'GRADE', statusBefore: 'PASSED', statusAfter: 'FAILED' });
      // Both decisions are announced; the email goes out for the newest one only.
      expect(await db.selectFrom('domain_events').select('id').where('event_type', '=', 'review.decided').where('aggregate_id', '=', attemptId).execute()).toHaveLength(2);
    });

    it('settles an integrity flag in the same step as the grade', async () => {
      const priya = await enroll(db, { tenantId, userId: users.priya!, byUserId: users.lnd!, courseId: exam.courseId });
      const a = (await start('priya', priya).expect(201)).body as LearnerAttempt;
      await saveText('priya', a.id, key(), 'secretword and a fine answer').expect(200);
      await submit('priya', a.id).expect(200);
      // As if the proctoring checks had flagged it for review.
      await db.updateTable('attempts').set({ integrity_verdict: 'REVIEW', integrity_score: 60 }).where('id', '=', a.id).execute();
      expect((await detail('manager.eng', a.id)).grading!.integrityDecisionNeeded).toBe(true);
      const items = [
        { questionKey: key(), itemKey: 'a', points: 2 },
        { questionKey: key(), itemKey: 'b', points: 2 },
      ];
      const missing = await grade('manager.eng', a.id, { items, feedback: 'Good answer overall here.' }).expect(422);
      expect(missing.body.error.code).toBe('INTEGRITY_DECISION_REQUIRED');
      const d = (await grade('manager.eng', a.id, { items, feedback: 'Copied text, so voided.', integrity: 'VOID', giveBack: true }).expect(200)).body as ReviewDetail;
      expect(d).toMatchObject({ status: 'VOIDED', givenBack: true });
      expect(await db.selectFrom('review_decisions').select('action').where('attempt_id', '=', a.id).execute()).toEqual([{ action: 'GRADE' }]);
    });
  });

  describe('Homework', () => {
    let course: string;
    let omar: string;
    let first: string;
    let fileId: string;
    const hw = (items: unknown[]) => ({
      config: {
        contentItems: [],
        test: null,
        homework: { instructions: 'Write a short reflection.', starterAssetIds: [], written: { modelAnswer: 'A secretword answer.', answerSize: 'LONG', minWords: 2, items } },
      },
      estimatedHours: 1,
      passingScore: 50,
      maxAttempts: 3,
      timeLimitMinutes: 20,
      isProctored: true,
    });

    it('authors homework: never proctored, no time limit, needs a rubric to publish', async () => {
      const c = (await http().post('/api/v1/courses').set(as('lnd')).send({ title: 'Reflection homework', moduleType: 'HOMEWORK_HELPER' }).expect(201)).body as CourseDetail;
      course = c.id;
      expect(c.draft).toMatchObject({ isProctored: false, passingScore: 70, maxAttempts: 3, timeLimitMinutes: null });
      await http().put(`/api/v1/courses/${course}/draft`).set(as('lnd')).send(hw([])).expect(200);
      const blocked = await http().post(`/api/v1/courses/${course}/publish`).set(as('lnd')).expect(422);
      expect(JSON.stringify(blocked.body)).toContain('Add at least one rubric item');
      const saved = (await http().put(`/api/v1/courses/${course}/draft`).set(as('lnd')).send(hw([{ key: 'r', label: 'Reflects', maxPoints: 4, keywords: ['secretword'] }])).expect(200)).body as CourseDetail;
      expect(saved.draft).toMatchObject({ isProctored: false, timeLimitMinutes: null });
      await http().post(`/api/v1/courses/${course}/publish`).set(as('lnd')).expect(200);
    });

    it('hands in text and files: listed types only, checked by content, at most 5, never in the library', async () => {
      omar = await enroll(db, { tenantId, userId: users.omar!, byUserId: users.lnd!, courseId: course });
      const view = (await http().get(`/api/v1/my/enrollments/${omar}`).set(as('omar')).expect(200)).body as LearnerEnrollment;
      expect(view.homework).toEqual({ instructions: 'Write a short reflection.', starterFiles: [], rubric: [{ label: 'Reflects', maxPoints: 4 }], minWords: 2 });
      const a = (await start('omar', omar).expect(201)).body as LearnerAttempt;
      first = a.id;
      expect(a.deadlineAt).toBeNull();
      expect((await submit('omar', first).expect(422)).body.error.code).toBe('EMPTY_HAND_IN');
      const up = (name: string, body: Buffer) => http().post(`/api/v1/my/attempts/${first}/files`).set(as('omar')).attach('file', body, name);
      fileId = (await up('notes.pdf', pdf(1)).expect(201)).body.id;
      await up('plan.docx', docx()).expect(201);
      await up('sheet.xlsx', zip({ '[Content_Types].xml': '<Types/>', 'xl/workbook.xml': '<w/>' })).expect(201);
      const csv = (await up('data.csv', Buffer.from('a,b\n1,2\n')).expect(201)).body;
      expect(csv.kind).toBe('CSV');
      await up('picture.png', png()).expect(201);
      expect((await up('extra.txt', Buffer.from('hello')).expect(409)).body.error.code).toBe('TOO_MANY_FILES');
      await http().delete(`/api/v1/my/attempts/${first}/files/${csv.id}`).set(as('omar')).expect(204);
      expect((await up('binary.txt', Buffer.from([0, 1, 2, 3])).expect(422)).body.error.code).toBe('UNSUPPORTED_FILE');
      const library = (await http().get('/api/v1/assets').set(as('lnd')).expect(200)).body as { id: string }[];
      expect(library.some((f) => f.id === fileId)).toBe(false);
      await http().get(`/api/v1/assets/${fileId}/file`).set(as('lnd')).expect(404);
      const dl = await http().get(`/api/v1/my/attempts/${first}/files/${fileId}`).set(as('omar')).expect(200);
      expect(dl.headers['content-disposition']).toMatch(/^attachment/);
      expect(dl.headers['content-type']).toBe('application/octet-stream');
      await saveText('omar', first, 'homework', 'My secretword reflection text').expect(200);
      const handed = (await submit('omar', first).expect(200)).body as LearnerAttempt;
      expect(handed.status).toBe('GRADING');
      expect(handed.files).toHaveLength(4);
      await http().delete(`/api/v1/my/attempts/${first}/files/${fileId}`).set(as('omar')).expect(409);
    });

    it('lets graders, not other learners, download the files', async () => {
      const d = await detail('manager.eng', first);
      expect(d.grading).toMatchObject({ kind: 'HOMEWORK_HELPER', canReturn: true });
      expect(d.grading!.files).toHaveLength(4);
      await http().get(`/api/v1/reviews/${first}/files/${fileId}`).set(as('manager.eng')).expect(200);
      await http().get(`/api/v1/my/attempts/${first}/files/${fileId}`).set(as('nina')).expect(404);
      await http().get(`/api/v1/reviews/${first}/files/${fileId}`).set(as('auditor')).expect(404); // not decided yet
    });

    it('returns for changes: FAILED "Returned", counted, next attempt pre-filled with text and files', async () => {
      const d = (await http().post(`/api/v1/reviews/${first}/return`).set(as('manager.eng')).send({ feedback: 'Please add where the data is stored.' }).expect(200)).body as ReviewDetail;
      expect(d).toMatchObject({ status: 'FAILED', decision: { action: 'RETURN' } });
      const [audit] = await audits('review.return', first);
      expect(audit!.details).toMatchObject({ attemptsUsed: 1, allowedAttempts: 3, attemptsLeft: 2, resultNote: 'Returned' });
      const returned = await db.selectFrom('domain_events').selectAll().where('event_type', '=', 'review.decided').where('aggregate_id', '=', first).executeTakeFirstOrThrow();
      await emails().handleEvent(returned);
      const mail = await db.selectFrom('email_notifications').select(['user_id', 'template', 'data']).where('dedupe_key', 'like', `review-decided:${first}:%`).executeTakeFirstOrThrow();
      expect(mail).toMatchObject({ user_id: users.omar, template: 'REVIEW_DECIDED', data: { outcome: 'RETURNED', canTryAgain: true } });
      const mine = (await http().get(`/api/v1/my/attempts/${first}`).set(as('omar')).expect(200)).body as LearnerAttempt;
      expect(mine).toMatchObject({ status: 'FAILED', resultNote: 'Returned', grading: { feedback: 'Please add where the data is stored.', resultNote: 'Returned', items: [] } });
      await http().get(`/api/v1/reviews/${first}/files/${fileId}`).set(as('auditor')).expect(200);
      const next = (await start('omar', omar).expect(201)).body as LearnerAttempt;
      expect(next.attemptNumber).toBe(2);
      expect(next.answers).toEqual({ homework: 'My secretword reflection text' });
      expect(next.files.map((f) => f.id)).toContain(fileId);
      // Removing a linked file from the new attempt keeps it on the old one.
      await http().delete(`/api/v1/my/attempts/${next.id}/files/${fileId}`).set(as('omar')).expect(204);
      const asset = await db.selectFrom('content_assets').select('deleted_at').where('id', '=', fileId).executeTakeFirstOrThrow();
      expect(asset.deleted_at).toBeNull();
      await submit('omar', next.id).expect(200);
      const graded = (await grade('manager.eng', next.id, { items: [{ questionKey: 'homework', itemKey: 'r', points: 3 }], feedback: 'Much better, thank you.' }).expect(200)).body as ReviewDetail;
      expect(graded.status).toBe('PASSED');
      await http().post(`/api/v1/reviews/${next.id}/return`).set(as('lnd')).send({ feedback: 'Too late to return now.' }).expect(409);
    });
  });
});

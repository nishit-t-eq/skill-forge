import type { NestExpressApplication } from '@nestjs/platform-express';
import type {
  CourseDetail,
  CourseVersionItem,
  FrozenTest,
  QuestionItem,
  TestConfig,
} from '@skillforge/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { bootApp, login, resetDatabase } from './helpers';

const question = (prompt: string, tags: string[], difficulty = 'EASY') => ({
  type: 'MCQ_SINGLE',
  prompt,
  options: [
    { id: 'a', text: 'Report it', isCorrect: true },
    { id: 'b', text: 'Ignore it', isCorrect: false },
  ],
  explanation: 'Reporting lets the security team act.',
  hint: null,
  points: 1,
  difficulty,
  tags,
});

const fixed = (questionIds: string[]): TestConfig => ({
  selection: { mode: 'FIXED', questionIds },
  shuffle: true,
  revealRule: 'AFTER_PASS_OR_LAST',
  hintsAllowed: false,
});

describe('course tests: settings, freezing at publish and change summary', () => {
  let app: NestExpressApplication;
  let db: DB;
  let token = '';
  const q: QuestionItem[] = [];

  beforeAll(async () => {
    ({ db } = await resetDatabase());
    app = await bootApp();
    token = (await login(app, 'lnd')).token;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const http = () => request(app.getHttpServer());
  const auth = () => ({ authorization: `Bearer ${token}` });
  const draft = (test: TestConfig | null, over: object = {}) => ({
    config: { contentItems: [], test },
    estimatedHours: 1,
    passingScore: 50,
    maxAttempts: null,
    timeLimitMinutes: null,
    isProctored: false,
    ...over,
  });
  const newCourse = async (title: string, moduleType = 'PRACTICE_TEST') =>
    (await http().post('/api/v1/courses').set(auth()).send({ title, moduleType }).expect(201))
      .body as CourseDetail;
  const save = (id: string, body: object) =>
    http().put(`/api/v1/courses/${id}/draft`).set(auth()).send(body);
  const publish = (id: string) => http().post(`/api/v1/courses/${id}/publish`).set(auth());
  const frozenOf = async (courseId: string) => {
    const row = await db
      .selectFrom('courses as c')
      .innerJoin('course_versions as v', 'v.id', 'c.current_version_id')
      .select('v.config')
      .where('c.id', '=', courseId)
      .executeTakeFirstOrThrow();
    return (row.config as { test: FrozenTest }).test;
  };

  it('creates bank questions to use', async () => {
    const specs: [string, string[], string?][] = [
      ['A stranger asks you to hold the door. What do you do?', ['tailgating']],
      ['An email asks for your password. What do you do?', ['phishing']],
      ['A text message has a strange link. What do you do?', ['phishing', 'mobile'], 'HARD'],
      ['You find a USB stick in the car park. What do you do?', ['mobile']],
    ];
    for (const [prompt, tags, difficulty] of specs) {
      q.push(
        (
          await http()
            .post('/api/v1/questions')
            .set(auth())
            .send(question(prompt, tags, difficulty))
            .expect(201)
        ).body,
      );
    }
  });

  it('refuses a draft with question ids that are not in the bank', async () => {
    const pt = await newCourse('Unknown Question Drill');
    const res = await save(
      pt.id,
      draft(fixed([q[0]!.id, '0190a000-0000-7000-8000-000000000000'])),
    ).expect(422);
    expect(res.body.error.code).toBe('UNKNOWN_QUESTION');
  });

  let course: CourseDetail;

  it('freezes a fixed list with answer keys at publish, and keeps them out of author responses', async () => {
    course = await newCourse('Security Drill');
    const saved = (await save(course.id, draft(fixed([q[1]!.id, q[0]!.id]))).expect(200))
      .body as CourseDetail;
    expect(saved.draft.config.test).toEqual(fixed([q[1]!.id, q[0]!.id]));

    const published = (await publish(course.id).expect(200)).body as CourseDetail;
    expect(published.hasUnpublishedChanges).toBe(false);
    const test = await frozenOf(course.id);
    expect(test.questions.map((x) => x.key)).toEqual([q[1]!.id, q[0]!.id]);
    expect(test.questions[0]).toMatchObject({
      prompt: q[1]!.prompt,
      rule: null,
      options: [
        { id: 'a', isCorrect: true },
        { id: 'b', isCorrect: false },
      ],
    });

    const version = await http()
      .get(`/api/v1/courses/${course.id}/versions/1`)
      .set(auth())
      .expect(200);
    expect(JSON.stringify(version.body)).not.toMatch(/isCorrect|"questions"/);
    expect(JSON.stringify(published)).not.toMatch(/isCorrect|"questions"/);

    const usage = (await http().get('/api/v1/questions').set(auth()).expect(200))
      .body as QuestionItem[];
    expect(usage.find((x) => x.id === q[1]!.id)!.usedBy).toEqual([
      { courseId: course.id, title: 'Security Drill' },
    ]);
  });

  it('shows a bank edit as an unpublished change, keeps the old copy in the version, and summarizes it', async () => {
    await http()
      .put(`/api/v1/questions/${q[1]!.id}`)
      .set(auth())
      .send(question('An email asks for your password. What now?', ['phishing']))
      .expect(200);
    const detail = (await http().get(`/api/v1/courses/${course.id}`).set(auth()).expect(200))
      .body as CourseDetail;
    expect(detail.hasUnpublishedChanges).toBe(true);
    expect((await frozenOf(course.id)).questions[0]!.prompt).toBe(
      'An email asks for your password. What do you do?',
    );

    await publish(course.id).expect(200);
    expect((await frozenOf(course.id)).questions[0]!.prompt).toBe(
      'An email asks for your password. What now?',
    );
    const versions = (
      await http().get(`/api/v1/courses/${course.id}/versions`).set(auth()).expect(200)
    ).body as CourseVersionItem[];
    expect(versions[0]!.changeSummary).toEqual([
      {
        field: 'test',
        label: 'Question changed',
        before: 'An email asks for your password. What do you do?',
        after: 'An email asks for your password. What now?',
      },
    ]);
    await publish(course.id).expect(409);
  });

  it('blocks publishing while the draft uses a deleted question', async () => {
    await http().delete(`/api/v1/questions/${q[0]!.id}`).set(auth()).expect(204);
    // The draft can still be saved with the deleted question in it.
    await save(course.id, draft(fixed([q[1]!.id, q[0]!.id]), { passingScore: 60 })).expect(200);
    const res = await publish(course.id).expect(422);
    expect(res.body.error.details.problems).toContainEqual({
      field: 'test',
      message: '1 question was deleted from the question bank. Remove or replace it.',
    });
  });

  it('freezes every pool question under the first rule it matches, and blocks a rule short of questions', async () => {
    const pt = await newCourse('Pool Drill');
    const pool = (count: number): TestConfig => ({
      selection: {
        mode: 'POOL',
        rules: [
          { count, tags: ['PHISHING'], difficulty: null },
          { count: 1, tags: ['mobile'], difficulty: null },
        ],
      },
      shuffle: true,
      revealRule: 'AFTER_EACH_ATTEMPT',
      hintsAllowed: true,
    });
    await save(pt.id, draft(pool(3))).expect(200);
    const blocked = await publish(pt.id).expect(422);
    expect(blocked.body.error.details.problems).toEqual([
      { field: 'test', message: 'Rule 1 draws 3 questions, but only 2 match.' },
    ]);

    await save(pt.id, draft(pool(2))).expect(200);
    await publish(pt.id).expect(200);
    const test = await frozenOf(pt.id);
    const ruleOf = Object.fromEntries(test.questions.map((x) => [x.key, x.rule]));
    expect(ruleOf).toEqual({ [q[1]!.id]: 0, [q[2]!.id]: 0, [q[3]!.id]: 1 });
  });

  it('asks for a pass mark when a Quiz has a test', async () => {
    const quiz = await newCourse('Quiz Without Pass Mark', 'ASSET_QUIZ');
    await save(quiz.id, draft(fixed([q[1]!.id]), { passingScore: null, maxAttempts: 3 })).expect(
      200,
    );
    const res = await publish(quiz.id).expect(422);
    expect(res.body.error.details.problems).toContainEqual({
      field: 'passingScore',
      message: 'Enter the pass mark (0 to 100).',
    });
  });

  it('discards a draft back to the published settings without the frozen questions', async () => {
    await http().post(`/api/v1/courses/${course.id}/draft/discard`).set(auth()).expect(200);
    const row = await db
      .selectFrom('course_drafts')
      .select('config')
      .where('course_id', '=', course.id)
      .executeTakeFirstOrThrow();
    const test = (row.config as { test: Record<string, unknown> }).test;
    expect(test).toEqual(fixed([q[1]!.id, q[0]!.id]));
    expect(test).not.toHaveProperty('questions');
  });
});

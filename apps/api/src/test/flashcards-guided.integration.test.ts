import type { NestExpressApplication } from '@nestjs/platform-express';
import type {
  CourseDetail,
  FlashcardAnswerResult,
  FlashcardSessionResponse,
  LearnerEnrollment,
  LearnerStepDetail,
  LearningRecord,
  QuestionItem,
  StepResult,
} from '@skillforge/shared';
import { rm } from 'node:fs/promises';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { pdf, png } from './fixtures/files';
import { bootApp, login, resetDatabase, TEST_FILE_DIR } from './helpers';
import { enroll, mcq } from './learning-fixtures';
import { clock } from '../common/clock';

/** Content Studio Part 3 (ADR-017): authoring, publishing and learning Flashcards and Guided Learning. */
describe('Flashcards and Guided Learning', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    app = await bootApp();
    for (const who of ['lnd', 'ravi', 'priya', 'manager.eng', 'manager.sales', 'auditor']) tokens[who] = (await login(app, who)).token;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
    await rm(TEST_FILE_DIR, { recursive: true, force: true });
  });

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const create = async (title: string, moduleType: string) =>
    (await http().post('/api/v1/courses').set(as('lnd')).send({ title, moduleType }).expect(201)).body as CourseDetail;
  const saveDraft = (id: string, config: object, extra: object = {}) =>
    http()
      .put(`/api/v1/courses/${id}/draft`)
      .set(as('lnd'))
      .send({ config, estimatedHours: 1, passingScore: 70, maxAttempts: 3, timeLimitMinutes: 20, isProctored: false, ...extra });
  const publish = (id: string) => http().post(`/api/v1/courses/${id}/publish`).set(as('lnd'));
  const upload = async (body: Buffer, name: string) =>
    (await http().post('/api/v1/assets').set(as('lnd')).attach('file', body, name).expect(201)).body.asset.id as string;
  const audits = (action: string) => db.selectFrom('audit_logs').select(['details', 'resource_id']).where('action', '=', action).execute();
  const card = (n: number, over: object = {}) => ({ key: `card-${String(n).padStart(4, '0')}`, front: `Term ${n}`, back: `Meaning ${n}`, ...over });

  describe('Flashcards', () => {
    let course: CourseDetail;
    let imageId: string;
    let enrollmentId: string;

    it('creates a Flashcards course with an empty deck and no test settings', async () => {
      course = await create('Objection Words', 'FLASHCARDS');
      expect(course.draft).toMatchObject({
        moduleType: 'FLASHCARDS',
        maxAttempts: null,
        config: { contentItems: [], test: null, guided: null, flashcards: { cards: [], cardsPerSession: 10, masteryPct: 80 } },
      });
    });

    it('blocks publishing until the cards are complete', async () => {
      await saveDraft(course.id, { contentItems: [], flashcards: { cards: [card(1, { back: '' })] } }).expect(200);
      const res = await publish(course.id).expect(422);
      expect(res.body.error.details.problems.map((p: { message: string }) => p.message)).toContain('Fill in the front and back of card 1.');
      await saveDraft(course.id, { contentItems: [], flashcards: { cards: [] } }).expect(200);
      const empty = await publish(course.id).expect(422);
      expect(empty.body.error.details.problems.map((p: { message: string }) => p.message)).toContain('Add at least one card.');
    });

    it('accepts only images on cards and ignores test settings', async () => {
      imageId = await upload(png(), 'diagram.png');
      const pdfId = await upload(pdf(1), 'notes.pdf');
      const wrong = await saveDraft(course.id, { contentItems: [], flashcards: { cards: [card(1, { imageAssetId: pdfId })] } }).expect(422);
      expect(wrong.body.error.code).toBe('WRONG_FILE_KIND');

      const cards = Array.from({ length: 10 }, (_, i) => card(i + 1, i === 0 ? { imageAssetId: imageId, hint: 'Think price' } : {}));
      const saved = (
        await saveDraft(course.id, {
          contentItems: [],
          test: { selection: { mode: 'FIXED', questionIds: [] }, shuffle: false, revealRule: 'NEVER', hintsAllowed: false },
          flashcards: { cards, cardsPerSession: 5, masteryPct: 80 },
          guided: { steps: [{ key: 'step-0001', type: 'READING', title: 'x', bodyMd: 'y' }] },
        }).expect(200)
      ).body as CourseDetail;
      expect(saved.draft).toMatchObject({ passingScore: null, maxAttempts: null, timeLimitMinutes: null, isProctored: false });
      expect(saved.draft.config.test).toBeNull();
      expect(saved.draft.config.guided).toBeNull();
      expect(saved.assets.map((a) => a.name)).toEqual(['diagram.png']);
    });

    it('publishes, freezes the deck and lists card changes in the next version', async () => {
      const v1 = (await publish(course.id).expect(200)).body as CourseDetail;
      expect(v1.hasUnpublishedChanges).toBe(false);
      const linked = await db.selectFrom('course_version_assets').select('asset_id').where('course_version_id', '=', v1.currentVersion!.id).execute();
      expect(linked.map((l) => l.asset_id)).toEqual([imageId]);

      const draft = v1.draft.config.flashcards!;
      const cards = [...draft.cards.slice(1), card(11)];
      cards[0] = { ...cards[0]!, front: 'Term 2, edited' };
      await saveDraft(course.id, { contentItems: [], flashcards: { ...draft, cards, masteryPct: 90 } }).expect(200);
      const v2 = (await publish(course.id).expect(200)).body as CourseDetail;
      expect(v2.currentVersion!.changeSummary.map((c) => c.label)).toEqual(['Mastery (%)', 'Card changed', 'Card added', 'Card removed']);
      // Back to version 2's deck for the learner tests: 10 cards, 90% needs 9.
    });

    it('runs sessions, saves each answer and passes the course at the mastery level', async () => {
      enrollmentId = await enroll(db, { tenantId, userId: users.ravi!, byUserId: users.lnd!, courseId: course.id });
      const view = (await http().get(`/api/v1/my/enrollments/${enrollmentId}`).set(as('ravi')).expect(200)).body as LearnerEnrollment;
      expect(view.flashcards).toMatchObject({ total: 10, learned: 0, needed: 9, mastered: false, cardsPerSession: 5, lockedReason: null });
      expect(view.test).toBeNull();
      expect(view.steps).toBeNull();

      const session = (await http().post(`/api/v1/my/enrollments/${enrollmentId}/flashcards/session`).set(as('ravi')).expect(200)).body as FlashcardSessionResponse;
      expect(session.cards).toHaveLength(5);
      expect(session.cards[0]).toEqual({ key: 'card-0002', front: 'Term 2, edited', back: 'Meaning 2', hint: null, imageAssetId: null });

      const answer = (cardKey: string, ans: 'KNEW' | 'NOT_YET') =>
        http().post(`/api/v1/my/enrollments/${enrollmentId}/flashcards/answers`).set(as('ravi')).send({ cardKey, answer: ans });
      const first = (await answer('card-0002', 'NOT_YET').expect(200)).body as FlashcardAnswerResult;
      expect(first).toMatchObject({ card: { box: 1, streak: 0, learned: false }, status: 'IN_PROGRESS', completed: false });
      await answer('card-0099', 'KNEW').expect(404);
      await answer('card-0002', 'MAYBE' as 'KNEW').expect(400);

      const keys = (await http().get(`/api/v1/courses/${course.id}`).set(as('lnd')).expect(200)).body.draft.config.flashcards.cards.map(
        (c: { key: string }) => c.key,
      ) as string[];
      let last: FlashcardAnswerResult | null = null;
      for (const key of keys.slice(0, 8)) {
        await answer(key, 'KNEW').expect(200);
        last = (await answer(key, 'KNEW').expect(200)).body as FlashcardAnswerResult;
      }
      expect(last!).toMatchObject({ status: 'IN_PROGRESS', summary: { learned: 8, needed: 9 }, progressPct: 88, completed: false });
      await answer(keys[8]!, 'KNEW').expect(200);
      const done = (await answer(keys[8]!, 'KNEW').expect(200)).body as FlashcardAnswerResult;
      expect(done).toMatchObject({ status: 'PASSED', progressPct: 100, completed: true, summary: { learned: 9, mastered: true } });

      // Practice can go on after passing; the status stays Passed and completion is audited once.
      const after = (await answer(keys[9]!, 'NOT_YET').expect(200)).body as FlashcardAnswerResult;
      expect(after).toMatchObject({ status: 'PASSED', completed: false });
      const completions = (await audits('enrollment.completed')).filter((a) => a.resource_id === enrollmentId);
      expect(completions).toHaveLength(1);
      expect(await audits('flashcard.answer')).toHaveLength(0);
    });

    it('keeps other people out of an enrollment', async () => {
      await http().post(`/api/v1/my/enrollments/${enrollmentId}/flashcards/session`).set(as('priya')).expect(404);
    });

    it('shows managers in scope the deck progress', async () => {
      const rec = (await http().get(`/api/v1/enrollments/${enrollmentId}/learning-record`).set(as('manager.eng')).expect(200)).body as LearningRecord;
      expect(rec.flashcards).toMatchObject({ total: 10, learned: 9, needed: 9, sessions: 1, totalAnswers: 20 });
      expect(rec.flashcards!.lastActivityAt).not.toBeNull();
      expect(rec.guided).toBeNull();
      await http().get(`/api/v1/enrollments/${enrollmentId}/learning-record`).set(as('auditor')).expect(200);
      await http().get(`/api/v1/enrollments/${enrollmentId}/learning-record`).set(as('manager.sales')).expect(404);
      await http().get(`/api/v1/enrollments/${enrollmentId}/learning-record`).set(as('priya')).expect(403);
    });

    it('opens the deck only after the main files when the course has them', async () => {
      const withFile = await create('Deck With Notes', 'FLASHCARDS');
      const notes = await upload(pdf(1), 'deck-notes.pdf');
      await saveDraft(withFile.id, {
        contentItems: [{ assetId: notes, role: 'PRIMARY', requiredPct: 100 }],
        flashcards: { cards: [card(1), card(2), card(3), card(4), card(5)], cardsPerSession: 5, masteryPct: 50 },
      }).expect(200);
      await publish(withFile.id).expect(200);
      const id = await enroll(db, { tenantId, userId: users.ravi!, byUserId: users.lnd!, courseId: withFile.id });
      const locked = await http().post(`/api/v1/my/enrollments/${id}/flashcards/session`).set(as('ravi')).expect(409);
      expect(locked.body.error.message).toBe('Finish the main content first: deck-notes.pdf (0% of 100%).');
      // Reading the only page passes the file but not the course: the deck decides.
      await db.insertInto('asset_progress').values({ enrollment_id: id, asset_id: notes, units_seen: '{}', percent: 0, last_report_at: new Date(clock.ms() - 60_000) }).execute();
      const read = await http().post(`/api/v1/my/enrollments/${id}/progress`).set(as('ravi')).send({ kind: 'PDF', assetId: notes, page: 1 }).expect(200);
      expect(read.body).toMatchObject({ status: 'IN_PROGRESS', progressPct: 20, testUnlocked: true, item: { percent: 100 } });
      await http().post(`/api/v1/my/enrollments/${id}/flashcards/session`).set(as('ravi')).expect(200);
    });
  });

  describe('Guided Learning', () => {
    let course: CourseDetail;
    let questions: QuestionItem[];
    let fileId: string;
    let enrollmentId: string;
    const steps = () => [
      { key: 'step-read', type: 'READING', title: 'Read the basics', bodyMd: '# Basics\n\nOpen with the problem.' },
      { key: 'step-file', type: 'READING', title: 'The guide', assetId: fileId, requiredPct: 100 },
      { key: 'step-check', type: 'CHECKPOINT', title: 'Check', questionIds: questions.map((q) => q.id), passPct: 70 },
      { key: 'step-think', type: 'REFLECTION', title: 'Reflect', prompt: 'What will you change?', minChars: 20 },
    ];

    beforeAll(async () => {
      questions = [];
      for (const q of [mcq('G1', 'a'), mcq('G2', 'b'), mcq('G3', 'c')])
        questions.push((await http().post('/api/v1/questions').set(as('lnd')).send(q).expect(201)).body);
      fileId = await upload(pdf(1), 'pitch-guide.pdf');
    });

    it('checks steps when saving and when publishing', async () => {
      course = await create('Pitch Walkthrough', 'GUIDED_LEARNING');
      expect(course.draft.config).toMatchObject({ guided: { steps: [] }, flashcards: null, test: null });
      expect((await publish(course.id).expect(422)).body.error.details.problems.map((p: { message: string }) => p.message)).toContain(
        'Add at least one step.',
      );
      const image = await upload(png(), 'not-for-steps.png');
      const wrong = await saveDraft(course.id, { contentItems: [], guided: { steps: [{ key: 'step-file', type: 'READING', title: 'x', assetId: image }] } });
      expect(wrong.status).toBe(422);
      expect(wrong.body.error.code).toBe('WRONG_FILE_KIND');
      const unknown = await saveDraft(course.id, {
        contentItems: [],
        guided: { steps: [{ key: 'step-check', type: 'CHECKPOINT', title: 'C', questionIds: ['0190a0a0-0000-7000-8000-000000000001'] }] },
      });
      expect(unknown.body.error.code).toBe('UNKNOWN_QUESTION');

      await saveDraft(course.id, {
        contentItems: [],
        guided: {
          steps: [
            { key: 'step-read', type: 'READING', title: '' },
            { key: 'step-check', type: 'CHECKPOINT', title: 'Check', questionIds: [] },
            { key: 'step-think', type: 'REFLECTION', title: 'Reflect', prompt: '' },
          ],
        },
      }).expect(200);
      const problems = (await publish(course.id).expect(422)).body.error.details.problems.map((p: { message: string }) => p.message);
      expect(problems).toEqual(
        expect.arrayContaining([
          'Step 1: enter a title.',
          'Step 1: write the text or choose a file.',
          'Step 3: write the reflection prompt.',
          'Step 2: add at least one question to the checkpoint.',
        ]),
      );
    });

    it('publishes with frozen checkpoint questions that later bank edits do not change', async () => {
      const saved = (await saveDraft(course.id, { contentItems: [{ assetId: fileId, role: 'PRIMARY', requiredPct: 100 }], guided: { steps: steps() } }).expect(200))
        .body as CourseDetail;
      expect(saved.draft.config.contentItems).toEqual([]);
      const v1 = (await publish(course.id).expect(200)).body as CourseDetail;
      expect(v1.hasUnpublishedChanges).toBe(false);
      const version = await db.selectFrom('course_versions').select('config').where('id', '=', v1.currentVersion!.id).executeTakeFirstOrThrow();
      const frozen = (version.config as { guided: { steps: { key: string; questions?: { prompt: string }[] }[] } }).guided.steps;
      expect(frozen.find((s) => s.key === 'step-check')!.questions!.map((q) => q.prompt)).toEqual(['G1', 'G2', 'G3']);
      // The editor never gets the frozen questions back.
      const draftStep = v1.draft.config.guided!.steps.find((s) => s.key === 'step-check');
      expect(draftStep).not.toHaveProperty('questions');

      await http()
        .put(`/api/v1/questions/${questions[0]!.id}`)
        .set(as('lnd'))
        .send({ ...mcq('G1 edited', 'a') })
        .expect(200);
      const after = (await http().get(`/api/v1/courses/${course.id}`).set(as('lnd')).expect(200)).body as CourseDetail;
      expect(after.hasUnpublishedChanges).toBe(true);
      enrollmentId = await enroll(db, { tenantId, userId: users.ravi!, byUserId: users.lnd!, courseId: course.id });
    });

    it('opens steps one at a time, enforced by the server', async () => {
      const view = (await http().get(`/api/v1/my/enrollments/${enrollmentId}`).set(as('ravi')).expect(200)).body as LearnerEnrollment;
      expect(view.steps!.map((s) => [s.key, s.status])).toEqual([
        ['step-read', 'OPEN'],
        ['step-file', 'LOCKED'],
        ['step-check', 'LOCKED'],
        ['step-think', 'LOCKED'],
      ]);
      // The file link is locked with its step (TD-10), for the header and for the viewing cookie alike.
      const file = () => http().get(`/api/v1/assets/${fileId}/file`);
      const refused = await file().set(as('ravi')).expect(409);
      expect(refused.body.error.code).toBe('STEP_LOCKED');
      const cookie = (await http().post('/api/v1/assets/file-session').set(as('ravi')).expect(204)).headers['set-cookie'] as unknown as string[];
      await file().set('Cookie', cookie[0]!.split(';')[0]!).set('Range', 'bytes=0-9').expect(409);
      // Someone not enrolled still learns nothing; authors keep their access.
      await file().set(as('priya')).expect(404);
      await file().set(as('lnd')).expect(200);
      const locked = await http().get(`/api/v1/my/enrollments/${enrollmentId}/steps/step-check`).set(as('ravi')).expect(409);
      expect(locked.body.error.message).toBe('Finish step 2 first.');
      await http().post(`/api/v1/my/enrollments/${enrollmentId}/steps/step-think/reflection`).set(as('ravi')).send({ text: 'x'.repeat(30) }).expect(409);
      await http().get(`/api/v1/my/enrollments/${enrollmentId}/steps/NOPE`).set(as('ravi')).expect(404);

      const read = (await http().get(`/api/v1/my/enrollments/${enrollmentId}/steps/step-read`).set(as('ravi')).expect(200)).body as LearnerStepDetail;
      expect(read).toMatchObject({ type: 'READING', status: 'OPEN', bodyMd: '# Basics\n\nOpen with the problem.', file: null });
      const done = (await http().post(`/api/v1/my/enrollments/${enrollmentId}/steps/step-read/done`).set(as('ravi')).expect(200)).body as StepResult;
      expect(done).toMatchObject({ stepDone: true, status: 'IN_PROGRESS', progressPct: 25, completed: false });
      // Step 2 is open now, so its file is too.
      await file().set(as('ravi')).expect(200);
    });

    it('finishes a file step through viewing progress', async () => {
      await http().post(`/api/v1/my/enrollments/${enrollmentId}/steps/step-file/done`).set(as('ravi')).expect(422);
      const step = (await http().get(`/api/v1/my/enrollments/${enrollmentId}/steps/step-file`).set(as('ravi')).expect(200)).body as LearnerStepDetail;
      expect(step).toMatchObject({ type: 'READING', file: { assetId: fileId, name: 'pitch-guide.pdf', requiredPct: 100, percent: 0 } });
      await db.insertInto('asset_progress').values({ enrollment_id: enrollmentId, asset_id: fileId, units_seen: '{}', percent: 0, last_report_at: new Date(clock.ms() - 60_000) }).execute();
      const res = await http()
        .post(`/api/v1/my/enrollments/${enrollmentId}/progress`)
        .set(as('ravi'))
        .send({ kind: 'PDF', assetId: fileId, page: 1, stepKey: 'step-file' })
        .expect(200);
      expect(res.body).toMatchObject({ status: 'IN_PROGRESS', progressPct: 50, item: { percent: 100 } });
      // Without the step key the file is not one of the course's files.
      await http().post(`/api/v1/my/enrollments/${enrollmentId}/progress`).set(as('ravi')).send({ kind: 'PDF', assetId: fileId, page: 1 }).expect(404);
    });

    it('grades checkpoint tries without revealing answers and records every try', async () => {
      const step = (await http().get(`/api/v1/my/enrollments/${enrollmentId}/steps/step-check`).set(as('ravi')).expect(200)).body as LearnerStepDetail;
      if (step.type !== 'CHECKPOINT') throw new Error('expected a checkpoint');
      expect(step.questions.map((q) => q.prompt)).toEqual(['G1', 'G2', 'G3']);
      expect(JSON.stringify(step)).not.toContain('isCorrect');
      expect(JSON.stringify(step)).not.toContain('Because of');
      expect(step).toMatchObject({ passPct: 70, tries: 0, bestScore: null, lastTry: null });

      const [g1, g2, g3] = questions.map((q) => q.id) as [string, string, string];
      const tryIt = (answers: object) =>
        http().post(`/api/v1/my/enrollments/${enrollmentId}/steps/step-check/checkpoint`).set(as('ravi')).send({ answers });
      const fail = (await tryIt({ [g1]: ['a'], [g2]: ['a'], [g3]: ['a'] }).expect(200)).body as StepResult;
      expect(fail).toMatchObject({ stepDone: false, status: 'IN_PROGRESS', progressPct: 50, try: { passed: false, wrongKeys: [g2, g3] } });
      expect(JSON.stringify(fail)).not.toContain('correct');
      await tryIt({ ['0190a0a0-0000-7000-8000-000000000009']: ['a'] }).expect(422);
      const pass = (await tryIt({ [g1]: ['a'], [g2]: ['b'], [g3]: ['c'] }).expect(200)).body as StepResult;
      expect(pass).toMatchObject({ stepDone: true, progressPct: 75, try: { score: 100, passed: true, wrongKeys: [] } });

      const again = (await http().get(`/api/v1/my/enrollments/${enrollmentId}/steps/step-check`).set(as('ravi')).expect(200)).body as LearnerStepDetail;
      expect(again).toMatchObject({ status: 'DONE', tries: 2, bestScore: 100, lastTry: { score: 100, passed: true } });
      const tries = await audits('guided.checkpoint_try');
      expect(tries.map((t) => (t.details as { score: number }).score)).toEqual([33.33, 100]);
      expect(JSON.stringify(tries)).not.toContain('"a"');
    });

    it('takes a reflection of the minimum length and passes the course on the last step', async () => {
      const step = (await http().get(`/api/v1/my/enrollments/${enrollmentId}/steps/step-think`).set(as('ravi')).expect(200)).body as LearnerStepDetail;
      expect(step).toMatchObject({ type: 'REFLECTION', prompt: 'What will you change?', minChars: 20, maxChars: 5000, answer: null });
      const short = await http().post(`/api/v1/my/enrollments/${enrollmentId}/steps/step-think/reflection`).set(as('ravi')).send({ text: '  too short  ' }).expect(422);
      expect(short.body.error.message).toBe('Write at least 20 characters (you have 9).');
      const text = 'I will open with the customer problem <b>first</b>.';
      const res = (await http().post(`/api/v1/my/enrollments/${enrollmentId}/steps/step-think/reflection`).set(as('ravi')).send({ text }).expect(200)).body as StepResult;
      expect(res).toMatchObject({ stepDone: true, status: 'PASSED', progressPct: 100, completed: true });
      await http().post(`/api/v1/my/enrollments/${enrollmentId}/steps/step-think/reflection`).set(as('ravi')).send({ text }).expect(409);
      const saved = (await http().get(`/api/v1/my/enrollments/${enrollmentId}/steps/step-think`).set(as('ravi')).expect(200)).body as LearnerStepDetail;
      expect(saved).toMatchObject({ status: 'DONE', answer: text });

      const reflections = await audits('guided.reflection_submit');
      expect(reflections[0]!.details).toMatchObject({ stepKey: 'step-think', length: text.length });
      expect(JSON.stringify(reflections)).not.toContain('customer problem');
      expect((await audits('enrollment.completed')).filter((a) => a.resource_id === enrollmentId)).toHaveLength(1);
    });

    it('opens a file that is locked in one course when another course already gives it', async () => {
      const mixed = await create('Locked And Open', 'GUIDED_LEARNING');
      const shared = await upload(pdf(1), 'shared-guide.pdf');
      await saveDraft(mixed.id, { contentItems: [], guided: { steps: [steps()[0], { ...steps()[1], assetId: shared }] } }).expect(200);
      await publish(mixed.id).expect(200);
      await enroll(db, { tenantId, userId: users.priya!, byUserId: users.lnd!, courseId: mixed.id });
      await http().get(`/api/v1/assets/${shared}/file`).set(as('priya')).expect(409);
      const reading = await create('Same File, No Steps', 'FLASHCARDS');
      await saveDraft(reading.id, {
        contentItems: [{ assetId: shared, role: 'PRIMARY', requiredPct: 100 }],
        flashcards: { cards: [card(1), card(2), card(3), card(4), card(5)], cardsPerSession: 5, masteryPct: 50 },
      }).expect(200);
      await publish(reading.id).expect(200);
      await enroll(db, { tenantId, userId: users.priya!, byUserId: users.lnd!, courseId: reading.id });
      await http().get(`/api/v1/assets/${shared}/file`).set(as('priya')).expect(200);
    });

    it('shows managers each step, every checkpoint try and the reflection in full', async () => {
      const rec = (await http().get(`/api/v1/enrollments/${enrollmentId}/learning-record`).set(as('manager.eng')).expect(200)).body as LearningRecord;
      expect(rec.flashcards).toBeNull();
      expect(rec.guided!.steps.map((s) => [s.key, s.status, s.tries.length])).toEqual([
        ['step-read', 'DONE', 0],
        ['step-file', 'DONE', 0],
        ['step-check', 'DONE', 2],
        ['step-think', 'DONE', 0],
      ]);
      expect(rec.guided!.steps[2]!.tries.map((t) => [t.score, t.passed])).toEqual([
        [33.33, false],
        [100, true],
      ]);
      expect(rec.guided!.steps[3]!.reflection).toBe('I will open with the customer problem <b>first</b>.');
      await http().get(`/api/v1/enrollments/${enrollmentId}/learning-record`).set(as('manager.sales')).expect(404);
    });
  });

  it('seeds both demo courses ready to learn', async () => {
    const list = (await http().get('/api/v1/courses').set(as('lnd')).expect(200)).body as { title: string; hasUnpublishedChanges: boolean; id: string }[];
    for (const title of ['Sales Objection Terms', 'Product Pitch Mastery']) {
      const c = list.find((x) => x.title === title)!;
      expect(c.hasUnpublishedChanges).toBe(false);
    }
    const objections = (await http().get(`/api/v1/courses/${list.find((x) => x.title === 'Sales Objection Terms')!.id}`).set(as('lnd')).expect(200))
      .body as CourseDetail;
    expect(objections.draft.config.flashcards).toMatchObject({ cardsPerSession: 10, masteryPct: 80 });
    expect(objections.draft.config.flashcards!.cards).toHaveLength(20);
    const pitch = (await http().get(`/api/v1/courses/${list.find((x) => x.title === 'Product Pitch Mastery')!.id}`).set(as('lnd')).expect(200)).body as CourseDetail;
    expect(pitch.draft.config.guided!.steps.map((s) => s.type)).toEqual(['READING', 'CHECKPOINT', 'REFLECTION']);
  });
});

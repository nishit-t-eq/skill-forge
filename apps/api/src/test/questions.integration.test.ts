import type { NestExpressApplication } from '@nestjs/platform-express';
import type { QuestionItem } from '@skillforge/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { bootApp, login, resetDatabase } from './helpers';

const sample = (over: Record<string, unknown> = {}) => ({
  type: 'MCQ_SINGLE',
  prompt: 'An email asks you to confirm your password. What do you do?',
  options: [
    { id: 'a', text: 'Reply with the password', isCorrect: false },
    { id: 'b', text: 'Report it to the security team', isCorrect: true },
  ],
  explanation: 'Real services never ask for your password by email.',
  hint: 'Think about who would ask for it.',
  points: 2,
  difficulty: 'EASY',
  tags: ['phishing'],
  ...over,
});

describe('question bank', () => {
  let app: NestExpressApplication;
  let db: DB;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    ({ db } = await resetDatabase());
    app = await bootApp();
    for (const who of ['lnd', 'manager.eng', 'ravi']) tokens[who] = (await login(app, who)).token;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const audits = (action: string) => db.selectFrom('audit_logs').selectAll().where('action', '=', action).execute();
  let created: QuestionItem;

  it('lets authors create a question and records it in the audit log', async () => {
    created = (await http().post('/api/v1/questions').set(as('lnd')).send(sample()).expect(201)).body;
    expect(created).toMatchObject({ type: 'MCQ_SINGLE', points: 2, tags: ['phishing'], usedBy: [] });
    expect(created.options.find((o) => o.isCorrect)?.id).toBe('b');
    expect(created.createdBy?.fullName).toBe('HELENA BROOKS');
    expect((await audits('question.create')).some((a) => a.resource_id === created.id)).toBe(true);
  });

  it('refuses questions that break the rules, naming the problem', async () => {
    const res = await http()
      .post('/api/v1/questions')
      .set(as('lnd'))
      .send(sample({ options: [{ id: 'a', text: 'A', isCorrect: true }, { id: 'b', text: 'B', isCorrect: true }] }))
      .expect(400);
    expect(JSON.stringify(res.body.error)).toContain('Mark exactly one option as correct.');
  });

  it('filters by text, type, difficulty and tag', async () => {
    await http().post('/api/v1/questions').set(as('lnd')).send(sample({ type: 'TRUE_FALSE', prompt: 'Passwords can be shared with your manager.', options: [{ id: 't', text: 'True', isCorrect: false }, { id: 'f', text: 'False', isCorrect: true }], difficulty: 'MEDIUM', tags: ['passwords'] })).expect(201);
    const byTag = (await http().get('/api/v1/questions?tag=Passwords').set(as('lnd')).expect(200)).body as QuestionItem[];
    expect(byTag.map((q) => q.type)).toEqual(['TRUE_FALSE']);
    const byText = (await http().get('/api/v1/questions?q=password.%20What%20do%20you%20do').set(as('lnd')).expect(200)).body as QuestionItem[];
    expect(byText.map((q) => q.id)).toEqual([created.id]);
    const byDifficulty = (await http().get('/api/v1/questions?difficulty=MEDIUM&type=TRUE_FALSE').set(as('lnd')).expect(200)).body as QuestionItem[];
    expect(byDifficulty).toHaveLength(1);
  });

  it('updates a question and keeps the before and after in the audit log', async () => {
    const updated = (await http().put(`/api/v1/questions/${created.id}`).set(as('lnd')).send(sample({ points: 3 })).expect(200)).body as QuestionItem;
    expect(updated.points).toBe(3);
    const entry = (await audits('question.update')).find((a) => a.resource_id === created.id)!;
    const details = entry.details as { before: { points: number }; after: { points: number } };
    expect([details.before.points, details.after.points]).toEqual([2, 3]);
  });

  it('keeps the bank away from managers and employees, since it holds the answers', async () => {
    await http().get('/api/v1/questions').set(as('manager.eng')).expect(403);
    await http().get(`/api/v1/questions/${created.id}`).set(as('ravi')).expect(403);
    await http().post('/api/v1/questions').set(as('manager.eng')).send(sample()).expect(403);
  });

  it('hides a deleted question and audits the delete', async () => {
    await http().delete(`/api/v1/questions/${created.id}`).set(as('lnd')).expect(204);
    await http().get(`/api/v1/questions/${created.id}`).set(as('lnd')).expect(404);
    const list = (await http().get('/api/v1/questions').set(as('lnd')).expect(200)).body as QuestionItem[];
    expect(list.some((q) => q.id === created.id)).toBe(false);
    expect((await audits('question.delete')).some((a) => a.resource_id === created.id)).toBe(true);
    await http().delete(`/api/v1/questions/${created.id}`).set(as('lnd')).expect(404);
  });
});

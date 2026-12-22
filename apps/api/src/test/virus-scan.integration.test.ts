import type { NestExpressApplication } from '@nestjs/platform-express';
import type { CourseDetail, LearnerAttempt } from '@skillforge/shared';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { closedPort, EICAR, startFakeClamd } from './fake-clamd';
import { pdf } from './fixtures/files';
import { bootApp, login, resetDatabase, TEST_FILE_DIR, testConfig } from './helpers';
import { enroll } from './learning-fixtures';

/** Optional virus scan of homework hand-in files (TD-WR1, ADR-029). */
describe('virus scan of hand-in files', () => {
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  let plain: NestExpressApplication;
  let scanned: NestExpressApplication;
  let unreachable: NestExpressApplication;
  let fake: Awaited<ReturnType<typeof startFakeClamd>>;
  let course: string;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    fake = await startFakeClamd();
    plain = await bootApp();
    scanned = await bootApp(testConfig({ CLAMAV_HOST: '127.0.0.1', CLAMAV_PORT: String(fake.port), CLAMAV_TIMEOUT_MS: '2000' }));
    unreachable = await bootApp(testConfig({ CLAMAV_HOST: '127.0.0.1', CLAMAV_PORT: String(await closedPort()), CLAMAV_TIMEOUT_MS: '2000' }));
    for (const who of ['lnd', 'omar']) tokens[who] = (await login(plain, who)).token;
    const as = { authorization: `Bearer ${tokens.lnd}` };
    const c = (await request(plain.getHttpServer()).post('/api/v1/courses').set(as).send({ title: 'Scanned homework', moduleType: 'HOMEWORK_HELPER' }).expect(201)).body as CourseDetail;
    course = c.id;
    await request(plain.getHttpServer())
      .put(`/api/v1/courses/${course}/draft`)
      .set(as)
      .send({
        config: {
          contentItems: [],
          test: null,
          homework: { instructions: 'Hand in your notes.', starterAssetIds: [], written: { modelAnswer: 'Notes.', answerSize: 'LONG', minWords: 1, items: [{ key: 'r', label: 'Done', maxPoints: 1, keywords: [] }] } },
        },
        estimatedHours: 1,
        passingScore: 50,
        maxAttempts: 3,
        timeLimitMinutes: null,
        isProctored: false,
      })
      .expect(200);
    await request(plain.getHttpServer()).post(`/api/v1/courses/${course}/publish`).set(as).expect(200);
  });
  afterAll(async () => {
    for (const a of [plain, scanned, unreachable]) await a?.close();
    await fake.close();
    await db.destroy();
    await rm(TEST_FILE_DIR, { recursive: true, force: true });
  });

  let attempt: string;
  const up = (app: NestExpressApplication, name: string, body: Buffer) =>
    request(app.getHttpServer()).post(`/api/v1/my/attempts/${attempt}/files`).set({ authorization: `Bearer ${tokens.omar}` }).attach('file', body, name);
  const fileCount = async () => (await db.selectFrom('attempt_files').select('id').where('attempt_id', '=', attempt).execute()).length;
  const rejections = async () =>
    (await db.selectFrom('audit_logs').select('details').where('action', '=', 'asset.upload_rejected').orderBy('created_at').execute()).map(
      (r) => r.details as { name: string; reason: string; signature?: string },
    );
  const tempFiles = async () => (await readdir(join(TEST_FILE_DIR, '.tmp')).catch(() => [] as string[])).length;

  it('scans and stores a clean file', async () => {
    const enrollment = await enroll(db, { tenantId, userId: users.omar!, byUserId: users.lnd!, courseId: course });
    attempt = ((await request(plain.getHttpServer()).post(`/api/v1/my/enrollments/${enrollment}/attempts`).set({ authorization: `Bearer ${tokens.omar}` }).send({}).expect(201)).body as LearnerAttempt).id;
    const body = pdf(1);
    const before = fake.state.scans.length;
    await up(scanned, 'notes.pdf', body).expect(201);
    expect(fake.state.scans.length).toBe(before + 1);
    expect(fake.state.scans.at(-1)!.equals(body)).toBe(true);
    expect(await fileCount()).toBe(1);
  });

  it('refuses an infected file, keeps nothing and records the signature name', async () => {
    const res = await up(scanned, 'eicar.txt', Buffer.from(EICAR)).expect(422);
    expect(res.body.error).toMatchObject({ code: 'FILE_UNSAFE', message: 'This file looks unsafe and was not uploaded.' });
    expect(await fileCount()).toBe(1);
    expect(await tempFiles()).toBe(0);
    const audit = (await rejections()).at(-1)!;
    expect(audit).toMatchObject({ name: 'eicar.txt', reason: 'infected', signature: 'Win.Test.EICAR_HDB-1' });
    expect(JSON.stringify(audit)).not.toContain('EICAR-STANDARD');
  });

  it('refuses the upload when the scanner gives no answer, never storing it unscanned', async () => {
    const res = await up(unreachable, 'notes2.pdf', pdf(1)).expect(503);
    expect(res.body.error).toMatchObject({ code: 'SCAN_UNAVAILABLE', message: "Files can't be checked right now. Please try again in a few minutes." });
    fake.state.mode = 'error';
    await up(scanned, 'notes3.pdf', pdf(1)).expect(503);
    fake.state.mode = 'ok';
    expect(await fileCount()).toBe(1);
    expect(await tempFiles()).toBe(0);
    expect((await rejections()).slice(-2).map((r) => r.reason)).toEqual(['scan_unavailable', 'scan_unavailable']);
  });

  it('works exactly as before without CLAMAV_HOST', async () => {
    const before = fake.state.scans.length;
    await up(plain, 'eicar.txt', Buffer.from(EICAR)).expect(201);
    expect(fake.state.scans.length).toBe(before);
    expect(await fileCount()).toBe(2);
  });

  it('shows the scanner in the health check without failing it', async () => {
    const on = await request(scanned.getHttpServer()).get('/health').expect(200);
    expect(on.body.details.virusScanner).toBe('up');
    const down = await request(unreachable.getHttpServer()).get('/health').expect(200);
    expect(down.body).toMatchObject({ status: 'ok', details: { virusScanner: 'down' } });
    expect((await request(plain.getHttpServer()).get('/health').expect(200)).body.details.virusScanner).toBe('off');
  });
});

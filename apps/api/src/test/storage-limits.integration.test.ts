import type { NestExpressApplication } from '@nestjs/platform-express';
import type { AssetItem, AssetStorageUsage } from '@skillforge/shared';
import type Redis from 'ioredis';
import { access, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REDIS } from '../common/redis';
import type { DB } from '../db/database';
import { purgeDeletedFiles } from '../modules/content/storage/asset-purge';
import { FILE_STORAGE, type FileStorage } from '../modules/content/storage/file-storage';
import { UploadLimiter } from '../modules/content/upload-limiter';
import { pdf, png } from './fixtures/files';
import { bootApp, login, resetDatabase, TEST_FILE_DIR, testConfig } from './helpers';
import { clock } from '../common/clock';

const DAY = 24 * 60 * 60 * 1000;

describe('storage limits and purge of deleted files', () => {
  let app: NestExpressApplication;
  let db: DB;
  let lnd: { token: string; userId: string };
  let employee: string;
  const extraApps: NestExpressApplication[] = [];

  beforeAll(async () => {
    ({ db } = await resetDatabase());
    app = await bootApp();
    const l = await login(app, 'lnd');
    lnd = { token: l.token, userId: (l.body as { user: { id: string } }).user.id };
    employee = (await login(app, 'manager.eng')).token;
  });
  afterAll(async () => {
    for (const a of extraApps) await a.close();
    await app.close();
    await db.destroy();
    await rm(TEST_FILE_DIR, { recursive: true, force: true });
  });

  const upload = (a: NestExpressApplication, body: Buffer, filename: string) =>
    request(a.getHttpServer()).post('/api/v1/assets').set({ authorization: `Bearer ${lnd.token}` }).attach('file', body, filename);
  const usage = async (a = app) =>
    (await request(a.getHttpServer()).get('/api/v1/assets/storage').set({ authorization: `Bearer ${lnd.token}` }).expect(200))
      .body as AssetStorageUsage;
  const rejections = async () =>
    (
      await db.selectFrom('audit_logs').select('details').where('action', '=', 'asset.upload_rejected').orderBy('created_at').execute()
    ).map((r) => (r.details as { reason: string }).reason);
  const tempFiles = async () => (await readdir(join(TEST_FILE_DIR, '.tmp')).catch(() => [] as string[])).length;
  const withConfig = async (overrides: Record<string, string>) => {
    const a = await bootApp(testConfig(overrides));
    extraApps.push(a);
    return a;
  };

  it('shows the space the company uses against its quota, to content authors only', async () => {
    const before = await usage();
    expect(before.quotaBytes).toBe(50 * 1024 ** 3);
    const res = await upload(app, pdf(2), 'Space check.pdf').expect(201);
    const after = await usage();
    expect(after.usedBytes - before.usedBytes).toBe((res.body.asset as AssetItem).sizeBytes);
    await request(app.getHttpServer()).get('/api/v1/assets/storage').set({ authorization: `Bearer ${employee}` }).expect(403);

    const unlimited = await withConfig({ STORAGE_QUOTA_GB: '0' });
    expect((await usage(unlimited)).quotaBytes).toBeNull();
  });

  it('refuses uploads past the company quota and records why', async () => {
    const { usedBytes } = await usage();
    const tiny = await withConfig({ STORAGE_QUOTA_GB: String((usedBytes + 100) / 1024 ** 3) });
    const res = await upload(tiny, pdf(3), 'Too much.pdf').expect(409);
    expect(res.body.error.code).toBe('QUOTA_EXCEEDED');
    expect(res.body.error.message).toMatch(/Ask an administrator to raise the limit/);
    expect(await rejections()).toContain('quota_exceeded');
    expect(await tempFiles()).toBe(0);
    expect((await usage()).usedBytes).toBe(usedBytes);
  });

  it('does not let parallel uploads pass the quota together (finding 6)', async () => {
    const files = [1, 2, 3].map((i) => Buffer.concat([pdf(40), Buffer.from(`% copy ${i}\n`, 'latin1')]));
    const size = files[0]!.length;
    const { usedBytes } = await usage();
    // Room for one file and a half: each upload passes the first check on its own, but only one may be stored.
    const tight = await withConfig({ STORAGE_QUOTA_GB: String((usedBytes + Math.floor(size * 1.5)) / 1024 ** 3) });
    const before = (await rejections()).filter((r) => r === 'quota_exceeded').length;
    const results = await Promise.all(files.map((f, i) => upload(tight, f, `Parallel ${i + 1}.pdf`)));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    for (const r of results.filter((x) => x.status === 409)) expect(r.body.error.code).toBe('QUOTA_EXCEEDED');
    expect((await usage()).usedBytes).toBe(usedBytes + size);
    expect((await rejections()).filter((r) => r === 'quota_exceeded').length - before).toBe(2);
    expect(await tempFiles()).toBe(0);
  });

  it('refuses uploads when the disk would drop below the free-space floor', async () => {
    const full = await withConfig({ STORAGE_MIN_FREE_MB: String(1024 * 1024 * 1024) });
    const res = await upload(full, png(), 'chart.png').expect(507);
    expect(res.body.error).toMatchObject({ code: 'STORAGE_FULL', message: 'The server is short of disk space. Ask an administrator.' });
    expect(await rejections()).toContain('storage_full');
    expect(await tempFiles()).toBe(0);

    const health = await request(full.getHttpServer()).get('/health').expect(200);
    expect(health.body.details).toEqual({ filesDiskSpace: 'low', virusScanner: 'off' });
  });

  it('limits uploads in flight per person and always gives the slot back', async () => {
    const limiter = app.get(UploadLimiter);
    const redis = app.get<Redis>(REDIS);
    await upload(app, png(), 'one.png').expect(201);
    expect(await limiter.inFlight(lnd.userId)).toBe(0);
    // A failed upload releases its slot too.
    await upload(app, Buffer.from('MZ\x90\x00binary'), 'setup.exe').expect(422);
    expect(await limiter.inFlight(lnd.userId)).toBe(0);

    // Three uploads already running (as another API process would count them).
    const slots: string[] = [];
    for (let i = 0; i < 3; i++) slots.push((await limiter.acquire(lnd.userId))!);
    expect(slots.every(Boolean)).toBe(true);
    expect(await redis.ttl(`uploads:inflight:${lnd.userId}`)).toBeGreaterThan(0);
    const res = await upload(app, png(), 'four.png').expect(429);
    expect(res.body.error).toMatchObject({ code: 'TOO_MANY_UPLOADS', message: 'Wait for your other uploads to finish.' });
    expect(await limiter.inFlight(lnd.userId)).toBe(3);
    expect(await rejections()).toContain('too_many_uploads');

    for (const slot of slots) await limiter.release(lnd.userId, slot);
    expect(await limiter.inFlight(lnd.userId)).toBe(0);
    await upload(app, png(), 'four.png').expect(201);

    // A slot left behind by a stopped process lapses on its own.
    const key = `uploads:inflight:${lnd.userId}`;
    await redis.zadd(key, Math.floor(Date.now() / 1000) - 1, 'left-behind-1', Math.floor(Date.now() / 1000) - 1, 'left-behind-2', Math.floor(Date.now() / 1000) - 1, 'left-behind-3');
    const fresh = await limiter.acquire(lnd.userId);
    expect(fresh).not.toBeNull();
    expect(await limiter.inFlight(lnd.userId)).toBe(1);
    await limiter.release(lnd.userId, fresh!);
  });

  it('purges files deleted long ago, keeps files a version uses, and can run again safely', async () => {
    const storage = app.get<FileStorage>(FILE_STORAGE);
    const make = async (name: string) => (await upload(app, pdf(1), name).expect(201)).body.asset as AssetItem;
    const old = await make('Old handout.pdf');
    const gone = await make('Already gone.pdf');
    const inVersion = await make('Published handout.pdf');
    const recent = await make('Recently deleted.pdf');
    const kept = await make('Still in library.pdf');
    for (const a of [old, gone, inVersion, recent]) {
      await request(app.getHttpServer()).delete(`/api/v1/assets/${a.id}`).set({ authorization: `Bearer ${lnd.token}` }).expect(204);
    }
    const now = clock.now();
    await db
      .updateTable('content_assets')
      .set({ deleted_at: new Date(now.getTime() - 31 * DAY) })
      .where('id', 'in', [old.id, gone.id, inVersion.id])
      .execute();
    await db.updateTable('content_assets').set({ deleted_at: new Date(now.getTime() - 5 * DAY) }).where('id', '=', recent.id).execute();
    const version = await db.selectFrom('course_versions').select('id').executeTakeFirstOrThrow();
    await db.insertInto('course_version_assets').values({ course_version_id: version.id, asset_id: inVersion.id }).execute();
    const keyOf = async (id: string) =>
      (await db.selectFrom('content_assets').select('storage_key').where('id', '=', id).executeTakeFirstOrThrow()).storage_key;
    await storage.remove(await keyOf(gone.id));
    const usedBefore = (await usage()).usedBytes;

    const first = await purgeDeletedFiles(db, storage, { afterDays: 30, batchSize: 1, now });
    expect(first).toMatchObject({ purged: 2, alreadyMissing: 1, failed: 0, bytes: old.sizeBytes + gone.sizeBytes });

    const exists = async (id: string) =>
      access(storage.localPath(await keyOf(id))).then(
        () => true,
        () => false,
      );
    expect(await exists(old.id)).toBe(false);
    expect(await exists(inVersion.id)).toBe(true);
    expect(await exists(recent.id)).toBe(true);
    expect(await exists(kept.id)).toBe(true);

    const rows = await db.selectFrom('content_assets').select(['id', 'purged_at']).where('id', 'in', [old.id, gone.id, inVersion.id, recent.id]).execute();
    const purged = new Set(rows.filter((r) => r.purged_at).map((r) => r.id));
    expect(purged).toEqual(new Set([old.id, gone.id]));
    expect((await usage()).usedBytes).toBe(usedBefore - old.sizeBytes - gone.sizeBytes);

    const audits = await db.selectFrom('audit_logs').selectAll().where('action', '=', 'asset.purge').execute();
    expect(audits).toHaveLength(2);
    expect(audits.every((a) => a.actor_id === null && a.actor_email === null)).toBe(true);
    expect(audits.find((a) => a.resource_id === gone.id)?.details).toMatchObject({ name: 'Already gone.pdf', fileWasMissing: true });

    // Idempotent: nothing more to do, and nothing is purged twice.
    expect(await purgeDeletedFiles(db, storage, { afterDays: 30, now })).toMatchObject({ purged: 0, failed: 0 });
    expect(await db.selectFrom('audit_logs').select('id').where('action', '=', 'asset.purge').execute()).toHaveLength(2);
    // A purged file is not served, even to content authors.
    await request(app.getHttpServer()).get(`/api/v1/assets/${old.id}/file`).set({ authorization: `Bearer ${lnd.token}` }).expect(404);
  });
});

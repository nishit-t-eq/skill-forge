import type { NestExpressApplication } from '@nestjs/platform-express';
import type { AssetItem, UploadAssetResponse } from '@skillforge/shared';
import { readdir, rm } from 'node:fs/promises';
import { connect, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { docx, mp4, pdf, png } from './fixtures/files';
import { bootApp, login, resetDatabase, TEST_FILE_DIR } from './helpers';

describe('asset library and file serving', () => {
  let app: NestExpressApplication;
  let db: DB;
  const tokens: Record<string, string> = {};
  let learner: { email: string; versionId: string };
  let outsider: string;

  beforeAll(async () => {
    ({ db } = await resetDatabase());
    app = await bootApp();
    for (const who of ['admin', 'lnd', 'manager.eng']) tokens[who] = (await login(app, who)).token;

    const enrolled = await db
      .selectFrom('enrollments as e')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .innerJoin('users as u', 'u.id', 'a.assignee_id')
      .select(['u.email', 'u.id as user_id', 'e.course_version_id'])
      .where('a.status', '=', 'ACTIVE')
      .where('a.deleted_at', 'is', null)
      .executeTakeFirstOrThrow();
    learner = { email: enrolled.email, versionId: enrolled.course_version_id };
    tokens.learner = (await login(app, enrolled.email.split('@')[0]!)).token;

    const other = await db
      .selectFrom('users as u')
      .innerJoin('user_roles as ur', 'ur.user_id', 'u.id')
      .innerJoin('roles as r', 'r.id', 'ur.role_id')
      .select('u.email')
      .where('r.code', '=', 'EMPLOYEE')
      .where('u.status', '=', 'ACTIVE')
      .where('u.id', 'not in', db.selectFrom('assignments').select('assignee_id'))
      .executeTakeFirstOrThrow();
    outsider = other.email.split('@')[0]!;
    tokens.outsider = (await login(app, outsider)).token;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
    await rm(TEST_FILE_DIR, { recursive: true, force: true });
  });

  const http = () => request(app.getHttpServer());
  const auth = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const upload = (who: string, body: Buffer, filename: string) =>
    http().post('/api/v1/assets').set(auth(who)).attach('file', body, filename);
  const auditFor = (action: string) =>
    db.selectFrom('audit_logs').selectAll().where('action', '=', action).orderBy('created_at', 'desc').execute();

  let pdfAsset: AssetItem;
  let videoAsset: AssetItem;

  it('lets content authors upload PDF, video and Word files with their details read from the file', async () => {
    const p = await upload('lnd', pdf(3), 'Git basics.pdf').expect(201);
    pdfAsset = (p.body as UploadAssetResponse).asset;
    expect(pdfAsset).toMatchObject({ name: 'Git basics.pdf', kind: 'PDF', pageCount: 3, usedIn: [] });
    expect(p.body.duplicateOf).toBeNull();

    const v = await upload('admin', mp4(185), 'intro.mp4').expect(201);
    videoAsset = v.body.asset;
    expect(videoAsset).toMatchObject({ kind: 'MP4', durationSeconds: 185 });

    const d = await upload('lnd', docx(), 'handout.docx').expect(201);
    expect(d.body.asset.kind).toBe('DOCX');

    const again = await upload('lnd', pdf(3), 'copy.pdf').expect(201);
    expect(again.body.duplicateOf).toEqual({ id: pdfAsset.id, name: 'Git basics.pdf' });

    const audits = await auditFor('asset.upload');
    expect(audits).toHaveLength(4);

    const list = await http().get('/api/v1/assets?kind=PDF').set(auth('lnd')).expect(200);
    expect((list.body as AssetItem[]).map((a) => a.name).sort()).toEqual(['Git basics.pdf', 'copy.pdf']);
  });

  it('rejects disguised and unsupported files and records the rejection', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const res = await upload('lnd', svg, 'report.pdf').expect(422);
    expect(res.body.error.code).toBe('UNSUPPORTED_FILE');
    await upload('lnd', Buffer.from('MZ\x90\x00binary'), 'setup.exe').expect(422);

    const rejected = await auditFor('asset.upload_rejected');
    expect(rejected.length).toBe(2);
    expect(rejected.map((r) => (r.details as { reason: string }).reason)).toEqual(['unsupported_type', 'unsupported_type']);
  });

  it('keeps uploads and the library away from people without content rights', async () => {
    await upload('manager.eng', png(), 'chart.png').expect(403);
    await http().get('/api/v1/assets').set(auth('learner')).expect(403);
    await http().post('/api/v1/assets').set(auth('lnd')).send({ not: 'a file' }).expect(400);
  });

  it('serves files with byte ranges and safe headers', async () => {
    const full = await http().get(`/api/v1/assets/${videoAsset.id}/file`).set(auth('lnd')).expect(200);
    expect(full.headers['content-type']).toBe('video/mp4');
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(full.headers['x-content-type-options']).toBe('nosniff');
    expect(full.headers['cache-control']).toBe('private, no-store');

    const part = await http()
      .get(`/api/v1/assets/${videoAsset.id}/file`)
      .set(auth('lnd'))
      .set('range', 'bytes=0-9')
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(206);
    expect(part.headers['content-range']).toBe(`bytes 0-9/${videoAsset.sizeBytes}`);
    expect((part.body as Buffer).length).toBe(10);

    await http()
      .get(`/api/v1/assets/${videoAsset.id}/file`)
      .set(auth('lnd'))
      .set('range', `bytes=${videoAsset.sizeBytes + 10}-`)
      .expect(416);
  });

  it('lets an employee open a file only when enrolled in a course version that contains it', async () => {
    await http().get(`/api/v1/assets/${pdfAsset.id}/file`).set(auth('learner')).expect(404);
    await db.insertInto('course_version_assets').values({ course_version_id: learner.versionId, asset_id: pdfAsset.id }).execute();
    await http().get(`/api/v1/assets/${pdfAsset.id}/file`).set(auth('learner')).expect(200);
    await http().get(`/api/v1/assets/${pdfAsset.id}/file`).set(auth('outsider')).expect(404);
    await http().get(`/api/v1/assets/${pdfAsset.id}/file`).expect(401);
  });

  it('accepts the viewing cookie for file reads only', async () => {
    const session = await http().post('/api/v1/assets/file-session').set(auth('learner')).expect(204);
    const cookie = (session.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('sf_fs='))!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Path=\/api\/v1\/assets/);
    const value = cookie.split(';')[0]!;

    await http().get(`/api/v1/assets/${pdfAsset.id}/file`).set('cookie', value).expect(200);
    await http().get(`/api/v1/assets/${videoAsset.id}/file`).set('cookie', value).expect(404);
    await http().get('/api/v1/assets').set('cookie', value).expect(401);
    await http().get('/api/v1/auth/me').set('cookie', value).expect(401);
  });

  it('removes the temporary file when the connection drops half-way through an upload', async () => {
    const server = app.getHttpServer();
    if (!server.listening) await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const boundary = 'sfboundary';
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.pdf"\r\nContent-Type: application/pdf\r\n\r\n`;
    const socket = connect(port, '127.0.0.1');
    await new Promise<void>((r) => socket.once('connect', () => r()));
    socket.write(
      `POST /api/v1/assets HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${tokens.lnd}\r\n` +
        `Content-Type: multipart/form-data; boundary=${boundary}\r\nContent-Length: 10000000\r\n\r\n${head}`,
    );
    socket.write(Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(200_000, 65)]));
    const tmp = join(TEST_FILE_DIR, '.tmp');
    for (let i = 0; i < 50 && (await readdir(tmp).catch(() => [])).length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect((await readdir(tmp)).length).toBeGreaterThan(0); // the upload had started
    socket.destroy();
    for (let i = 0; i < 50 && (await readdir(tmp)).length > 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(await readdir(tmp)).toEqual([]);
    const audits = await auditFor('asset.upload_rejected');
    expect(audits.some((a) => JSON.stringify(a.details).includes('interrupted'))).toBe(true);
  });

  it('ends the viewing cookie at sign-out', async () => {
    const res = await http().post('/api/v1/auth/logout').set(auth('manager.eng')).expect(204);
    const cleared = (res.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('sf_fs='));
    expect(cleared).toMatch(/^sf_fs=;/);
    expect(cleared).toMatch(/Path=\/api\/v1\/assets/);
    expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/);
  });

  it('stops a viewing cookie from opening files as soon as the content role is removed', async () => {
    const session = await http().post('/api/v1/assets/file-session').set(auth('lnd')).expect(204);
    const value = (session.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('sf_fs='))!.split(';')[0]!;
    await http().get(`/api/v1/assets/${videoAsset.id}/file`).set('cookie', value).expect(200);

    const lnd = await db.selectFrom('users').select('id').where('email', 'like', 'lnd@%').executeTakeFirstOrThrow();
    const removed = await db
      .selectFrom('user_roles as ur')
      .innerJoin('roles as r', 'r.id', 'ur.role_id')
      .selectAll('ur')
      .where('ur.user_id', '=', lnd.id)
      .where('r.code', '=', 'LND_ADMIN')
      .executeTakeFirstOrThrow();
    await db.deleteFrom('user_roles').where('user_id', '=', lnd.id).where('role_id', '=', removed.role_id).execute();
    try {
      await http().get(`/api/v1/assets/${videoAsset.id}/file`).set('cookie', value).expect(404);
    } finally {
      await db.insertInto('user_roles').values(removed).execute();
    }
  });

  it('blocks deleting a file that a published course uses and audits the delete of an unused one', async () => {
    const blocked = await http().delete(`/api/v1/assets/${pdfAsset.id}`).set(auth('lnd')).expect(409);
    expect(blocked.body.error.code).toBe('ASSET_IN_USE');

    await http().delete(`/api/v1/assets/${videoAsset.id}`).set(auth('lnd')).expect(204);
    await http().get(`/api/v1/assets/${videoAsset.id}`).set(auth('lnd')).expect(404);
    await http().get(`/api/v1/assets/${videoAsset.id}/file`).set(auth('lnd')).expect(404);
    expect(await auditFor('asset.delete')).toHaveLength(1);
  });
});

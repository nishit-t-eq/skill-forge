import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { bootApp, login, resetDatabase, testConfig } from './helpers';

describe('authentication', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;

  beforeAll(async () => {
    ({ db, users } = await resetDatabase());
    app = await bootApp();
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('reports health of MySQL and Redis', async () => {
    const res = await request(app.getHttpServer()).get('/health').expect(200);
    expect(res.body.checks).toEqual({ mysql: 'up', redis: 'up' });
  });

  it('rejects unknown accounts and other domains', async () => {
    await request(app.getHttpServer()).post('/api/v1/auth/dev-login').send({ email: 'nobody@skillforge.test' }).expect(401);
    await request(app.getHttpServer()).post('/api/v1/auth/dev-login').send({ email: 'ravi@evil.example' }).expect(401);
    const bad = await request(app.getHttpServer()).post('/api/v1/auth/dev-login').send({ email: 'not-an-email' }).expect(400);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('signs in, sets a hardened refresh cookie and returns the session user', async () => {
    const res = await request(app.getHttpServer()).post('/api/v1/auth/dev-login').send({ email: 'RAVI@skillforge.test' }).expect(200);
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!;
    expect(cookie).toMatch(/^sf_rt=/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Path=\/api\/v1\/auth/);
    expect(res.body.user).toMatchObject({ fullName: 'RAVI KUMAR SHAH', roles: ['EMPLOYEE'] });
    expect(res.body.user.permissions).not.toContain('matrix:read');

    const me = await request(app.getHttpServer()).get('/api/v1/auth/me').set('authorization', `Bearer ${res.body.accessToken}`).expect(200);
    expect(me.body.email).toBe('ravi@skillforge.test');
  });

  it('requires a valid access token', async () => {
    await request(app.getHttpServer()).get('/api/v1/auth/me').expect(401);
    const res = await request(app.getHttpServer()).get('/api/v1/auth/me').set('authorization', 'Bearer not.a.token').expect(401);
    expect(res.body.error.code).toBe('TOKEN_INVALID');
  });

  it('rotates refresh tokens and revokes the family when an old token is replayed', async () => {
    const { cookie } = await login(app, 'priya');
    const first = await request(app.getHttpServer()).post('/api/v1/auth/refresh').set('cookie', cookie).expect(200);
    const rotated = (first.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    expect(rotated).not.toBe(cookie);
    expect(first.body.accessToken).toBeTruthy();

    // Replaying the consumed token is treated as theft: it fails and kills the new token too.
    await request(app.getHttpServer()).post('/api/v1/auth/refresh').set('cookie', cookie).expect(401);
    await request(app.getHttpServer()).post('/api/v1/auth/refresh').set('cookie', rotated).expect(401);
  });

  it('rejects refresh from another origin', async () => {
    const { cookie } = await login(app, 'tomas');
    await request(app.getHttpServer()).post('/api/v1/auth/refresh').set('cookie', cookie).set('origin', 'https://evil.example').expect(403);
    await request(app.getHttpServer()).post('/api/v1/auth/refresh').set('cookie', cookie).set('origin', 'http://localhost:5173').expect(200);
  });

  it('logs out by revoking the refresh session', async () => {
    const { cookie, token } = await login(app, 'kiran');
    await request(app.getHttpServer()).post('/api/v1/auth/logout').set('cookie', cookie).set('authorization', `Bearer ${token}`).expect(204);
    await request(app.getHttpServer()).post('/api/v1/auth/refresh').set('cookie', cookie).expect(401);
    const audit = await db.selectFrom('audit_logs').select('action').where('actor_id', '=', users.kiran!).execute();
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['auth.login.dev', 'auth.logout']));
  });

  it('blocks suspended users from signing in and refreshing', async () => {
    const { cookie } = await login(app, 'liam');
    await db.updateTable('users').set({ status: 'SUSPENDED' }).where('id', '=', users.liam!).execute();
    await request(app.getHttpServer()).post('/api/v1/auth/dev-login').send({ email: 'liam@skillforge.test' }).expect(401);
    await request(app.getHttpServer()).post('/api/v1/auth/refresh').set('cookie', cookie).expect(401);
    await db.updateTable('users').set({ status: 'ACTIVE' }).where('id', '=', users.liam!).execute();
  });

  it('hides development login when it is turned off', async () => {
    const off = await bootApp(testConfig({ AUTH_DEV_LOGIN: 'false' }));
    try {
      await request(off.getHttpServer()).post('/api/v1/auth/dev-login').send({ email: 'ravi@skillforge.test' }).expect(404);
      const cfg = await request(off.getHttpServer()).get('/api/v1/auth/config').expect(200);
      expect(cfg.body).toEqual({ devLoginEnabled: false, googleEnabled: true });
    } finally {
      await off.close();
    }
  });

  it('rate limits sign-in attempts per IP', async () => {
    const limited = await bootApp(testConfig({ AUTH_RATE_LIMIT_PER_MINUTE: '3' }));
    try {
      const server = limited.getHttpServer();
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) {
        const r = await request(server).post('/api/v1/auth/dev-login').set('x-forwarded-for', '203.0.113.9').send({ email: 'nobody@skillforge.test' });
        statuses.push(r.status);
      }
      expect(statuses.slice(-1)[0]).toBe(429);
    } finally {
      await limited.close();
    }
  });
});

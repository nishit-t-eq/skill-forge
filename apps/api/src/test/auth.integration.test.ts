import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import type Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REDIS } from '../common/redis';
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
    expect(res.body.checks).toEqual({ mysql: 'up', redis: 'up', files: 'up' });
    expect(res.body.details).toEqual({ filesDiskSpace: 'ok', virusScanner: 'off' });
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

    // Within the grace window a second use is two tabs racing: refused, but nothing is revoked.
    const race = await request(app.getHttpServer()).post('/api/v1/auth/refresh').set('cookie', cookie).expect(409);
    expect(race.body.error.code).toBe('REFRESH_IN_PROGRESS');

    // After the grace window, replaying the consumed token is treated as theft:
    // it fails and kills the newer token in the same family too.
    const redis = app.get<Redis>(REDIS);
    const usedKeys = await redis.keys('sftest:rtused:*');
    for (const k of usedKeys) await redis.set(k.replace(/^sftest:/, ''), String(Date.now() - 60_000), 'KEEPTTL');
    await request(app.getHttpServer()).post('/api/v1/auth/refresh').set('cookie', cookie).expect(401);
    await request(app.getHttpServer()).post('/api/v1/auth/refresh').set('cookie', rotated).expect(401);
  });

  it('survives two tabs refreshing at the same moment', async () => {
    const { cookie } = await login(app, 'omar');
    const [a, b] = await Promise.all([
      request(app.getHttpServer()).post('/api/v1/auth/refresh').set('cookie', cookie),
      request(app.getHttpServer()).post('/api/v1/auth/refresh').set('cookie', cookie),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = a.status === 200 ? a : b;
    const next = (winner.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    await request(app.getHttpServer()).post('/api/v1/auth/refresh').set('cookie', next).expect(200);
  });

  it('binds Google sign-in to the browser that started it', async () => {
    const start = await request(app.getHttpServer()).get('/api/v1/auth/google').expect(302);
    expect(start.headers.location).toMatch(/^https:\/\/accounts\.google\.com\//);
    const bindingCookie = (start.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('sf_oidc='))!;
    expect(bindingCookie).toMatch(/HttpOnly/);
    expect(bindingCookie).toMatch(/Path=\/api\/v1\/auth\/google/);
    const state = new URL(start.headers.location as string).searchParams.get('state');
    // A callback link opened in another browser (no binding cookie) is refused before any token exchange.
    const replay = await request(app.getHttpServer()).get(`/api/v1/auth/google/callback?code=abc&state=${state}`).expect(302);
    expect(replay.headers.location).toBe('http://localhost:5173/auth/callback?error=google_failed');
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
    // ADR-014: the refused sign-in is in the company's audit trail.
    const failed = await db.selectFrom('audit_logs').selectAll().where('action', '=', 'auth.sign_in_failed').where('resource_id', '=', users.liam!).execute();
    expect(failed).toHaveLength(1);
    expect(failed[0]!.actor_email).toBe('liam@skillforge.test');
  });

  it('audits signing out with only the session cookie', async () => {
    const { cookie } = await login(app, 'omar');
    await request(app.getHttpServer()).post('/api/v1/auth/logout').set('cookie', cookie).expect(204);
    const audit = await db.selectFrom('audit_logs').select('action').where('actor_id', '=', users.omar!).where('action', '=', 'auth.logout').execute();
    expect(audit).toHaveLength(1);
    // Signing out with no session changes nothing and is not an error.
    await request(app.getHttpServer()).post('/api/v1/auth/logout').expect(204);
  });

  it('hides development login when it is turned off', async () => {
    const off = await bootApp(testConfig({ AUTH_DEV_LOGIN: 'false' }));
    try {
      await request(off.getHttpServer()).post('/api/v1/auth/dev-login').send({ email: 'ravi@skillforge.test' }).expect(404);
      const cfg = await request(off.getHttpServer()).get('/api/v1/auth/config').expect(200);
      expect(cfg.body).toEqual({ devLoginEnabled: false, googleEnabled: true, passwordLoginEnabled: true });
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

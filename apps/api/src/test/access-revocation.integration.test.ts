import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { bootApp, login, resetDatabase } from './helpers';

type Session = Awaited<ReturnType<typeof login>>;

/**
 * Deactivation, role changes and password resets take effect at once (ADR-030 addendum): access tokens
 * already issued are refused through the per-person `authrev:` marker, not after up to 15 minutes.
 */
describe('immediate revocation of access tokens', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  const s: Record<string, Session> = {};

  beforeAll(async () => {
    ({ db, users } = await resetDatabase());
    app = await bootApp();
    for (const who of ['admin', 'lnd', 'manager.eng', 'manager.sales', 'ravi', 'nina', 'omar']) s[who] = await login(app, who);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const code = (res: request.Response) => (res.body as { error: { code: string } }).error.code;
  const refresh = (cookie: string) => http().post('/api/v1/auth/refresh').set('cookie', cookie);

  it('refuses an offboarded person’s existing access token at once, and their session cannot be renewed', async () => {
    const ravi = s.ravi!;
    await http().get('/api/v1/my/notification-settings').set(bearer(ravi.token)).expect(200);
    await http().post(`/api/v1/people/${users.ravi}/offboard`).set(bearer(s.lnd!.token)).expect(200);

    const refused = await http().get('/api/v1/my/notification-settings').set(bearer(ravi.token)).expect(401);
    expect(code(refused)).toBe('SESSION_REVOKED');
    await http().get('/api/v1/auth/me').set(bearer(ravi.token)).expect(401);
    // What the web does next: renew once. Refresh tokens were revoked and the account is not active.
    await refresh(ravi.cookie).expect(401);
  });

  it('takes manager-only access away at once; one session renewal brings the new roles', async () => {
    const marcus = s['manager.eng']!;
    await http().get('/api/v1/matrix/weekly').set(bearer(marcus.token)).expect(200);
    await http().put(`/api/v1/people/${users.mgrEng}/roles`).set(bearer(s.admin!.token)).send({ roles: [] }).expect(200);

    // The old token still says Manager: refused, so it cannot be used for the rest of its 15 minutes.
    expect(code(await http().get('/api/v1/matrix/weekly').set(bearer(marcus.token)).expect(401))).toBe('SESSION_REVOKED');
    // The session itself stays: renewing gives a token with Employee only.
    const renewed = await refresh(marcus.cookie).expect(200);
    expect(renewed.body.user.roles).toEqual(['EMPLOYEE']);
    expect(renewed.body.user.permissions).not.toContain('matrix:read');
    const token = renewed.body.accessToken as string;
    await http().get('/api/v1/matrix/weekly').set(bearer(token)).expect(403);
    await http().get('/api/v1/my/notification-settings').set(bearer(token)).expect(200);

    // Given back: the Employee-only token ends too, and the next renewal is a Manager again.
    await http().put(`/api/v1/people/${users.mgrEng}/roles`).set(bearer(s.admin!.token)).send({ roles: ['MANAGER'] }).expect(200);
    await http().get('/api/v1/my/notification-settings').set(bearer(token)).expect(401);
    const cookie = (renewed.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('sf_rt='))!.split(';')[0]!;
    const again = await refresh(cookie).expect(200);
    await http().get('/api/v1/matrix/weekly').set(bearer(again.body.accessToken as string)).expect(200);
  });

  it('ends existing access tokens when an admin sets a temporary password', async () => {
    const omar = s.omar!;
    await http().post(`/api/v1/users/${users.omar}/temporary-password`).set(bearer(s.lnd!.token)).expect(200);
    expect(code(await http().get('/api/v1/auth/me').set(bearer(omar.token)).expect(401))).toBe('SESSION_REVOKED');
    await refresh(omar.cookie).expect(401);
  });

  it('leaves everyone else alone', async () => {
    // Nina, the other manager, the admins: tokens issued before all of the above still work.
    await http().get('/api/v1/auth/me').set(bearer(s.nina!.token)).expect(200);
    await http().get('/api/v1/matrix/weekly').set(bearer(s['manager.sales']!.token)).expect(200);
    await http().get('/api/v1/people').set(bearer(s.lnd!.token)).expect(200);
    await http().get('/api/v1/people').set(bearer(s.admin!.token)).expect(200);
    await refresh(s.nina!.cookie).expect(200);
  });
});

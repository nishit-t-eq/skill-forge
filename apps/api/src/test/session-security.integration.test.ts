import type { NestExpressApplication } from '@nestjs/platform-express';
import type Redis from 'ioredis';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { REDIS } from '../common/redis';
import type { DB } from '../db/database';
import { REUSE_GRACE_MAX, RefreshStore } from '../modules/iam/refresh-store';
import { DEFAULT_ROLE_PERMISSIONS } from '@skillforge/shared';
import { bootApp, login, resetDatabase } from './helpers';

/**
 * Fixes from the security review of 2026-12-23 (people, roles, revocation, refresh grace):
 * M1 grace reuse only from the same browser and no split sessions; M2 protected people for password actions;
 * L1 revocation before the commit; L2 the actor's current roles; L3 "sessions valid from"; I2 email changes.
 */
describe('session and people security fixes (review 2026-12-23)', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let redis: Redis;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    ({ db, users } = await resetDatabase());
    app = await bootApp();
    redis = app.get<Redis>(REDIS);
    for (const who of ['admin', 'lnd']) tokens[who] = (await login(app, who)).token;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });
  afterEach(() => vi.restoreAllMocks());

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const code = (res: request.Response) => (res.body as { error: { code: string } }).error.code;
  const BROWSER = 'Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0';
  const OTHER = 'Mozilla/5.0 (Windows NT 10.0) Chrome/150.0';
  const refresh = (cookie: string, userAgent = BROWSER) => http().post('/api/v1/auth/refresh').set('cookie', cookie).set('user-agent', userAgent);
  const cookieOf = (res: request.Response) => (res.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('sf_rt='))!.split(';')[0]!;
  const rolesOf = async (userId: string) =>
    (await db.selectFrom('user_roles as ur').innerJoin('roles as r', 'r.id', 'ur.role_id').select('r.code').where('ur.user_id', '=', userId).execute()).map((r) => r.code).sort();

  describe('M1: refresh grace reuse', () => {
    it('treats a reuse from another browser within the grace window as theft and ends the whole session', async () => {
      const { cookie } = await login(app, 'priya');
      const legit = await refresh(cookie).expect(200);
      // Someone else replays the old cookie seconds later, from another browser.
      const thief = await refresh(cookie, OTHER).expect(401);
      expect(code(thief)).toBe('SESSION_ENDED');
      // The real browser's new token is gone too: the family was revoked.
      expect(code(await refresh(cookieOf(legit)).expect(401))).toBe('SESSION_ENDED');
    });

    it('still lets the same browser reload during a refresh', async () => {
      const { cookie } = await login(app, 'ravi');
      await refresh(cookie).expect(200); // answer lost: the page reloaded
      const again = await refresh(cookie).expect(200);
      await refresh(cookieOf(again)).expect(200);
    });

    it('revokes the session when a second chain from the same parent is rotated', async () => {
      const { cookie } = await login(app, 'omar');
      const first = await refresh(cookie).expect(200);
      const second = await refresh(cookie).expect(200); // grace reuse: a second child of the same parent
      const kept = await refresh(cookieOf(second)).expect(200); // the browser's chain goes on
      // The other child is used later (a copy someone kept): both chains end.
      expect(code(await refresh(cookieOf(first)).expect(401))).toBe('SESSION_ENDED');
      expect(code(await refresh(cookieOf(kept)).expect(401))).toBe('SESSION_ENDED');
    });

    it('keeps the cap on grace reuse, with a counter that always expires', async () => {
      const { cookie } = await login(app, 'sofia');
      const statuses: number[] = [];
      for (let i = 0; i < REUSE_GRACE_MAX + 2; i++) statuses.push((await refresh(cookie)).status);
      expect(statuses.slice(0, REUSE_GRACE_MAX + 1).every((s) => s === 200)).toBe(true);
      expect(statuses[REUSE_GRACE_MAX + 1]).toBe(409);
      const keys = await redis.keys('sftest:rtgrace:*');
      expect(keys.length).toBeGreaterThan(0);
      for (const k of keys) {
        const ttl = await redis.pttl(k.replace(/^sftest:/, ''));
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(10_000);
      }
    });
  });

  describe('M2: password actions follow the protected-person rule', () => {
    it('refuses an L&D Admin who resets or unlocks another L&D Admin, an Auditor or a Super Admin', async () => {
      const peer = await http()
        .post('/api/v1/people')
        .set(as('admin'))
        .send({ email: 'peer.lnd@skillforge.test', fullName: 'PEER LND', roles: ['LND_ADMIN'] })
        .expect(201);
      const peerId = peer.body.person.id as string;
      for (const target of [peerId, users.auditor!, users.admin!]) {
        const res = await http().post(`/api/v1/users/${target}/temporary-password`).set(as('lnd')).expect(403);
        expect(res.body.error.message).toMatch(/^Only a Super Admin can change a person who is/);
        await http().post(`/api/v1/users/${target}/unlock`).set(as('lnd')).expect(403);
      }
      const before = await db.selectFrom('users').select('password_hash').where('id', '=', peerId).executeTakeFirstOrThrow();
      // A Super Admin can; an L&D Admin can for an employee.
      await http().post(`/api/v1/users/${peerId}/temporary-password`).set(as('admin')).expect(200);
      const after = await db.selectFrom('users').select('password_hash').where('id', '=', peerId).executeTakeFirstOrThrow();
      expect(after.password_hash).not.toBe(before.password_hash);
      await http().post(`/api/v1/users/${users.nina}/temporary-password`).set(as('lnd')).expect(200);
    });
  });

  describe('L1: the revocation marker is written before the change commits', () => {
    const failRedisWrites = () => {
      vi.spyOn(redis, 'set').mockRejectedValue(new Error('connect ECONNREFUSED'));
      vi.spyOn(redis, 'multi').mockImplementation(() => {
        throw new Error('connect ECONNREFUSED');
      });
    };

    it('does not save a role change when the marker cannot be written', async () => {
      // The guard reads the marker with GET, which still works; only writes fail.
      failRedisWrites();
      const res = await http().put(`/api/v1/people/${users.mgrSales}/roles`).set(as('admin')).send({ roles: [] }).expect(503);
      expect(code(res)).toBe('AUTH_UNAVAILABLE');
      vi.restoreAllMocks();
      expect(await rolesOf(users.mgrSales!)).toEqual(['EMPLOYEE', 'MANAGER']);
    });

    it('does not deactivate a person when their sessions cannot be ended', async () => {
      failRedisWrites();
      expect(code(await http().post(`/api/v1/people/${users.liam}/offboard`).set(as('lnd')).expect(503))).toBe('AUTH_UNAVAILABLE');
      vi.restoreAllMocks();
      const row = await db.selectFrom('users').select('status').where('id', '=', users.liam!).executeTakeFirstOrThrow();
      expect(row.status).toBe('ACTIVE');
    });

    it('does not set a temporary password when sessions cannot be ended', async () => {
      const before = await db.selectFrom('users').select(['password_hash', 'password_temporary']).where('id', '=', users.kiran!).executeTakeFirstOrThrow();
      failRedisWrites();
      expect(code(await http().post(`/api/v1/users/${users.kiran}/temporary-password`).set(as('lnd')).expect(503))).toBe('AUTH_UNAVAILABLE');
      vi.restoreAllMocks();
      const after = await db.selectFrom('users').select(['password_hash', 'password_temporary']).where('id', '=', users.kiran!).executeTakeFirstOrThrow();
      expect(after).toEqual(before);
    });

    it('does not apply a CSV import that changes roles when the marker cannot be written', async () => {
      const file = Buffer.from('email,full_name,role\r\nkiran@skillforge.test,,MANAGER\r\n');
      const preview = await http().post('/api/v1/users/import/preview').set(as('lnd')).field('createMissing', 'false').attach('file', file, 'people.csv').expect(200);
      failRedisWrites();
      const res = await http()
        .post('/api/v1/users/import/apply')
        .set(as('lnd'))
        .field('createMissing', 'false')
        .field('previewToken', preview.body.previewToken as string)
        .attach('file', file, 'people.csv')
        .expect(503);
      expect(code(res)).toBe('AUTH_UNAVAILABLE');
      vi.restoreAllMocks();
      expect(await rolesOf(users.kiran!)).toEqual(['EMPLOYEE']);
    });
  });

  describe('L2: decisions use the actor’s roles as they are now', () => {
    it('refuses a request from a Super Admin who was demoted after their token was issued', async () => {
      // A second Super Admin signs in, then loses the role by a direct database change (no marker), as if
      // their request had passed the guard just before the demotion committed.
      await http().put(`/api/v1/people/${users.mgrEng}/roles`).set(as('admin')).send({ roles: ['MANAGER', 'SUPER_ADMIN'] }).expect(200);
      const stale = (await login(app, 'manager.eng')).token;
      const superRole = await db.selectFrom('roles').select('id').where('code', '=', 'SUPER_ADMIN').executeTakeFirstOrThrow();
      await db.deleteFrom('user_roles').where('user_id', '=', users.mgrEng!).where('role_id', '=', superRole.id).execute();

      const res = await http().put(`/api/v1/people/${users.omar}/roles`).set(bearer(stale)).send({ roles: ['SUPER_ADMIN'] }).expect(403);
      expect(res.body.error.message).toMatch(/no longer allow/);
      expect(await rolesOf(users.omar!)).toEqual(['EMPLOYEE']);
      await http().post(`/api/v1/people/${users.omar}/offboard`).set(bearer(stale)).expect(403);
    });
  });

  describe('L3: "sessions valid from" closes the refresh race', () => {
    it('refuses a token written by a refresh that raced a sign-out everywhere', async () => {
      const store = app.get(RefreshStore);
      const { cookie } = await login(app, 'nina');
      await refresh(cookie).expect(200);
      // The interleaving the review describes: rotate read the record, then the reset ran, then rotate wrote
      // the next token into the (now deleted) family.
      const record = { familyId: 'raced-family', since: Date.now() - 1000 };
      await store.revokeAllForUser(users.nina!);
      const raced = await store.issue(users.nina!, (await db.selectFrom('users').select('tenant_id').where('id', '=', users.nina!).executeTakeFirstOrThrow()).tenant_id, {
        ...record,
        parent: 'x'.repeat(64),
      });
      expect(code(await refresh(`sf_rt=${encodeURIComponent(raced)}`).expect(401))).toBe('SESSION_ENDED');
      // A new sign-in afterwards works as usual.
      const fresh = await login(app, 'nina');
      await refresh(fresh.cookie).expect(200);
    });

    it('leaves nothing usable when a refresh runs at the same time as a password reset', async () => {
      for (let i = 0; i < 3; i++) {
        const session = await login(app, 'tomas');
        const [renewed] = await Promise.all([
          refresh(session.cookie),
          http().post(`/api/v1/users/${users.tomas}/temporary-password`).set(as('lnd')).expect(200),
        ]);
        if (renewed.status === 200) {
          // Whatever the order, the renewed session and its access token are refused afterwards.
          await refresh(cookieOf(renewed)).expect(401);
          await http().get('/api/v1/auth/me').set(bearer(renewed.body.accessToken as string)).expect(401);
        } else {
          expect(renewed.status).toBe(401);
        }
        await http().get('/api/v1/auth/me').set(bearer(session.token)).expect(401);
      }
    });
  });

  describe('I2: changing a person’s email', () => {
    it('ends their sessions and clears the Google link of the old address', async () => {
      await db.updateTable('users').set({ google_sub: 'google-sub-of-old-address' }).where('id', '=', users.liam!).execute();
      const liam = await login(app, 'liam');
      const res = await http().patch(`/api/v1/people/${users.liam}`).set(as('lnd')).send({ email: 'liam.new@skillforge.test' }).expect(200);
      expect(res.body.googleLinked).toBe(false);
      expect(code(await http().get('/api/v1/auth/me').set(bearer(liam.token)).expect(401))).toBe('SESSION_REVOKED');
      await refresh(liam.cookie).expect(401);
      const row = await db.selectFrom('users').select(['email', 'google_sub']).where('id', '=', users.liam!).executeTakeFirstOrThrow();
      expect(row).toEqual({ email: 'liam.new@skillforge.test', google_sub: null });
      const [audit] = await db.selectFrom('audit_logs').select('details').where('resource_id', '=', users.liam!).where('action', '=', 'user.update').orderBy('id', 'desc').limit(1).execute();
      const details = (typeof audit!.details === 'string' ? JSON.parse(audit!.details) : audit!.details) as Record<string, unknown>;
      expect(details).toMatchObject({ sessionsEnded: true, googleLinkCleared: true });
    });

    it('leaves sessions alone when only other details change', async () => {
      const kiran = await login(app, 'kiran');
      await http().patch(`/api/v1/people/${users.kiran}`).set(as('lnd')).send({ jobTitle: 'Senior Engineer' }).expect(200);
      await http().get('/api/v1/auth/me').set(bearer(kiran.token)).expect(200);
    });
  });

  describe('last active Super Admin', () => {
    it('cannot be demoted or deactivated, even by someone allowed to change Super Admins', async () => {
      // Through the app the rule is normally shadowed: only a Super Admin can change a Super Admin, and nobody
      // changes themselves, so another one always remains. A company that gives L&D Admins role:manage (role
      // permissions are stored per company) can reach it: one L&D Admin, one Super Admin, sequential requests.
      const lndRole = await db.selectFrom('roles').select(['id', 'permissions']).where('code', '=', 'LND_ADMIN').executeTakeFirstOrThrow();
      await db
        .updateTable('roles')
        .set({ permissions: JSON.stringify([...DEFAULT_ROLE_PERMISSIONS.LND_ADMIN, 'role:manage']) as never })
        .where('id', '=', lndRole.id)
        .execute();
      try {
        const lnd = (await login(app, 'lnd')).token;
        const supers = await db
          .selectFrom('user_roles as ur')
          .innerJoin('roles as r', 'r.id', 'ur.role_id')
          .innerJoin('users as u', 'u.id', 'ur.user_id')
          .select('u.id')
          .where('r.code', '=', 'SUPER_ADMIN')
          .where('u.status', '=', 'ACTIVE')
          .execute();
        expect(supers.map((r) => r.id)).toEqual([users.admin]);
        const before = await rolesOf(users.admin!);
        const demote = await http().put(`/api/v1/people/${users.admin}/roles`).set(bearer(lnd)).send({ roles: [] }).expect(409);
        expect(code(demote)).toBe('LAST_SUPER_ADMIN');
        expect(code(await http().post(`/api/v1/people/${users.admin}/offboard`).set(bearer(lnd)).expect(409))).toBe('LAST_SUPER_ADMIN');
        expect(await rolesOf(users.admin!)).toEqual(before);
        expect(before).toContain('SUPER_ADMIN');
      } finally {
        await db.updateTable('roles').set({ permissions: (lndRole.permissions == null ? null : JSON.stringify(lndRole.permissions)) as never }).where('id', '=', lndRole.id).execute();
      }
    });
  });
});

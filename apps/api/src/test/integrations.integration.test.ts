import { createHmac } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { API_KEY_FAILED_CHECKS_PER_MINUTE } from '@skillforge/shared';
import type { BundleSummary, CreatedApiKey, LearnerAttempt, ResourceSyncResponse, TrainingStatusResponse, WeeklyMatrixResponse, WebhookListResponse, WebhookWithSecret } from '@skillforge/shared';
import Redis from 'ioredis';
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { WebhookDispatcher } from '../modules/integrations/webhook-dispatcher';
import { todayInZone } from '../common/company-time';
import { relayBatch } from '../worker/outbox-relay';
import { pdf } from './fixtures/files';
import { enroll, mcq, publishCourse } from './learning-fixtures';
import { bootApp, login, resetDatabase, TEST_REDIS_URL, testConfig } from './helpers';
import { clock } from '../common/clock';

const todayUtc = () => todayInZone('Asia/Kolkata'); // the company date (ADR-030)

interface Received {
  headers: IncomingHttpHeaders;
  body: string;
}

/** A local receiver for webhooks. `reply` decides the status code of each request. */
async function startReceiver() {
  const received: Received[] = [];
  const state = { reply: (_n: number) => 200 };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      const code = state.reply(received.length);
      res.writeHead(code, { 'Content-Type': 'text/plain' });
      res.end(code < 300 ? 'ok' : `failed ${'x'.repeat(2000)}`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks/skillforge`;
  return { received, state, url, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const verify = (secret: string, r: Received) => {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(r.headers['x-skillforge-signature']));
  if (!m) return false;
  return createHmac('sha256', secret).update(`${m[1]}.${r.body}`).digest('hex') === m[2];
};

describe('integration API (ADR-023)', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  const tokens: Record<string, string> = {};
  let receiver: Awaited<ReturnType<typeof startReceiver>>;
  let dispatchNow: Date;
  let dispatcher: WebhookDispatcher;
  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const key = (token: string) => ({ authorization: `Bearer ${token}` });

  const createKey = async (scopes: string[], name = 'Resource system') =>
    (await http().post('/api/v1/admin/api-keys').set(as('admin')).send({ name, scopes }).expect(201)).body as CreatedApiKey;

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    app = await bootApp();
    for (const who of ['admin', 'lnd', 'manager.eng', 'omar']) tokens[who] = (await login(app, who)).token;
    receiver = await startReceiver();
    dispatcher = WebhookDispatcher.fromConfig(db, testConfig(), () => dispatchNow);
  });
  afterAll(async () => {
    await receiver.close();
    await app.close();
    await db.destroy();
  });
  beforeEach(async () => {
    receiver.received.length = 0;
    receiver.state.reply = () => 200;
    dispatchNow = clock.now();
    await db.updateTable('domain_events').set({ published_at: clock.now() }).where('published_at', 'is', null).execute();
  });

  describe('API keys', () => {
    it('are created and revoked by a Super Admin only, and the full key is shown once', async () => {
      await http().get('/api/v1/admin/api-keys').set(as('lnd')).expect(403);
      await http().post('/api/v1/admin/api-keys').set(as('lnd')).send({ name: 'X', scopes: ['training-status:read'] }).expect(403);
      await http().post('/api/v1/admin/api-keys').set(as('admin')).send({ name: '', scopes: [] }).expect(400);
      await http().post('/api/v1/admin/api-keys').set(as('admin')).send({ name: 'Old', scopes: ['training-status:read'], expiresOn: '2020-01-01' }).expect(422);

      const created = await createKey(['training-status:read'], 'Attendance system');
      expect(created.token).toMatch(/^sfk_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/);
      expect(created.key).toMatchObject({ name: 'Attendance system', scopes: ['training-status:read'], status: 'ACTIVE', lastUsedAt: null });
      expect(created.token.startsWith(created.key.displayPrefix.slice(0, -1))).toBe(true);

      const list = (await http().get('/api/v1/admin/api-keys').set(as('admin')).expect(200)).body;
      expect(JSON.stringify(list)).not.toContain(created.token);
      const stored = await db.selectFrom('api_keys').selectAll().where('id', '=', created.key.id).executeTakeFirstOrThrow();
      expect(stored.secret_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(stored)).not.toContain(created.token.slice('sfk_0123456789ab_'.length));

      await http().get('/api/v1/integrations/users/omar@skillforge.test/training-status').set(key(created.token)).expect(200);
      const used = (await http().get('/api/v1/admin/api-keys').set(as('admin')).expect(200)).body.keys.find((k: { id: string }) => k.id === created.key.id);
      expect(used.lastUsedAt).not.toBeNull();

      const revoked = (await http().post(`/api/v1/admin/api-keys/${created.key.id}/revoke`).set(as('admin')).expect(200)).body;
      expect(revoked.status).toBe('REVOKED');
      await http().post(`/api/v1/admin/api-keys/${created.key.id}/revoke`).set(as('admin')).expect(409);
      const denied = await http().get('/api/v1/integrations/users/omar@skillforge.test/training-status').set(key(created.token)).expect(401);
      expect(denied.body.error.code).toBe('INVALID_API_KEY');

      const audits = await db.selectFrom('audit_logs').select(['action', 'actor_id']).where('resource_id', '=', created.key.id).orderBy('id').execute();
      expect(audits).toEqual([
        { action: 'api_key.create', actor_id: users.admin },
        { action: 'api_key.revoke', actor_id: users.admin },
      ]);
    });

    it('work only on integration routes within their scopes, never on normal user routes', async () => {
      const { token, key: k } = await createKey(['training-status:read']);
      await http().get('/api/v1/matrix/weekly').set(key(token)).expect(403);
      await http().get('/api/v1/users').set(key(token)).expect(403);
      await http().get('/api/v1/admin/api-keys').set(key(token)).expect(403);
      // Wrong scope.
      await http().post('/api/v1/integrations/resource-sync').set(key(token)).send({ records: [] }).expect(403);
      // A signed-in user cannot use the key-only route.
      expect((await http().get('/api/v1/integrations/users/omar@skillforge.test/training-status').set(as('admin')).expect(401)).body.error.code).toBe('API_KEY_REQUIRED');
      // Made-up, tampered and expired keys.
      await http().get('/api/v1/integrations/users/omar@skillforge.test/training-status').set(key('sfk_nothing')).expect(401);
      await http().get('/api/v1/integrations/users/omar@skillforge.test/training-status').set(key(`${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`)).expect(401);
      await db.updateTable('api_keys').set({ expires_at: new Date(clock.ms() - 1000) }).where('id', '=', k.id).execute();
      await http().get('/api/v1/integrations/users/omar@skillforge.test/training-status').set(key(token)).expect(401);
    });

    it('limit wrong keys per client address before looking them up (finding 4)', async () => {
      const { token } = await createKey(['training-status:read']);
      const route = '/api/v1/integrations/users/omar@skillforge.test/training-status';
      const fromAddress = (ip: string) => ({ 'x-forwarded-for': ip });
      const redis = new Redis(TEST_REDIS_URL);
      const minute = Math.floor(Date.now() / 60000);
      const counters = (ip: string) => [minute, minute + 1].map((w) => `sftest:rl:apikey-fail:${ip}:${w}`);
      try {
        // 29 failed checks already this minute (and the next, so the test does not depend on when the minute turns).
        for (const c of counters('203.0.113.7')) await redis.set(c, String(API_KEY_FAILED_CHECKS_PER_MINUTE - 1), 'EX', 121);
        await http().get(route).set(key('sfk_000000000000_wrongwrongwrongwrongwrongwrongwrongwrongwro')).set(fromAddress('203.0.113.7')).expect(401);
        const limited = await http().get(route).set(key('sfk_nothing')).set(fromAddress('203.0.113.7')).expect(429);
        expect(limited.body.error).toMatchObject({ code: 'RATE_LIMITED' });
        expect(limited.body.error.message).toMatch(/wrong API key/);
        expect(limited.headers['retry-after']).toBe('60');
        // Refused before the lookup: even a good key from that address waits.
        await http().get(route).set(key(token)).set(fromAddress('203.0.113.7')).expect(429);
        // Other addresses are not affected, and good keys do not count as failures.
        await http().get(route).set(key(token)).set(fromAddress('203.0.113.8')).expect(200);
        await http().get(route).set(key('sfk_nothing')).set(fromAddress('203.0.113.8')).expect(401);
        expect(await redis.get(`sftest:rl:apikey-fail:203.0.113.8:${Math.floor(Date.now() / 60000)}`)).toBe('1');
      } finally {
        await redis.del(...counters('203.0.113.7'), ...counters('203.0.113.8'));
        redis.disconnect();
      }
    });

    it('are rate limited per key', async () => {
      const { token, key: k } = await createKey(['training-status:read']);
      const redis = new Redis(TEST_REDIS_URL);
      try {
        // This minute and the next, so the test does not depend on when the minute turns.
        const minute = Math.floor(Date.now() / 60000);
        for (const w of [minute, minute + 1]) await redis.set(`sftest:rl:apikey:${k.id}:${w}`, '120', 'EX', 121);
        const res = await http().get('/api/v1/integrations/users/omar@skillforge.test/training-status').set(key(token)).expect(429);
        expect(res.headers['ratelimit-limit']).toBe('120');
      } finally {
        redis.disconnect();
      }
    });
  });

  describe('resource sync', () => {
    it('updates the Weekly Matrix from a key, with a status per record (spec test case 17)', async () => {
      const { token } = await createKey(['resource-sync:write'], 'Resource system');
      const body = {
        records: [
          {
            employee_email: 'Ravi@skillforge.test',
            week_start: '2026-12-14',
            model: 'FLOATING',
            deployed_hours: 20,
            bench_hours: 20,
            daily_allocations: [
              { date: '2026-12-14', project: 'Northwind Portal', hours: 6 },
              { date: '2026-12-15', project: 'Northwind Portal', hours: 4 },
              { date: '2026-12-15', project: 'Harbor Analytics', hours: 2 },
              { date: '2026-12-16', project: 'Harbor Analytics', hours: 8 },
            ],
          },
          { employee_email: 'nobody@skillforge.test', week_start: '2026-12-14', model: 'BENCH', daily_allocations: [] },
          { employee_email: 'kiran@skillforge.test', week_start: '2026-12-15', model: 'BENCH', daily_allocations: [] },
          { employee_email: 'kiran@skillforge.test', week_start: '2026-12-14', model: 'SOMETIMES', daily_allocations: [], extra: true },
          { employee_email: 'kiran@skillforge.test', week_start: '2026-12-14', model: 'BENCH', daily_allocations: [{ date: '2026-12-14', project: 'A', hours: 20 }, { date: '2026-12-14', project: 'B', hours: 5 }] },
        ],
      };
      const res = (await http().post('/api/v1/integrations/resource-sync').set(key(token)).send(body).expect(200)).body as ResourceSyncResponse;
      expect(res.summary).toEqual({ updated: 1, unknown_employee: 1, invalid: 3, failed: 0 });
      expect(res.results.map((r) => r.status)).toEqual(['updated', 'unknown_employee', 'invalid', 'invalid', 'invalid']);
      expect(res.results[0]).toMatchObject({ index: 0, employee_email: 'ravi@skillforge.test', week_start: '2026-12-14' });
      expect(res.results[0]!.reasons.join(' ')).toContain('bench_hours is not stored');
      expect(res.results[2]!.reasons).toEqual(['week_start 2026-12-15 is not a Monday']);
      expect(res.results[3]!.reasons.join(' ')).toMatch(/model/);
      expect(res.results[4]!.reasons.join(' ')).toContain('more than 24');

      const matrix = (await http().get('/api/v1/matrix/weekly?weekStart=2026-12-14').set(as('admin')).expect(200)).body as WeeklyMatrixResponse;
      const ravi = matrix.rows.find((r) => r.user.id === users.ravi)!;
      expect(ravi.user.resourceModel).toBe('FLOATING');
      expect(ravi.days[0]!.blocks.filter((b) => b.kind === 'PROJECT')).toEqual([{ kind: 'PROJECT', title: 'Northwind Portal', hours: 6 }]);
      expect(ravi.days[1]!.blocks.filter((b) => b.kind === 'PROJECT').map((b) => b.title)).toEqual(['Harbor Analytics', 'Northwind Portal']);
      const benchBefore = ravi.summary.benchHours;

      // The same week again replaces that person's synced allocations.
      const again = { records: [{ ...body.records[0], daily_allocations: [{ date: '2026-12-14', project: 'Northwind Portal', hours: 8 }] }] };
      expect(((await http().post('/api/v1/integrations/resource-sync').set(key(token)).send(again).expect(200)).body as ResourceSyncResponse).summary.updated).toBe(1);
      const rows = await db.selectFrom('resource_allocations').select(['allocation_date', 'project_name', 'hours']).where('user_id', '=', users.ravi!).where('source', '=', 'RESOURCE_SYNC').execute();
      expect(rows).toEqual([{ allocation_date: '2026-12-14', project_name: 'Northwind Portal', hours: 8 }]);
      const after = ((await http().get('/api/v1/matrix/weekly?weekStart=2026-12-14').set(as('admin')).expect(200)).body as WeeklyMatrixResponse).rows.find((r) => r.user.id === users.ravi)!;
      expect(after.summary.benchHours).toBeGreaterThan(benchBefore);

      const audit = await db.selectFrom('audit_logs').selectAll().where('action', '=', 'integration.resource_sync').orderBy('id', 'desc').executeTakeFirstOrThrow();
      expect(audit.actor_id).toBeNull();
      expect(audit.actor_email).toContain('api-key:sfk_');
      expect(audit.details).toMatchObject({ records: 1, updated: 1, apiKey: { name: 'Resource system' } });
    });

    it('replaces a hand-typed row on the same day and project instead of undoing the whole call (ADR-033 S1)', async () => {
      const { token } = await createKey(['resource-sync:write'], 'Resource system');
      await db.deleteFrom('resource_allocations').where('allocation_date', '>=', '2026-12-21').where('allocation_date', '<=', '2026-12-27').execute();
      await db
        .insertInto('resource_allocations')
        .values([
          { id: '00000000-0000-4000-8000-00000000a001', tenant_id: tenantId, user_id: users.ravi!, allocation_date: '2026-12-21', project_name: 'Clash Project', hours: 3, source: 'MANUAL' },
          { id: '00000000-0000-4000-8000-00000000a002', tenant_id: tenantId, user_id: users.ravi!, allocation_date: '2026-12-22', project_name: 'Kept By Hand', hours: 2, source: 'MANUAL' },
        ])
        .execute();
      const body = {
        records: [
          { employee_email: 'ravi@skillforge.test', week_start: '2026-12-21', model: 'FLOATING', daily_allocations: [{ date: '2026-12-21', project: 'clash project', hours: 5 }, { date: '2026-12-21', project: 'Clash Project', hours: 1 }] },
          { employee_email: 'kiran@skillforge.test', week_start: '2026-12-21', model: 'FLOATING', daily_allocations: [{ date: '2026-12-21', project: 'Harbor Analytics', hours: 4 }] },
        ],
      };
      const res = (await http().post('/api/v1/integrations/resource-sync').set(key(token)).send(body).expect(200)).body as ResourceSyncResponse;
      expect(res.summary).toEqual({ updated: 2, unknown_employee: 0, invalid: 0, failed: 0 });
      expect(res.results[0]!.reasons).toContain('replaced the hand-typed row on 2026-12-21 for Clash Project (3 h)');
      const ravi = await db.selectFrom('resource_allocations').select(['allocation_date', 'project_name', 'hours', 'source']).where('user_id', '=', users.ravi!).where('allocation_date', '>=', '2026-12-21').orderBy('allocation_date').execute();
      expect(ravi).toEqual([
        { allocation_date: '2026-12-21', project_name: 'clash project', hours: 6, source: 'RESOURCE_SYNC' },
        { allocation_date: '2026-12-22', project_name: 'Kept By Hand', hours: 2, source: 'MANUAL' },
      ]);
      const kiran = await db.selectFrom('resource_allocations').select(['project_name', 'hours']).where('user_id', '=', users.kiran!).where('allocation_date', '=', '2026-12-21').execute();
      expect(kiran).toEqual([{ project_name: 'Harbor Analytics', hours: 4 }]);
      const audit = await db.selectFrom('audit_logs').selectAll().where('action', '=', 'integration.resource_sync').orderBy('id', 'desc').executeTakeFirstOrThrow();
      expect(audit.details).toMatchObject({ updated: 2, replacedManualRows: 1, replaced: [{ employee_email: 'ravi@skillforge.test', date: '2026-12-21', project: 'Clash Project', hours: 3 }] });
    });

    it('marks only the record that could not be saved as failed; the others are saved (ADR-033 S1)', async () => {
      const { token } = await createKey(['resource-sync:write'], 'Resource system');
      await db.deleteFrom('resource_allocations').where('allocation_date', '>=', '2026-12-28').execute();
      await db.insertInto('resource_allocations').values({ id: '00000000-0000-4000-8000-00000000a003', tenant_id: tenantId, user_id: users.kiran!, allocation_date: '2026-12-30', project_name: 'Synced Before', hours: 2, source: 'RESOURCE_SYNC' }).execute();
      // A rule the database enforces but the record check does not know: stands in for any unexpected error.
      await sql`ALTER TABLE resource_allocations ADD CONSTRAINT chk_test_boom CHECK (project_name <> 'Boom Project')`.execute(db);
      try {
        const body = {
          records: [
            { employee_email: 'ravi@skillforge.test', week_start: '2026-12-28', model: 'FLOATING', daily_allocations: [{ date: '2026-12-28', project: 'Northwind Portal', hours: 4 }] },
            { employee_email: 'kiran@skillforge.test', week_start: '2026-12-28', model: 'FLOATING', daily_allocations: [{ date: '2026-12-28', project: 'Fine First', hours: 1 }, { date: '2026-12-29', project: 'Boom Project', hours: 4 }] },
            { employee_email: 'ravi@skillforge.test', week_start: '2027-01-04', model: 'FLOATING', daily_allocations: [{ date: '2027-01-04', project: 'Northwind Portal', hours: 2 }] },
          ],
        };
        const res = (await http().post('/api/v1/integrations/resource-sync').set(key(token)).send(body).expect(200)).body as ResourceSyncResponse;
        expect(res.summary).toEqual({ updated: 2, unknown_employee: 0, invalid: 0, failed: 1 });
        expect(res.results[1]).toMatchObject({ status: 'failed', employee_email: 'kiran@skillforge.test' });
        expect(res.results[1]!.reasons[0]).toContain('the other records were saved');
        expect(res.results[1]!.reasons[0]).not.toContain('Boom');
        // The failed record is undone as a whole: its earlier delete of the week is rolled back too.
        const kiran = await db.selectFrom('resource_allocations').select('project_name').where('user_id', '=', users.kiran!).where('allocation_date', '>=', '2026-12-28').execute();
        expect(kiran).toEqual([{ project_name: 'Synced Before' }]);
        const ravi = await db.selectFrom('resource_allocations').select(['allocation_date', 'hours']).where('user_id', '=', users.ravi!).where('allocation_date', '>=', '2026-12-28').orderBy('allocation_date').execute();
        expect(ravi).toEqual([{ allocation_date: '2026-12-28', hours: 4 }, { allocation_date: '2027-01-04', hours: 2 }]);
        const audit = await db.selectFrom('audit_logs').selectAll().where('action', '=', 'integration.resource_sync').orderBy('id', 'desc').executeTakeFirstOrThrow();
        expect(audit.details).toMatchObject({ records: 3, updated: 2, failed: 1 });
      } finally {
        await sql`ALTER TABLE resource_allocations DROP CHECK chk_test_boom`.execute(db);
      }
    });

    it('sets the resource model from the current week only, whatever order the weeks come in (ADR-033 S1)', async () => {
      const { token } = await createKey(['resource-sync:write'], 'Resource system');
      await db.updateTable('users').set({ resource_model: 'BENCH' }).where('id', '=', users.kiran!).execute();
      const week = (week_start: string, model: string) => ({ employee_email: 'kiran@skillforge.test', week_start, model, daily_allocations: [] });
      // The clock is pinned to Wednesday 2026-12-16, so the current week starts on 2026-12-14.
      const body = { records: [week('2026-12-07', 'DEDICATED'), week('2026-12-14', 'FLOATING'), week('2026-12-21', 'DEDICATED')] };
      const res = (await http().post('/api/v1/integrations/resource-sync').set(key(token)).send(body).expect(200)).body as ResourceSyncResponse;
      expect(res.summary.updated).toBe(3);
      const kiran = await db.selectFrom('users').select('resource_model').where('id', '=', users.kiran!).executeTakeFirstOrThrow();
      expect(kiran.resource_model).toBe('FLOATING');
      // A call without the current week leaves the model alone.
      await http().post('/api/v1/integrations/resource-sync').set(key(token)).send({ records: [week('2026-12-21', 'BENCH')] }).expect(200);
      expect((await db.selectFrom('users').select('resource_model').where('id', '=', users.kiran!).executeTakeFirstOrThrow()).resource_model).toBe('FLOATING');
    });

    it('rejects a malformed call as a whole', async () => {
      const { token } = await createKey(['resource-sync:write']);
      await http().post('/api/v1/integrations/resource-sync').set(key(token)).send({ records: [] }).expect(400);
      await http().post('/api/v1/integrations/resource-sync').set(key(token)).send({ items: [] }).expect(400);
      const tooMany = { records: Array.from({ length: 501 }, () => ({ employee_email: 'ravi@skillforge.test', week_start: '2026-12-14', model: 'BENCH', daily_allocations: [] })) };
      await http().post('/api/v1/integrations/resource-sync').set(key(token)).send(tooMany).expect(400);
    });
  });

  describe('training status', () => {
    it('returns active assignments, today’s training hours and certificates; unknown email is 404', async () => {
      const { token } = await createKey(['training-status:read']);
      const omar = (await http().get('/api/v1/integrations/users/OMAR@skillforge.test/training-status').set(key(token)).expect(200)).body as TrainingStatusResponse;
      expect(omar.employee).toMatchObject({ email: 'omar@skillforge.test', status: 'ACTIVE' });
      expect(omar.date).toBe(todayUtc());
      expect(omar.activeAssignments).toHaveLength(1);
      expect(omar.activeAssignments[0]).toMatchObject({ bundle: { title: expect.stringContaining('ENG-ONBOARD-01') }, reason: 'BENCH', dueDate: '2026-12-18' });
      expect(omar.activeAssignments[0]!.courses.length).toBeGreaterThan(0);
      expect(omar.flaggedExams).toEqual([]);
      const planned = await db
        .selectFrom('learning_schedule_blocks')
        .select('planned_hours')
        .where('user_id', '=', users.omar!)
        .where('schedule_date', '=', todayUtc())
        .where('status', '<>', 'SKIPPED')
        .execute();
      expect(omar.scheduledToday.hours).toBe(planned.reduce((s, p) => s + Number(p.planned_hours), 0));

      const kiran = (await http().get('/api/v1/integrations/users/kiran@skillforge.test/training-status').set(key(token)).expect(200)).body as TrainingStatusResponse;
      expect(kiran.certificates).toHaveLength(1);
      expect(kiran.certificates[0]).toMatchObject({ status: 'VALID', course: { title: expect.any(String) }, verificationUrl: expect.stringContaining('/verify/') });

      await http().get('/api/v1/integrations/users/nobody@skillforge.test/training-status').set(key(token)).expect(404);
    });
  });

  describe('webhooks', () => {
    const addEndpoint = async (events = ['assignment.created', 'assignment.completed', 'certificate.issued']) =>
      (await http().post('/api/v1/admin/webhooks').set(as('admin')).send({ name: 'HR system', url: receiver.url, events }).expect(201)).body as WebhookWithSecret;

    afterEach(async () => {
      await db.updateTable('webhook_subscriptions').set({ deleted_at: clock.now(), is_active: 0 }).where('deleted_at', 'is', null).execute();
    });

    it('refuse addresses that are not https or that point inside the network', async () => {
      await http().post('/api/v1/admin/webhooks').set(as('lnd')).send({ name: 'X', url: receiver.url, events: ['assignment.created'] }).expect(403);
      for (const url of ['http://hooks.skillforge.test/x', 'https://10.1.2.3/hook', 'https://169.254.169.254/latest/meta-data', 'https://[::ffff:192.168.1.5]/x', 'https://user:pw@hooks.skillforge.test/', 'ftp://hooks.skillforge.test/']) {
        const res = await http().post('/api/v1/admin/webhooks').set(as('admin')).send({ name: 'Bad', url, events: ['assignment.created'] });
        expect(res.status, url).toBe(422);
        expect(res.body.error.code).toBe('WEBHOOK_URL_NOT_ALLOWED');
      }
      await http().post('/api/v1/admin/webhooks').set(as('admin')).send({ name: 'Bad', url: receiver.url, events: ['user.deleted'] }).expect(400);
    });

    it('deliver a signed payload and retry on failure (spec test case 16)', async () => {
      const { endpoint, secret } = await addEndpoint();
      expect(secret).toMatch(/^whsec_/);
      expect(JSON.stringify((await http().get('/api/v1/admin/webhooks').set(as('admin')).expect(200)).body)).not.toContain(secret);
      const stored = await db.selectFrom('webhook_subscriptions').select('secret_encrypted').where('id', '=', endpoint.id).executeTakeFirstOrThrow();
      expect(stored.secret_encrypted).not.toContain(secret.slice(6));

      const bundles = (await http().get('/api/v1/bundles').set(as('manager.eng')).expect(200)).body as BundleSummary[];
      const created = await http()
        .post('/api/v1/assignments')
        .set(as('manager.eng'))
        .send({ assigneeIds: [users.kiran!], bundleId: bundles.find((b) => b.title.startsWith('AI-TOOL-USAGE'))!.id, reason: 'BENCH', startDate: '2026-12-21', dueDate: '2027-01-29', hoursPerDay: 2 })
        .expect(201);
      const [assignmentId] = created.body.assignmentIds as string[];

      // The receiver fails first, then accepts.
      receiver.state.reply = (n) => (n === 1 ? 500 : 200);
      await relayBatch(db, [dispatcher.handleEvent]);
      // Relayed again (worker restart): still one delivery.
      const event = await db.selectFrom('domain_events').selectAll().where('event_type', '=', 'assignment.created').where('aggregate_id', '=', assignmentId!).executeTakeFirstOrThrow();
      await dispatcher.handleEvent(event);
      expect(await db.selectFrom('webhook_deliveries').select('id').where('subscription_id', '=', endpoint.id).execute()).toHaveLength(1);

      expect(await dispatcher.sendDue()).toBe(1);
      let d = await db.selectFrom('webhook_deliveries').selectAll().where('subscription_id', '=', endpoint.id).executeTakeFirstOrThrow();
      expect(d).toMatchObject({ status: 'RETRYING', attempts: 1, last_status_code: 500 });
      // The receiver is on a private address (loopback): status code only, never its reply (finding 2).
      expect(d.response_excerpt).toBeNull();
      expect(d.next_retry_at!.getTime() - dispatchNow.getTime()).toBe(60_000);
      // Not due yet.
      expect(await dispatcher.sendDue()).toBe(0);
      dispatchNow = new Date(dispatchNow.getTime() + 61_000);
      expect(await dispatcher.sendDue()).toBe(1);
      d = await db.selectFrom('webhook_deliveries').selectAll().where('subscription_id', '=', endpoint.id).executeTakeFirstOrThrow();
      expect(d).toMatchObject({ status: 'DELIVERED', attempts: 2, last_status_code: 200 });

      expect(receiver.received).toHaveLength(2);
      const [first, second] = receiver.received;
      expect(second!.body).toBe(first!.body);
      expect(verify(secret, second!)).toBe(true);
      expect(verify('whsec_wrong', second!)).toBe(false);
      expect(second!.headers['x-skillforge-event']).toBe('assignment.created');
      expect(second!.headers['x-skillforge-delivery']).toBe(String(d.id));
      const payload = JSON.parse(second!.body);
      expect(payload).toMatchObject({ id: `evt_${event.id}`, type: 'assignment.created', data: { assignment: { id: assignmentId, dueDate: '2027-01-29', employee: { email: 'kiran@skillforge.test' } } } });

      const deliveries = (await http().get(`/api/v1/admin/webhooks/${endpoint.id}/deliveries`).set(as('admin')).expect(200)).body.deliveries;
      expect(deliveries[0]).toMatchObject({ eventType: 'assignment.created', status: 'DELIVERED', statusCode: 200, attempts: 2 });
    });

    it('tell about attempts handed in and held, and about leavers, with little personal data', async () => {
      const { endpoint } = await addEndpoint(['attempt.submitted', 'attempt.flagged', 'user.offboarded']);
      const quiz = await publishCourse(app, tokens.lnd!, {
        title: 'Webhook Quiz',
        files: [{ body: pdf(1), name: 'Notes.pdf', role: 'SUPPLEMENTAL' }],
        questions: [mcq('W1', 'a')],
        test: { shuffle: false, revealRule: 'NEVER', hintsAllowed: false },
      });
      const enrollmentId = await enroll(db, { tenantId, userId: users.omar!, byUserId: users.lnd!, courseId: quiz.courseId });
      const attempt = (await http().post(`/api/v1/my/enrollments/${enrollmentId}/attempts`).set(as('omar')).expect(201)).body as LearnerAttempt;
      await http().put(`/api/v1/my/attempts/${attempt.id}/answers/${attempt.questions[0]!.key}`).set(as('omar')).send({ optionIds: ['b'] }).expect(200);
      await http().post(`/api/v1/my/attempts/${attempt.id}/submit`).set(as('omar')).expect(200);
      await relayBatch(db, [dispatcher.handleEvent]);
      const bodies = async () =>
        (await db.selectFrom('webhook_deliveries').select('body').where('subscription_id', '=', endpoint.id).orderBy('id').execute()).map((d) => JSON.parse(d.body) as { type: string; data: Record<string, unknown> });
      const about = {
        id: attempt.id,
        number: 1,
        submittedAt: expect.any(String) as string,
        course: { id: quiz.courseId, title: 'Webhook Quiz' },
        employee: { id: users.omar, email: 'omar@skillforge.test', fullName: expect.any(String) as string },
      };
      expect(await bodies()).toMatchObject([{ type: 'attempt.submitted', data: { attempt: { ...about, result: 'FAILED' } } }]);

      // A held attempt: attempt.submitted says only PENDING; attempt.flagged says held, never why or the score.
      const event = { tenant_id: tenantId, aggregate_type: 'attempt', aggregate_id: attempt.id, actor_id: null, occurred_at: clock.now(), published_at: null };
      await dispatcher.handleEvent({ ...event, id: 999_101, event_type: 'attempt.submitted', payload: { status: 'VOIDED' } });
      await dispatcher.handleEvent({ ...event, id: 999_102, event_type: 'attempt.flagged', payload: { status: 'NEEDS_REVIEW' } });
      const [, held, flagged] = await bodies();
      expect(held!.data).toEqual({ attempt: { ...about, result: 'PENDING' } });
      expect(flagged!.data).toEqual({ attempt: { ...about, status: 'NEEDS_REVIEW' } });

      await http().post(`/api/v1/people/${users.sofia}/offboard`).set(as('admin')).expect(200);
      await relayBatch(db, [dispatcher.handleEvent]);
      const last = (await bodies()).at(-1)!;
      expect(last).toMatchObject({ type: 'user.offboarded', data: { employee: { id: users.sofia, email: 'sofia@skillforge.test' } } });
      expect(Object.keys(last.data)).toEqual(['employee']);
      expect(await dispatcher.sendDue()).toBe(4);
    });

    it('give up after the last retry, and turn the endpoint off after 50 failures in a row', async () => {
      const { endpoint } = await addEndpoint(['certificate.issued']);
      const cert = await db.selectFrom('certificates').select(['id']).where('user_id', '=', users.kiran!).executeTakeFirstOrThrow();
      receiver.state.reply = () => 503;
      await dispatcher.handleEvent({ id: 999_001, tenant_id: tenantId, aggregate_type: 'certificate', aggregate_id: cert.id, event_type: 'certificate.issued', actor_id: null, occurred_at: clock.now(), payload: {}, published_at: null });
      const payload = JSON.parse((await db.selectFrom('webhook_deliveries').select('body').where('subscription_id', '=', endpoint.id).executeTakeFirstOrThrow()).body);
      expect(payload.data.certificate).toMatchObject({ status: 'VALID', employee: { email: 'kiran@skillforge.test' } });

      // Fifth retry (sixth try) fails: FAILED, no more tries.
      await db.updateTable('webhook_deliveries').set({ attempts: 5 }).where('subscription_id', '=', endpoint.id).execute();
      await db.updateTable('webhook_subscriptions').set({ consecutive_failures: 49 }).where('id', '=', endpoint.id).execute();
      expect(await dispatcher.sendDue()).toBe(1);
      const d = await db.selectFrom('webhook_deliveries').selectAll().where('subscription_id', '=', endpoint.id).executeTakeFirstOrThrow();
      expect(d).toMatchObject({ status: 'FAILED', attempts: 6, last_status_code: 503, next_retry_at: null });

      const list = (await http().get('/api/v1/admin/webhooks').set(as('admin')).expect(200)).body as WebhookListResponse;
      expect(list.endpoints.find((e) => e.id === endpoint.id)).toMatchObject({ active: false, disabledReason: 'TOO_MANY_FAILURES', consecutiveFailures: 50 });
      const audit = await db.selectFrom('audit_logs').selectAll().where('action', '=', 'webhook.auto_disabled').where('resource_id', '=', endpoint.id).executeTakeFirstOrThrow();
      expect(audit.actor_id).toBeNull();

      // New events are not queued for a turned-off endpoint; turning it on again clears the count.
      await dispatcher.handleEvent({ id: 999_002, tenant_id: tenantId, aggregate_type: 'certificate', aggregate_id: cert.id, event_type: 'certificate.issued', actor_id: null, occurred_at: clock.now(), payload: {}, published_at: null });
      expect(await db.selectFrom('webhook_deliveries').select('id').where('subscription_id', '=', endpoint.id).execute()).toHaveLength(1);
      const on = (await http().patch(`/api/v1/admin/webhooks/${endpoint.id}`).set(as('admin')).send({ active: true }).expect(200)).body;
      expect(on).toMatchObject({ active: true, disabledReason: null, consecutiveFailures: 0 });
    });

    it('keep the reply of public receivers only, status code only for private and allow-listed ones (finding 2)', async () => {
      const { endpoint } = await addEndpoint(['assignment.created']);
      receiver.state.reply = () => 500;
      const internal = (await http().post(`/api/v1/admin/webhooks/${endpoint.id}/test`).set(as('admin')).expect(200)).body;
      expect(internal).toMatchObject({ ok: false, statusCode: 500, responseExcerpt: null });
      // The same receiver, treated as if it were on a public address: up to 500 characters of the reply are kept.
      const asPublic = WebhookDispatcher.fromConfig(db, testConfig(), () => dispatchNow, { keepReplyFrom: () => true });
      const outside = await asPublic.sendTest(tenantId, endpoint.id);
      expect(outside).toMatchObject({ ok: false, statusCode: 500 });
      expect(outside.responseExcerpt).toMatch(/^failed x+$/);
      expect(outside.responseExcerpt!.length).toBe(500);
      const deliveries = (await http().get(`/api/v1/admin/webhooks/${endpoint.id}/deliveries`).set(as('admin')).expect(200)).body.deliveries as { responseExcerpt: string | null }[];
      expect(deliveries.map((d) => d.responseExcerpt?.length ?? null)).toEqual([500, null]);
    });

    it('send a test event on request, check the address again at send time, and replace the secret', async () => {
      const { endpoint, secret } = await addEndpoint(['assignment.created']);
      const test = (await http().post(`/api/v1/admin/webhooks/${endpoint.id}/test`).set(as('admin')).expect(200)).body;
      expect(test).toMatchObject({ ok: true, statusCode: 200, responseExcerpt: null });
      expect(receiver.received[0]!.headers['x-skillforge-event']).toBe('webhook.test');
      expect(verify(secret, receiver.received[0]!)).toBe(true);

      const rotated = (await http().post(`/api/v1/admin/webhooks/${endpoint.id}/rotate-secret`).set(as('admin')).expect(200)).body as WebhookWithSecret;
      expect(rotated.secret).not.toBe(secret);
      await http().post(`/api/v1/admin/webhooks/${endpoint.id}/test`).set(as('admin')).expect(200);
      expect(verify(rotated.secret, receiver.received[1]!)).toBe(true);
      expect(verify(secret, receiver.received[1]!)).toBe(false);

      // An address changed behind the app's back (or a host that now points inside) is refused when sending.
      await db.updateTable('webhook_subscriptions').set({ target_url: 'https://10.0.0.7/hook' }).where('id', '=', endpoint.id).execute();
      const blocked = (await http().post(`/api/v1/admin/webhooks/${endpoint.id}/test`).set(as('admin')).expect(200)).body;
      expect(blocked).toMatchObject({ ok: false, statusCode: null });
      expect(blocked.error).toContain('private');
      expect(receiver.received).toHaveLength(2);

      await http().delete(`/api/v1/admin/webhooks/${endpoint.id}`).set(as('admin')).expect(204);
      await http().post(`/api/v1/admin/webhooks/${endpoint.id}/test`).set(as('admin')).expect(404);
      const actions = (await db.selectFrom('audit_logs').select('action').where('resource_id', '=', endpoint.id).orderBy('id').execute()).map((a) => a.action);
      expect(actions).toEqual(['webhook.create', 'webhook.test', 'webhook.rotate_secret', 'webhook.test', 'webhook.test', 'webhook.delete']);
    });
  });
});

import type { NestExpressApplication } from '@nestjs/platform-express';
import type { TrackerSyncOverview } from '@skillforge/shared';
import type Redis from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clock } from '../common/clock';
import { REDIS } from '../common/redis';
import type { DB } from '../db/database';
import type { Actor } from '../common/actor';
import { UnitOfWork } from '../common/unit-of-work';
import { newId } from '../db/ids';
import { HolidayService } from '../modules/calendar/holiday.service';
import { WorkPatternService } from '../modules/calendar/work-pattern.service';
import { TRACKER_CLIENT, TrackerClient } from '../modules/integrations/tracker/tracker-client';
import { RedisRunLock, TrackerScheduler } from '../modules/integrations/tracker/tracker-scheduler';
import { TrackerSync } from '../modules/integrations/tracker/tracker-sync';
import { MatrixService } from '../modules/matrix/matrix.service';
import { TrackerSyncService } from '../modules/integrations/tracker/tracker-sync.service';
import { DEMO_DOMAIN } from '../seed/demo-seed';
import { FAKE_TRACKER_KEY, startFakeTracker, trackerBooking, trackerPerson, trackerProject } from './fake-tracker';
import { bootApp, login, resetDatabase, testConfig } from './helpers';

/**
 * The resource tracker pull (ADR-033) against a fake tracker. The clock is pinned to Wednesday 16 December 2026,
 * so the near window is 14 to 27 December and the full window 7 December 2026 to 14 February 2027.
 */
const at = (local: string) => `${local}@${DEMO_DOMAIN}`;
const PEOPLE = ['ravi', 'priya', 'tomas', 'kiran', 'omar', 'nina', 'sofia', 'liam'];

function trackerData() {
  return {
    people: [
      ...PEOPLE.map((p, i) => trackerPerson(i + 1, at(p), { full_name: p.toUpperCase(), is_active: p !== 'liam' })),
      trackerPerson(99, at('newhire'), { full_name: 'NEW HIRE' }),
    ],
    projects: [trackerProject(10, 'Atlas'), trackerProject(11, 'Cedar', 'On Hold'), trackerProject(12, 'Delta', 'Pipeline')],
    allocations: [
      trackerBooking(100, 1, 10, '2026-12-14', '2026-12-18', { allocated_hours: 4, allocation_percentage: 50 }),
      trackerBooking(101, 1, 10, '2026-12-16', '2026-12-16', { allocated_hours: 2, allocation_percentage: 25 }),
      trackerBooking(102, 4, 11, '2026-12-14', '2026-12-18', { allocated_hours: 8 }),
      trackerBooking(103, 2, 12, '2026-12-14', '2026-12-18', { allocated_hours: 8, booking_status: 'TENTATIVE', hold_until: '2027-01-08' }),
    ],
    leaves: [
      { id: 1, resource_id: 5, date: '2026-12-17', leave_type: 'FULL_DAY', status: 'APPROVED' },
      { id: 2, resource_id: 6, date: '2026-12-18', leave_type: 'HALF_DAY', status: 'APPROVED' },
      { id: 3, resource_id: 3, date: '2026-12-21', leave_type: 'FULL_DAY', status: 'PENDING' },
    ],
    holidays: [
      { id: 1, date: '2026-12-24', name: 'Christmas Eve' },
      { id: 2, date: '2026-12-25', name: 'Christmas Day' },
    ],
  };
}

describe('resource tracker sync (ADR-033)', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tenantId: string;
  let tracker: Awaited<ReturnType<typeof startFakeTracker>>;
  let service: TrackerSyncService;
  const tokens: Record<string, string> = {};
  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });
  const near = { from: '2026-12-14', to: '2026-12-27' };
  const run = (kind: 'NEAR' | 'FULL' | 'MANUAL' = 'NEAR', extra: Record<string, unknown> = {}) =>
    service.sync.run({ tenantId, kind, ...(kind === 'NEAR' ? near : { from: '2026-12-07', to: '2027-02-14' }), startedBy: null, ...extra });
  const synced = (userId: string) =>
    db
      .selectFrom('resource_allocations')
      .select(['allocation_date', 'project_name', 'hours', 'counts_as_work', 'note'])
      .where('user_id', '=', userId)
      .where('source', '=', 'RESOURCE_SYNC')
      .orderBy('allocation_date')
      .orderBy('project_name')
      .execute();
  const state = () => db.selectFrom('tracker_sync_state').selectAll().where('tenant_id', '=', tenantId).executeTakeFirstOrThrow();

  beforeAll(async () => {
    ({ db, users, tenantId } = await resetDatabase());
    tracker = await startFakeTracker(trackerData());
    app = await bootApp(
      testConfig({
        TRACKER_SYNC: 'on',
        TRACKER_SIGN_IN: 'on',
        TRACKER_BASE_URL: tracker.baseUrl,
        TRACKER_API_KEY: FAKE_TRACKER_KEY,
        TRACKER_EMAIL_DOMAIN: DEMO_DOMAIN,
        TRACKER_RETRIES: '0',
        TRACKER_TIMEOUT_MS: '1000',
      }),
    );
    service = app.get(TrackerSyncService);
    for (const who of ['admin', 'lnd', 'liam']) tokens[who] = (await login(app, who)).token;
  });
  afterAll(async () => {
    await app.close();
    await tracker.close();
    await db.destroy();
  });
  beforeEach(() => {
    tracker.state.mode = 'ok';
  });

  it('applies bookings, markers, leave and the current model, and reports problems', async () => {
    const liamCookie = (await login(app, 'liam')).cookie;
    const out = await run();
    expect(out.status).toBe('SUCCEEDED');
    expect(out.counts).toMatchObject({ trackerPeople: 9, matched: 8, unmatchedTracker: 1, leavers: 1, weeksFailed: 0, sessionsEnded: 1 });

    // Same project twice on one day is added up (4 h + 2 h).
    const ravi = await synced(users.ravi!);
    expect(ravi.filter((r) => r.allocation_date === '2026-12-16')).toMatchObject([{ project_name: 'Atlas', hours: 6, counts_as_work: 1 }]);
    // On Hold project and a hold: markers that leave the time free.
    expect((await synced(users.kiran!))[0]).toMatchObject({ project_name: 'Cedar', hours: 8, counts_as_work: 0, note: 'Project On Hold' });
    expect((await synced(users.priya!))[0]).toMatchObject({ project_name: 'Delta', counts_as_work: 0, note: 'Held until 2027-01-08' });
    // Leave: approved full and half days, pending kept but not counted.
    const absences = await db.selectFrom('user_absences').select(['user_id', 'absence_date', 'portion', 'status']).orderBy('absence_date').execute();
    expect(absences).toEqual([
      { user_id: users.omar, absence_date: '2026-12-17', portion: 'FULL', status: 'APPROVED' },
      { user_id: users.nina, absence_date: '2026-12-18', portion: 'HALF', status: 'APPROVED' },
      { user_id: users.tomas, absence_date: '2026-12-21', portion: 'FULL', status: 'PENDING' },
    ]);
    // Models from the current week: no counted booking this week = BENCH; a counted booking keeps the tracker model.
    const models = Object.fromEntries((await db.selectFrom('users').select(['id', 'resource_model']).execute()).map((u) => [u.id, u.resource_model]));
    expect(models[users.ravi!]).toBe('FLOATING');
    expect(models[users.kiran!]).toBe('BENCH');
    expect(models[users.admin!]).toBe('UNASSIGNED');

    // The leaver's sessions ended once; SkillForge's own status is unchanged.
    const liam = await db.selectFrom('users').select(['status', 'tracker_inactive_since', 'tracker_person_id']).where('id', '=', users.liam!).executeTakeFirstOrThrow();
    expect(liam.status).toBe('ACTIVE');
    expect(liam.tracker_inactive_since).not.toBeNull();
    expect(liam.tracker_person_id).toBe(8);
    await http().post('/api/v1/auth/refresh').set('cookie', liamCookie).expect(401);

    // Holidays are only compared until adopted.
    const overview = (await http().get('/api/v1/tracker-sync').set(as('admin')).expect(200)).body as TrackerSyncOverview;
    expect(overview.settings).toMatchObject({ sync: 'on', signIn: 'on', keySet: true });
    expect(JSON.stringify(overview)).not.toContain(FAKE_TRACKER_KEY);
    expect(overview.holidayComparison?.trackerOnly).toEqual([{ date: '2026-12-24', name: 'Christmas Eve' }]);
    expect(overview.problems.map((p) => `${p.kind}:${p.email ?? ''}`)).toEqual(
      expect.arrayContaining([`UNMATCHED_TRACKER_PERSON:${at('newhire')}`, `TRACKER_LEAVER:${at('liam')}`, `DUPLICATE_BOOKING:${at('ravi')}`, `NOT_COUNTED:${at('kiran')}`, `HELD:${at('priya')}`]),
    );
    expect(await db.selectFrom('public_holidays').select('holiday_date').where('holiday_date', '=', '2026-12-24').executeTakeFirst()).toBeUndefined();

    // One audit entry per run, with counts (not one per row).
    const audits = await db.selectFrom('audit_logs').select(['action', 'details']).where('action', '=', 'tracker_sync.run').execute();
    expect(audits).toHaveLength(1);
    expect((audits[0]!.details as { counts: Record<string, number> }).counts.matched).toBe(8);
  });

  it('skips unchanged weeks, and never ends a leaver\'s sessions twice', async () => {
    const out = await run();
    expect(out.status).toBe('SUCCEEDED');
    expect(out.counts).toMatchObject({ weeksWritten: 0, sessionsEnded: 0 });
    expect(out.counts.weeksUnchanged).toBeGreaterThan(0);
  });

  it('shows leave and markers in the weekly matrix', async () => {
    const body = (await http().get('/api/v1/matrix/weekly?weekStart=2026-12-14').set(as('admin')).expect(200)).body as {
      rows: { user: { id: string }; days: { date: string; capacityHours: number; markers?: { kind: string }[] }[] }[];
      trackerData?: { stale: boolean };
    };
    const row = (id: string) => body.rows.find((r) => r.user.id === id)!;
    expect(row(users.omar!).days.find((d) => d.date === '2026-12-17')!.capacityHours).toBe(0);
    expect(row(users.nina!).days.find((d) => d.date === '2026-12-18')!.capacityHours).toBe(4);
    expect(row(users.kiran!).days[0]!.markers?.[0]?.kind).toBe('NOT_COUNTED');
    expect(body.trackerData).toMatchObject({ stale: false });
  });

  it('adopts the tracker holidays on request and makes the holiday screen read-only', async () => {
    expect((await http().get('/api/v1/holidays/source').set(as('lnd')).expect(200)).body).toEqual({ managedByTracker: true, adoptedAt: null });
    const refused = await http().post('/api/v1/holidays').set(as('lnd')).send({ date: '2027-01-26', name: 'Republic Day' }).expect(409);
    expect(refused.body.error.code).toBe('HOLIDAYS_MANAGED_IN_TRACKER');
    await http().post('/api/v1/tracker-sync/adopt-holidays').set(as('admin')).expect(204);
    const out = await run();
    expect(out.counts).toMatchObject({ holidaysAdded: 1, holidaysRemoved: 0 });
    const added = await db.selectFrom('public_holidays').select(['name', 'source']).where('holiday_date', '=', '2026-12-24').executeTakeFirstOrThrow();
    expect(added).toEqual({ name: 'Christmas Eve', source: 'RESOURCE_SYNC' });
    expect((await http().get('/api/v1/holidays/source').set(as('lnd')).expect(200)).body.adoptedAt).not.toBeNull();
  });

  it('fails cleanly when the tracker is down, malformed or in another time zone, and changes nothing', async () => {
    const before = await synced(users.ravi!);
    for (const [mode, text] of [
      ['down', 'error (503)'],
      ['malformed', 'is not JSON'],
      ['wrong-shape', 'does not match the contract'],
    ] as const) {
      tracker.state.mode = mode;
      const out = await run();
      expect(out.status).toBe('FAILED');
      expect(out.error).toContain(text);
    }
    tracker.state.mode = 'ok';
    tracker.state.data.timezone = 'Europe/London';
    expect((await run()).error).toContain('dates would shift');
    tracker.state.data.timezone = undefined;
    expect(await synced(users.ravi!)).toEqual(before);
    expect((await state()).consecutive_failures).toBe(4);
    expect((await run()).status).toBe('SUCCEEDED');
    expect((await state()).consecutive_failures).toBe(0);
  });

  it('stops after a refused key or a rate limit until the admin resumes or the wait is over', async () => {
    const scheduler = new TrackerScheduler(db, service.sync, new RedisRunLock(app.get<Redis>(REDIS)));
    tracker.state.mode = 'key-refused';
    expect((await run()).errorKind).toBe('key_refused');
    expect((await state()).key_refused_at).not.toBeNull();
    expect((await scheduler.tick())[0]).toMatchObject({ ran: null, skipped: 'key refused' });
    await http().post('/api/v1/tracker-sync/resume').set(as('admin')).expect(204);
    tracker.state.mode = 'rate-limited';
    expect((await run()).errorKind).toBe('rate_limited');
    expect((await scheduler.tick())[0]).toMatchObject({ ran: null, skipped: 'rate limited' });
    await http().post('/api/v1/tracker-sync/resume').set(as('admin')).expect(204);
    expect(await db.selectFrom('audit_logs').select('action').where('action', 'in', ['tracker_sync.resumed']).execute()).toHaveLength(2);
  });

  it('runs the full window when due, then the near window, and nothing while paused', async () => {
    const scheduler = new TrackerScheduler(db, service.sync, new RedisRunLock(app.get<Redis>(REDIS)));
    await db.deleteFrom('tracker_sync_runs').execute();
    expect((await scheduler.tick())[0]).toMatchObject({ ran: 'FULL' });
    expect(tracker.planCalls().at(-1)!.query).toEqual({ from: '2026-12-07', to: '2027-02-14' });
    expect((await scheduler.tick())[0]).toMatchObject({ ran: null, skipped: 'not due' });
    clock.pin(new Date(clock.ms() + 6 * 60_000));
    expect((await scheduler.tick())[0]).toMatchObject({ ran: 'NEAR' });
    expect(tracker.planCalls().at(-1)!.query).toEqual(near);
    await http().post('/api/v1/tracker-sync/pause').set(as('admin')).expect(204);
    clock.pin(new Date(clock.ms() + 6 * 60_000));
    expect((await scheduler.tick())[0]).toMatchObject({ ran: null, skipped: 'paused' });
    await http().post('/api/v1/tracker-sync/resume').set(as('admin')).expect(204);
    clock.pin('2026-12-16T10:00:00Z');
  });

  it('holds back a run that would wipe most people (safety brake) until a Super Admin applies it once', async () => {
    const saved = tracker.state.data.people;
    tracker.state.data.people = [saved[0]!];
    const braked = await run('MANUAL');
    expect(braked.status).toBe('BRAKED');
    expect(braked.error).toContain('Fewer than half');
    expect((await synced(users.kiran!)).length).toBeGreaterThan(0);
    await http().post('/api/v1/tracker-sync/apply-braked').set(as('admin')).expect(204);
    expect((await state()).brake_override_kind).toBe('MATCHING');
    expect((await run('MANUAL')).status).toBe('SUCCEEDED');
    expect((await state()).brake_override_kind).toBeNull();
    tracker.state.data.people = saved;
    expect((await run('MANUAL', { force: true })).status).toBe('SUCCEEDED');
    expect(await db.selectFrom('audit_logs').select('action').where('action', '=', 'tracker_sync.brake_override').execute()).toHaveLength(1);
  });

  it('starts Sync now in the background and refuses a second one while a run holds the lock', async () => {
    const res = await http().post('/api/v1/tracker-sync/sync-now').set(as('admin')).expect(202);
    expect(res.body.status).toBe('RUNNING');
    let run: { status: string } | undefined;
    for (let i = 0; i < 50; i++) {
      run = await db.selectFrom('tracker_sync_runs').select('status').where('id', '=', res.body.runId).executeTakeFirst();
      if (run && run.status !== 'RUNNING') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(run?.status).toBe('SUCCEEDED');
    const redis = app.get<Redis>(REDIS);
    await redis.set(`lock:tracker-sync:${tenantId}`, 'someone-else', 'PX', 5000);
    try {
      expect((await http().post('/api/v1/tracker-sync/sync-now').set(as('admin')).expect(409)).body.error.code).toBe('SYNC_RUNNING');
    } finally {
      await redis.del(`lock:tracker-sync:${tenantId}`);
    }
  });

  it('marks a run cut off by a restart as failed at the next run', async () => {
    await db
      .insertInto('tracker_sync_runs')
      .values({ id: '00000000-0000-7000-8000-00000000dead', tenant_id: tenantId, kind: 'FULL', window_from: '2026-12-07', window_to: '2027-02-14', status: 'RUNNING', started_at: clock.now() })
      .execute();
    await run();
    const cut = await db.selectFrom('tracker_sync_runs').select(['status', 'error_message']).where('id', '=', '00000000-0000-7000-8000-00000000dead').executeTakeFirstOrThrow();
    expect(cut.status).toBe('FAILED');
    expect(cut.error_message).toContain('Stopped before it finished');
  });

  it('queues the backfill in four-week pieces', async () => {
    const res = await http().post('/api/v1/tracker-sync/backfill').set(as('admin')).send({}).expect(200);
    expect(res.body).toEqual({ from: '2025-12-29', until: '2026-12-06' });
    const scheduler = new TrackerScheduler(db, service.sync, new RedisRunLock(app.get<Redis>(REDIS)));
    clock.pin('2026-12-16T10:30:00Z');
    const tick = (await scheduler.tick())[0]!;
    // The near or full run comes first when due; then the backfill piece.
    const kinds = [tick.ran];
    if (tick.ran !== 'BACKFILL') {
      clock.pin('2026-12-16T10:31:30Z');
      kinds.push((await scheduler.tick())[0]!.ran);
    }
    expect(kinds).toContain('BACKFILL');
    expect(tracker.planCalls().at(-1)!.query).toEqual({ from: '2025-12-29', to: '2026-01-25' });
    expect((await state()).backfill_next).toBe('2026-01-26');
    clock.pin('2026-12-16T10:00:00Z');
  });

  it('is for Super Admins for the whole company only', async () => {
    await http().get('/api/v1/tracker-sync').set(as('lnd')).expect(403);
    await http().post('/api/v1/tracker-sync/sync-now').set(as('lnd')).expect(403);
  });

  it('does nothing for another company on the same installation (review H3)', async () => {
    const other = newId();
    await db.insertInto('tenants').values({ id: other, name: 'Other Co', primary_domain: 'other.test', settings: '{}' }).execute();
    const actor = {
      userId: users.admin!,
      tenantId: other,
      email: 'boss@other.test',
      roles: [{ code: 'SUPER_ADMIN', scopeType: 'TENANT', scopeId: null }],
      permissions: ['integration:manage'],
    } as unknown as Actor;
    const meta = { ip: '127.0.0.1', userAgent: 'test' };
    for (const call of [
      () => service.overview(actor),
      () => service.syncNow(actor, meta),
      () => service.adoptHolidays(actor, meta),
      () => service.startBackfill(actor, false, meta),
      () => service.applyBrakedOnce(actor, meta),
      () => service.setLocalAccount(actor, at('ravi'), true, false, meta),
    ]) {
      await expect(call()).rejects.toMatchObject({ status: 404 });
    }
    const out = await service.sync.run({ tenantId: other, kind: 'MANUAL', from: '2026-12-07', to: '2027-02-14', startedBy: null });
    expect(out).toMatchObject({ status: 'FAILED', error: expect.stringContaining('belongs to the company') });
    expect(await (app.get(MatrixService) as unknown as { trackerDataAge(t: string): Promise<unknown> }).trackerDataAge(other)).toBeNull();
    expect(await app.get(HolidayService).source(other)).toEqual({ managedByTracker: false, adoptedAt: null });
  });

  it('retries a leaver whose sessions could not be ended, and saves nothing for them meanwhile (review H2)', async () => {
    const sofia = tracker.state.data.people.find((p) => p.email === at('sofia'))!;
    sofia.is_active = false;
    const sofiaSession = await login(app, 'sofia');
    try {
      const redisDown = new TrackerSync(db, app.get(UnitOfWork), service.settings, TrackerClient.fromSettings(service.settings), app.get(WorkPatternService), async () => {
        throw new Error('Redis down');
      });
      const first = await redisDown.run({ tenantId, kind: 'NEAR', ...near, startedBy: null });
      expect(first.counts).toMatchObject({ sessionsNotEnded: 1, sessionsEnded: 0 });
      expect((await db.selectFrom('users').select('tracker_inactive_since').where('id', '=', users.sofia!).executeTakeFirstOrThrow()).tracker_inactive_since).toBeNull();
      const problems = (await db.selectFrom('tracker_sync_runs').select('problems').where('id', '=', first.runId).executeTakeFirstOrThrow()).problems as { kind: string }[];
      expect(problems.map((p) => p.kind)).toContain('SESSIONS_NOT_ENDED');
      const second = await run();
      expect(second.counts).toMatchObject({ sessionsEnded: 1 });
      expect((await db.selectFrom('users').select('tracker_inactive_since').where('id', '=', users.sofia!).executeTakeFirstOrThrow()).tracker_inactive_since).not.toBeNull();
      await http().post('/api/v1/auth/refresh').set('cookie', sofiaSession.cookie).expect(401);
    } finally {
      sofia.is_active = true;
      await run();
    }
    expect((await db.selectFrom('users').select('tracker_inactive_since').where('id', '=', users.sofia!).executeTakeFirstOrThrow()).tracker_inactive_since).toBeNull();
  });

  it('treats a linked person deleted from the tracker as inactive and keeps the link (review H2)', async () => {
    const saved = tracker.state.data.people;
    tracker.state.data.people = saved.filter((p) => p.email !== at('tomas'));
    const tomasSession = await login(app, 'tomas');
    try {
      const out = await run();
      expect(out.status).toBe('SUCCEEDED');
      const tomas = await db.selectFrom('users').select(['tracker_inactive_since', 'tracker_person_id']).where('id', '=', users.tomas!).executeTakeFirstOrThrow();
      expect(tomas.tracker_person_id).toBe(3);
      expect(tomas.tracker_inactive_since).not.toBeNull();
      await http().post('/api/v1/auth/refresh').set('cookie', tomasSession.cookie).expect(401);
    } finally {
      tracker.state.data.people = saved;
    }
    await run();
    expect((await db.selectFrom('users').select('tracker_inactive_since').where('id', '=', users.tomas!).executeTakeFirstOrThrow()).tracker_inactive_since).toBeNull();
  });

  it('compares bookings for the same dates, so a held-back near run is released by one reviewed Sync now (reviews M5, L4, H2)', async () => {
    const extra = [3, 5, 6, 7].map((id, i) => trackerBooking(200 + i, id, 10, '2026-12-14', '2026-12-18', { allocated_hours: 2, allocation_percentage: 25 }));
    tracker.state.data.allocations.push(...extra);
    expect((await run()).status).toBe('SUCCEEDED');
    // Nothing is held back: "Apply anyway" has nothing to apply.
    expect((await http().post('/api/v1/tracker-sync/apply-braked').set(as('admin')).expect(409)).body.error.code).toBe('NOTHING_HELD_BACK');
    tracker.state.data.allocations = tracker.state.data.allocations.filter((a) => !(extra as Record<string, unknown>[]).includes(a));
    const nina = tracker.state.data.people.find((p) => p.email === at('nina'))!;
    nina.is_active = false;
    try {
      const braked = await run();
      expect(braked).toMatchObject({ status: 'BRAKED' });
      expect(braked.error).toContain('Counted booking days for these dates would drop');
      // Leavers are still handled while bookings are held back.
      expect((await db.selectFrom('users').select('tracker_inactive_since').where('id', '=', users.nina!).executeTakeFirstOrThrow()).tracker_inactive_since).not.toBeNull();
      expect((await run()).status).toBe('BRAKED');
      const overview = (await http().get('/api/v1/tracker-sync').set(as('admin')).expect(200)).body as TrackerSyncOverview;
      expect(overview.state.heldBack).toBe(true);
      // The review is tied to that kind of brake and expires.
      await http().post('/api/v1/tracker-sync/apply-braked').set(as('admin')).expect(204);
      await db.updateTable('tracker_sync_state').set({ brake_override_until: new Date(clock.ms() - 1000) }).where('tenant_id', '=', tenantId).execute();
      expect((await run('MANUAL')).status).toBe('BRAKED');
      await http().post('/api/v1/tracker-sync/apply-braked').set(as('admin')).expect(204);
      expect((await run('MANUAL')).status).toBe('SUCCEEDED');
      expect((await state()).brake_override_kind).toBeNull();
      // The near run now compares with what is stored for its dates.
      expect((await run()).status).toBe('SUCCEEDED');
    } finally {
      nina.is_active = true;
      await run();
    }
  });

  it('holds back a run that would remove adopted holidays, and audits holiday changes (review M4)', async () => {
    const saved = tracker.state.data.holidays;
    tracker.state.data.holidays = [];
    try {
      const out = await run();
      expect(out).toMatchObject({ status: 'BRAKED' });
      expect(out.error).toContain('remove 2 holidays');
      expect(await db.selectFrom('public_holidays').select('holiday_date').where('holiday_date', 'in', ['2026-12-24', '2026-12-25']).execute()).toHaveLength(2);
    } finally {
      tracker.state.data.holidays = saved;
    }
    tracker.state.data.holidays = [saved[0]!, { ...saved[1]!, name: 'Christmas' }];
    try {
      const out = await run();
      expect(out.status).toBe('SUCCEEDED');
      const audit = await db.selectFrom('audit_logs').select('details').where('action', '=', 'tracker_sync.run').where('resource_id', '=', out.runId).executeTakeFirstOrThrow();
      expect((audit.details as { holidayChanges?: unknown }).holidayChanges).toEqual({ added: [], renamed: [{ date: '2026-12-25', from: 'Christmas Day', to: 'Christmas' }], removed: [] });
    } finally {
      tracker.state.data.holidays = saved;
      await run();
    }
  });

  it('sets one bad booking aside, keeps that person-week as stored and applies the rest', async () => {
    await run();
    const raviBefore = await synced(users.ravi!);
    expect(raviBefore.length).toBeGreaterThan(0);
    // Ravi's week gets a new booking and a bad one; Kiran's booking changes. Ravi's week must stay as stored.
    const bad = { ...trackerBooking(300, 1, 10, '2026-12-15', '2026-12-15'), allocation_percentage: 'lots' };
    const extra = trackerBooking(301, 1, 12, '2026-12-14', '2026-12-14', { allocation_percentage: 25 });
    const kiranBooking = tracker.state.data.allocations.find((a) => a.id === 102)!;
    tracker.state.data.allocations.push(bad, extra);
    kiranBooking.allocation_percentage = 50;
    try {
      const out = await run();
      expect(out.status).toBe('SUCCEEDED');
      expect(out.counts).toMatchObject({ rejectedRows: 1, frozenWeeks: 1 });
      expect(await synced(users.ravi!)).toEqual(raviBefore);
      expect((await synced(users.kiran!)).every((r) => Number(r.hours) === 4)).toBe(true);
      const problems = (await db.selectFrom('tracker_sync_runs').select('problems').where('id', '=', out.runId).executeTakeFirstOrThrow()).problems as { kind: string; detail: string }[];
      expect(problems.find((p) => p.kind === 'REJECTED_ROW')?.detail).toContain('Booking 300 set aside');
    } finally {
      tracker.state.data.allocations = tracker.state.data.allocations.filter((a) => a !== bad && a !== extra);
      kiranBooking.allocation_percentage = 100;
    }
    await run();
  });

  it('refuses the whole answer when many rows are outside the contract, so the brake cannot be fooled', async () => {
    await run();
    const before = await synced(users.ravi!);
    const saved = tracker.state.data.allocations;
    tracker.state.data.allocations = saved.map((a) => ({ ...a, booking_status: 'MAYBE' }));
    tracker.state.data.allocations.push(...Array.from({ length: 12 }, (_, i) => ({ ...trackerBooking(400 + i, 1 + (i % 7), 10, '2026-12-14', '2026-12-18'), booking_status: 'MAYBE' })));
    try {
      const out = await run();
      expect(out.status).toBe('FAILED');
      expect(out.error).toContain('booking and leave rows are outside the contract');
      expect(await synced(users.ravi!)).toEqual(before);
    } finally {
      tracker.state.data.allocations = saved;
    }
  });

  it('signs out a linked person whose email becomes empty in the tracker (the tracker leaves them out)', async () => {
    await run();
    const tomas = tracker.state.data.people.find((p) => p.email === at('tomas'))!;
    tomas.email = '';
    try {
      await run();
      const row = await db.selectFrom('users').select(['tracker_inactive_since', 'tracker_person_id']).where('id', '=', users.tomas!).executeTakeFirstOrThrow();
      expect(row).toMatchObject({ tracker_person_id: 3 });
      expect(row.tracker_inactive_since).not.toBeNull();
    } finally {
      tomas.email = at('tomas');
    }
    await run();
  });

  it('stops before writing when the run lost its lock (review L5)', async () => {
    const out = await service.sync.run({ tenantId, kind: 'NEAR', ...near, startedBy: null, force: true, lockLost: () => true });
    expect(out).toMatchObject({ status: 'FAILED', error: expect.stringContaining('lost its lock') });
  });

  it('keeps 30 days of runs, problem lists only on the newest of each kind, and stops a failing backfill (review L10)', async () => {
    await db
      .insertInto('tracker_sync_runs')
      .values({ id: newId(), tenant_id: tenantId, kind: 'NEAR', window_from: '2026-10-05', window_to: '2026-10-18', status: 'SUCCEEDED', started_at: new Date(clock.ms() - 40 * 86_400_000), problems: '[]' })
      .execute();
    const latest = await run();
    expect(await db.selectFrom('tracker_sync_runs').select('id').where('started_at', '<', new Date(clock.ms() - 30 * 86_400_000)).execute()).toHaveLength(0);
    const withProblems = await db.selectFrom('tracker_sync_runs').select('id').where('kind', '=', 'NEAR').where('problems', 'is not', null).execute();
    expect(withProblems.map((r) => r.id)).toEqual([latest.runId]);
    await db.updateTable('tracker_sync_state').set({ backfill_next: '2026-01-05', backfill_until: '2026-03-01', backfill_failures: 2 }).where('tenant_id', '=', tenantId).execute();
    tracker.state.mode = 'down';
    expect((await service.sync.run({ tenantId, kind: 'BACKFILL', from: '2026-01-05', to: '2026-02-01', startedBy: null })).status).toBe('FAILED');
    tracker.state.mode = 'ok';
    const overview = (await http().get('/api/v1/tracker-sync').set(as('admin')).expect(200)).body as TrackerSyncOverview;
    expect(overview.state).toMatchObject({ backfill: null, backfillStopped: true });
  });

  it('rewrites a week whose only synced data was leave that was cancelled (review L11)', async () => {
    await db.deleteFrom('tracker_sync_fingerprints').where('user_id', '=', users.tomas!).execute();
    const saved = tracker.state.data.leaves;
    tracker.state.data.leaves = saved.filter((l) => l.resource_id !== 3);
    try {
      await run();
      expect(await db.selectFrom('user_absences').select('id').where('user_id', '=', users.tomas!).execute()).toHaveLength(0);
    } finally {
      tracker.state.data.leaves = saved;
      await run();
    }
  });

  it('does not list people already offboarded in SkillForge as leavers (review L12)', async () => {
    await db.updateTable('users').set({ status: 'OFFBOARDED' }).where('id', '=', users.liam!).execute();
    try {
      const out = await run();
      const problems = (await db.selectFrom('tracker_sync_runs').select('problems').where('id', '=', out.runId).executeTakeFirstOrThrow()).problems as { kind: string; email: string }[];
      expect(problems.filter((p) => p.kind === 'TRACKER_LEAVER').map((p) => p.email)).not.toContain(at('liam'));
    } finally {
      await db.updateTable('users').set({ status: 'ACTIVE' }).where('id', '=', users.liam!).execute();
    }
  });

  it('gives Sync now its own circuit breaker, apart from sign-in (review I5)', () => {
    const exportClient = (service.sync as unknown as { client: TrackerClient }).client;
    const signInClient = app.get<TrackerClient>(TRACKER_CLIENT);
    expect(exportClient.breaker).not.toBe(signInClient.breaker);
  });
});

describe('resource tracker sync turned off', () => {
  it('runs nothing and leaves the holiday screen editable', async () => {
    await resetDatabase().then(({ db }) => db.destroy());
    const app = await bootApp(testConfig({ TRACKER_EMAIL_DOMAIN: DEMO_DOMAIN }));
    try {
      const admin = (await login(app, 'admin')).token;
      const http = () => request(app.getHttpServer());
      const overview = (await http().get('/api/v1/tracker-sync').set('authorization', `Bearer ${admin}`).expect(200)).body as TrackerSyncOverview;
      expect(overview.settings).toMatchObject({ sync: 'off', signIn: 'off', keySet: false });
      expect((await http().post('/api/v1/tracker-sync/sync-now').set('authorization', `Bearer ${admin}`).expect(409)).body.error.code).toBe('TRACKER_SYNC_OFF');
      expect((await http().get('/api/v1/holidays/source').set('authorization', `Bearer ${admin}`).expect(200)).body).toEqual({ managedByTracker: false, adoptedAt: null });
      expect((await http().get('/api/v1/auth/config').expect(200)).body.trackerSignIn).toBeNull();
    } finally {
      await app.close();
    }
  });
});

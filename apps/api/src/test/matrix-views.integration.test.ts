import type { NestExpressApplication } from '@nestjs/platform-express';
import type { AssignmentListResponse, MatrixFilterOptions, MonthlyMatrixResponse, PersonOverview, ReportPreview, ReviewQueueResponse, WeeklyMatrixResponse } from '@skillforge/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { newId } from '../db/ids';
import { TrackerSyncService } from '../modules/integrations/tracker/tracker-sync.service';
import { DEMO_DOMAIN } from '../seed/demo-seed';
import { seedIntegrityDemo } from '../seed/demo-integrity';
import { FAKE_TRACKER_KEY, startFakeTracker, trackerBooking, trackerPerson, trackerProject } from './fake-tracker';
import { bootApp, login, resetDatabase, testConfig } from './helpers';

const WEEK = '/api/v1/matrix/weekly?weekStart=2026-12-14';
const MONTH = '/api/v1/matrix/monthly?month=2026-12';
const NOBODY = '00000000-0000-4000-8000-000000000000';

/** The Month view, the overview and the filters of the matrix (ADR-035). The clock is Wednesday 16 December 2026. */
describe('matrix month view, overview and filters', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    const seeded = await resetDatabase();
    ({ db, users } = seeded);
    await seedIntegrityDemo(db, seeded);
    app = await bootApp();
    for (const who of ['admin', 'lnd', 'auditor', 'manager.eng', 'manager.sales', 'ravi']) tokens[who] = (await login(app, who)).token;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const get = (who: string, url: string) => request(app.getHttpServer()).get(url).set('authorization', `Bearer ${tokens[who]}`);
  const ids = (body: { rows: { user: { id: string } }[] }) => body.rows.map((r) => r.user.id).sort();
  const of = (...who: string[]) => who.map((w) => users[w]!).sort();
  const overview = (who: string, person: string) => get(who, `/api/v1/matrix/people/${users[person]}/overview`);

  it('shows the same people and the same figures by week as the Week view', async () => {
    for (const who of ['manager.eng', 'manager.sales', 'lnd', 'auditor']) {
      const month = (await get(who, MONTH).expect(200)).body as MonthlyMatrixResponse;
      expect(month.weeks).toEqual(['2026-11-30', '2026-12-07', '2026-12-14', '2026-12-21', '2026-12-28']);
      for (const [i, weekStart] of month.weeks.entries()) {
        const week = (await get(who, `/api/v1/matrix/weekly?weekStart=${weekStart}`).expect(200)).body as WeeklyMatrixResponse;
        expect(month.rows.map((r) => r.user)).toEqual(week.rows.map((r) => r.user));
        expect(month.rows.map((r) => r.weeks[i]!.summary)).toEqual(week.rows.map((r) => r.summary));
      }
    }
    const body = (await get('manager.eng', MONTH)).body as MonthlyMatrixResponse;
    const ravi = body.rows.find((r) => r.user.id === users.ravi)!.weeks[2]!;
    expect(ravi.work.map((w) => w.title)).toEqual(expect.arrayContaining(['Bluefin Analytics', 'Northwind Portal']));
    expect(ravi.summary).toMatchObject({ deployedHours: 24, benchHours: 16 });
    const omar = body.rows.find((r) => r.user.id === users.omar)!.weeks[2]!;
    expect(omar.training.reduce((n, t) => n + t.hours, 0)).toBe(20);
    // People on projects all week are listed like everyone else.
    expect(body.rows.find((r) => r.user.id === users.priya)).toMatchObject({ user: { resourceModel: 'DEDICATED' } });
  });

  it('keeps learners out, and refuses a bad month', async () => {
    for (const url of [MONTH, '/api/v1/matrix/filter-options', `/api/v1/matrix/people/${users.ravi}/overview`]) await get('ravi', url).expect(403);
    await get('lnd', '/api/v1/matrix/monthly?month=2026-13').expect(400);
  });

  it('Flagged lists the people whose open items the viewer sees in the review queue', async () => {
    for (const who of ['manager.eng', 'manager.sales', 'lnd', 'admin']) {
      const queue = (await get(who, '/api/v1/reviews?filter=all&pageSize=100').expect(200)).body as ReviewQueueResponse;
      const open = [...new Set(queue.items.filter((i) => !i.decision).map((i) => i.person.id))].sort();
      expect(ids((await get(who, `${WEEK}&status=FLAGGED`).expect(200)).body)).toEqual(open);
      expect(ids((await get(who, `${MONTH}&status=FLAGGED`).expect(200)).body)).toEqual(open);
    }
    expect(ids((await get('manager.eng', `${WEEK}&status=FLAGGED`)).body)).toEqual(of('tomas', 'priya', 'kiran'));
    // Another team's flags do not show, even by name.
    expect((await get('manager.sales', `${WEEK}&status=FLAGGED&q=tomas`).expect(200)).body.rows).toEqual([]);
  });

  it('refuses Flagged to a read-only viewer, in the matrix and its export', async () => {
    await get('auditor', `${WEEK}&status=FLAGGED`).expect(403);
    await get('auditor', `${MONTH}&status=FLAGGED`).expect(403);
    await get('auditor', '/api/v1/reports/weekly-matrix/export?weekStart=2026-12-14&status=FLAGGED&format=csv').expect(403);
  });

  it('filters by course and bundle, limited to the viewer’s people and combined with the other filters', async () => {
    const options = async (who: string) => (await get(who, '/api/v1/matrix/filter-options').expect(200)).body as MatrixFilterOptions;
    const [all, eng, sales] = [await options('lnd'), await options('manager.eng'), await options('manager.sales')];
    const salesBundle = all.bundles.find((b) => !eng.bundles.some((e) => e.id === b.id))!;
    expect(sales.bundles).toContainEqual(salesBundle);
    expect(all.courses.length).toBeGreaterThanOrEqual(eng.courses.length);

    expect(ids((await get('lnd', `${WEEK}&bundleId=${salesBundle.id}`).expect(200)).body)).toContain(users.sofia);
    expect((await get('manager.eng', `${WEEK}&bundleId=${salesBundle.id}`).expect(200)).body.rows).toEqual([]);

    const omarBundle = await db.selectFrom('assignments').select(['id', 'bundle_id']).where('assignee_id', '=', users.omar!).executeTakeFirstOrThrow();
    const omarCourse = await db.selectFrom('enrollments').select('course_id').where('assignment_id', '=', omarBundle.id).executeTakeFirstOrThrow();
    const byCourse = `courseId=${omarCourse.course_id}`;
    for (const base of [WEEK, MONTH]) {
      const course = ids((await get('manager.eng', `${base}&${byCourse}`).expect(200)).body);
      expect(course).toContain(users.omar);
      expect(ids((await get('manager.eng', `${base}&${byCourse}&bundleId=${omarBundle.bundle_id}&q=omar`).expect(200)).body)).toEqual(of('omar'));
      const flagged = ids((await get('manager.eng', `${base}&${byCourse}&status=FLAGGED`).expect(200)).body);
      expect(flagged).toEqual(course.filter((id) => of('tomas', 'priya', 'kiran').includes(id)));
      expect((await get('lnd', `${base}&courseId=${NOBODY}`).expect(200)).body.rows).toEqual([]);
    }
    await get('lnd', `${WEEK}&courseId=nope`).expect(400);
  });

  it('gives one person’s work and learning together', async () => {
    const body = (await overview('manager.eng', 'ravi').expect(200)).body as PersonOverview;
    expect(body).toMatchObject({ from: '2026-12-14', to: '2027-02-12', trackerSyncOn: false, manager: { fullName: 'MARCUS REID' } });
    expect(body.weeks).toHaveLength(9);
    expect(body.weeks[0]!.summary).toMatchObject({ deployedHours: 24, benchHours: 16 });
    expect(body.projects.find((p) => p.title === 'Northwind Portal')).toMatchObject({ from: '2026-12-14' });
    expect(body.projects.reduce((n, p) => n + p.hours, 0)).toBe(body.totals.deployedHours);
    const omar = (await overview('lnd', 'omar').expect(200)).body as PersonOverview;
    expect(omar.training.length).toBeGreaterThan(0);
    expect(omar.training.reduce((n, t) => n + t.plannedHours, 0)).toBe(omar.totals.trainingHours);
    expect(omar.training.some((t) => t.dueDate === '2026-12-18')).toBe(true);
    await overview('auditor', 'omar').expect(200);
  });

  it('hides the overview of anyone not on the viewer’s matrix', async () => {
    await overview('manager.sales', 'ravi').expect(404);
    await overview('manager.eng', 'mgrEng').expect(404);
    await overview('lnd', 'admin').expect(404);
    await get('lnd', `/api/v1/matrix/people/${NOBODY}/overview`).expect(404);
    await get('lnd', '/api/v1/matrix/people/nope/overview').expect(400);
  });

  it('finds the assignment and the review behind a training block, within the viewer’s scope', async () => {
    const e = await db
      .selectFrom('enrollments as e')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .innerJoin('attempts as t', 't.enrollment_id', 'e.id')
      .select(['e.id', 'a.id as assignment', 't.id as attempt'])
      .where('a.assignee_id', '=', users.tomas!)
      .where('t.status', '=', 'NEEDS_REVIEW')
      .executeTakeFirstOrThrow();
    const assignments = async (who: string) => (await get(who, `/api/v1/assignments?enrollmentId=${e.id}`).expect(200)).body as AssignmentListResponse;
    const reviews = async (who: string) => (await get(who, `/api/v1/reviews?filter=all&enrollmentId=${e.id}`).expect(200)).body as ReviewQueueResponse;
    expect((await assignments('manager.eng')).items.map((i) => i.id)).toEqual([e.assignment]);
    expect((await reviews('manager.eng')).items.map((i) => i.attemptId)).toEqual([e.attempt]);
    expect((await assignments('manager.sales')).items).toEqual([]);
    expect((await reviews('manager.sales')).items).toEqual([]);
    expect((await reviews('auditor')).items).toEqual([]);
    const [seen] = (await assignments('auditor')).items;
    expect(seen!.can).toMatchObject({ change: false, reassign: false, complete: false });
    expect((await assignments('manager.eng')).items[0]!.can.complete).toBe(false);
    expect((await assignments('lnd')).items[0]!.can.complete).toBe(true);
  });

  describe('people with resource model UNASSIGNED', () => {
    const WEEK7 = '/api/v1/matrix/weekly?weekStart=2026-12-07';
    const setModel = (model: 'UNASSIGNED' | 'BENCH') => db.updateTable('users').set({ resource_model: model }).where('id', '=', users.nina!).execute();
    const book = async (who: string, date: string, counts = 1) => {
      const { tenant_id } = await db.selectFrom('users').select('tenant_id').where('id', '=', users[who]!).executeTakeFirstOrThrow();
      await db
        .insertInto('resource_allocations')
        .values({ id: newId(), tenant_id, user_id: users[who]!, allocation_date: date, project_name: 'Test Gap', hours: 6, counts_as_work: counts, source: 'MANUAL' })
        .execute();
    };
    const unbook = () => db.deleteFrom('resource_allocations').where('project_name', '=', 'Test Gap').execute();
    beforeAll(() => setModel('UNASSIGNED'));
    afterAll(async () => {
      await unbook();
      await setModel('BENCH');
    });

    it('are listed only in periods with a booking or planned training', async () => {
      // Nina has training in the week of December 7 and nothing in the demo week.
      expect(ids((await get('manager.eng', WEEK).expect(200)).body)).not.toContain(users.nina);
      const before = (await get('manager.eng', WEEK7).expect(200)).body as WeeklyMatrixResponse;
      expect(before.rows.find((r) => r.user.id === users.nina)).toMatchObject({ user: { resourceModel: 'UNASSIGNED' }, hasOverdue: true });
      const month = (await get('manager.eng', MONTH).expect(200)).body as MonthlyMatrixResponse;
      expect(ids(month)).toContain(users.nina);
      expect(ids((await get('manager.eng', '/api/v1/matrix/monthly?month=2027-02').expect(200)).body)).not.toContain(users.nina);
      await overview('manager.eng', 'nina').expect(404);

      // A booking brings her into the week and the overview; a tentative one too. A weekend booking does not.
      await book('nina', '2026-12-19');
      expect(ids((await get('manager.eng', WEEK).expect(200)).body)).not.toContain(users.nina);
      await overview('manager.eng', 'nina').expect(404);
      for (const counts of [1, 0]) {
        await unbook();
        await book('nina', '2026-12-15', counts);
        expect(ids((await get('manager.eng', WEEK).expect(200)).body)).toContain(users.nina);
        const body = (await overview('manager.eng', 'nina').expect(200)).body as PersonOverview;
        expect(body.projects).toHaveLength(counts);
        expect(body.markers).toHaveLength(1 - counts);
      }
      // Scope is unchanged.
      expect(ids((await get('manager.sales', WEEK).expect(200)).body)).not.toContain(users.nina);
      await overview('manager.sales', 'nina').expect(404);
      await unbook();
    });

    it('bring their bundles into the filter list with them', async () => {
      const bundle = await db.selectFrom('assignments').select('bundle_id').where('assignee_id', '=', users.nina!).executeTakeFirstOrThrow();
      const others = await db.selectFrom('assignments').select('id').where('bundle_id', '=', bundle.bundle_id).where('assignee_id', '<>', users.nina!).execute();
      await db.updateTable('assignments').set({ status: 'CANCELLED' }).where('id', 'in', others.length ? others.map((o) => o.id) : ['']).execute();
      try {
        const bundles = async (period: string) =>
          ((await get('manager.eng', `/api/v1/matrix/filter-options${period}`).expect(200)).body as MatrixFilterOptions).bundles.map((b) => b.id);
        expect(await bundles('?weekStart=2026-12-07')).toContain(bundle.bundle_id);
        expect(await bundles('?month=2026-12')).toContain(bundle.bundle_id);
        expect(await bundles('')).not.toContain(bundle.bundle_id);
      } finally {
        await db.updateTable('assignments').set({ status: 'ACTIVE' }).where('id', 'in', others.length ? others.map((o) => o.id) : ['']).execute();
      }
      await get('lnd', '/api/v1/matrix/filter-options?month=nope').expect(400);
    });

    it('are in the export and the bench report on the same terms, with the Unassigned label', async () => {
      const csv = async () => (await get('lnd', `/api/v1/reports/weekly-matrix/export?weekStart=2026-12-14&format=csv`).expect(200)).text;
      const marcus = (text: string) => text.split('\n').find((l) => l.replace(/"/g, '').startsWith('MARCUS REID'));
      const bench = async () => (await get('lnd', '/api/v1/reports/bench-utilization?from=2026-12-14&to=2026-12-18').expect(200)).body as ReportPreview;
      expect(marcus(await csv())).toBeUndefined();
      expect((await bench()).rows.map((r) => r.employee)).not.toContain('MARCUS REID');
      await book('mgrEng', '2026-12-16');
      expect(marcus(await csv())).toContain('Unassigned');
      expect((await bench()).rows.find((r) => r.employee === 'MARCUS REID')).toMatchObject({ resourceModel: 'Unassigned', projectHours: 6, benchAvailableHours: 34 });
      // A range with no working day keeps the old rule.
      await get('lnd', '/api/v1/reports/bench-utilization?from=2026-12-19&to=2026-12-20').expect(200);
      await unbook();
    });
  });

  it('In progress leaves out people whose planned training is all passed', async () => {
    const list = async (url: string) => ids((await get('manager.eng', `${url}&status=IN_PROGRESS`).expect(200)).body);
    expect(await list(WEEK)).toContain(users.omar);
    const mine = await db.selectFrom('enrollments as e').innerJoin('assignments as a', 'a.id', 'e.assignment_id').select(['e.id', 'e.status']).where('a.assignee_id', '=', users.omar!).execute();
    try {
      await db.updateTable('enrollments').set({ status: 'PASSED' }).where('id', '=', mine[0]!.id).execute();
      expect(await list(WEEK)).toContain(users.omar);
      await db.updateTable('enrollments').set({ status: 'PASSED' }).where('id', 'in', mine.map((e) => e.id)).execute();
      expect(await list(WEEK)).not.toContain(users.omar);
      expect(await list(MONTH)).not.toContain(users.omar);
      expect(ids((await get('manager.eng', WEEK).expect(200)).body)).toContain(users.omar);
    } finally {
      for (const e of mine) await db.updateTable('enrollments').set({ status: e.status }).where('id', '=', e.id).execute();
    }
  });
});

describe('matrix with the resource tracker sync on', () => {
  let app: NestExpressApplication;
  let db: DB;
  let users: Record<string, string>;
  let tracker: Awaited<ReturnType<typeof startFakeTracker>>;
  let token: string;

  beforeAll(async () => {
    let tenantId: string;
    ({ db, users, tenantId } = await resetDatabase());
    const at = (who: string) => `${who}@${DEMO_DOMAIN}`;
    tracker = await startFakeTracker({
      // Everyone but Nina.
      people: ['ravi', 'omar', 'priya', 'tomas', 'kiran', 'sofia', 'liam'].map((who, i) => trackerPerson(i + 1, at(who))),
      projects: [trackerProject(10, 'Atlas'), trackerProject(12, 'Delta', 'Pipeline')],
      allocations: [
        trackerBooking(100, 1, 10, '2026-12-14', '2026-12-18', { allocated_hours: 4, allocation_percentage: 50 }),
        trackerBooking(101, 1, 12, '2026-12-21', '2026-12-22', { allocated_hours: 8, booking_status: 'TENTATIVE', hold_until: '2027-01-08' }),
        trackerBooking(102, 3, 10, '2026-12-07', '2027-02-12', { allocated_hours: 8 }),
      ],
      leaves: [{ id: 1, resource_id: 1, date: '2026-12-23', leave_type: 'FULL_DAY', status: 'APPROVED' }],
    });
    app = await bootApp(
      testConfig({ TRACKER_SYNC: 'on', TRACKER_BASE_URL: tracker.baseUrl, TRACKER_API_KEY: FAKE_TRACKER_KEY, TRACKER_EMAIL_DOMAIN: DEMO_DOMAIN, TRACKER_RETRIES: '0', TRACKER_TIMEOUT_MS: '1000' }),
    );
    const out = await app.get(TrackerSyncService).sync.run({ tenantId, kind: 'FULL', from: '2026-12-07', to: '2027-02-14', startedBy: null });
    expect(out.status).toBe('SUCCEEDED');
    token = (await login(app, 'lnd')).token;
  });
  afterAll(async () => {
    await app.close();
    await tracker.close();
    await db.destroy();
  });
  const get = (url: string) => request(app.getHttpServer()).get(url).set('authorization', `Bearer ${token}`).expect(200);

  it('says which weeks have no loaded work, and who is not in the tracker', async () => {
    const month = (await get(MONTH)).body as MonthlyMatrixResponse;
    expect(month.trackerSyncOn).toBe(true);
    const missing = (who: string) => month.rows.find((r) => r.user.id === users[who])!.weeks.map((w) => w.workMissing ?? null);
    // November 30 is before the loaded weeks. A loaded week with nothing booked (Omar) is real bench time.
    expect(missing('ravi')).toEqual(['NOT_SYNCED', null, null, null, null]);
    expect(missing('omar')).toEqual(['NOT_SYNCED', null, null, null, null]);
    expect(missing('nina')).toEqual(['NOT_SYNCED', 'NOT_IN_TRACKER', 'NOT_IN_TRACKER', 'NOT_IN_TRACKER', 'NOT_IN_TRACKER']);
    expect(month.rows.find((r) => r.user.id === users.priya)!.weeks[2]!.summary.deployedHours).toBe(40);

    const weekly = async (start: string) => ((await get(`/api/v1/matrix/weekly?weekStart=${start}`)).body as WeeklyMatrixResponse).rows.find((r) => r.user.id === users.omar)!;
    expect((await weekly('2026-12-14')).workMissing).toBeUndefined();
    expect((await weekly('2027-03-01')).workMissing).toBe('NOT_SYNCED');
  });

  it('says nothing about the tracker to a company that is not the tracker’s (security review H3)', async () => {
    await db.updateTable('tenants').set({ primary_domain: 'other-company.test' }).execute();
    try {
      const month = (await get(MONTH)).body as MonthlyMatrixResponse;
      expect(month.trackerSyncOn).toBe(false);
      expect(month.rows.flatMap((r) => r.weeks).some((w) => w.workMissing)).toBe(false);
    } finally {
      await db.updateTable('tenants').set({ primary_domain: DEMO_DOMAIN }).execute();
    }
  });

  it('puts bookings, holds and leave in the overview, and marks the weeks past the loaded ones', async () => {
    const body = (await get(`/api/v1/matrix/people/${users.ravi}/overview?weeks=10`)).body as PersonOverview;
    expect(body.projects).toEqual([{ title: 'Atlas', hours: 20, from: '2026-12-14', to: '2026-12-18', days: 5 }]);
    expect(body.markers).toMatchObject([{ title: 'Delta', hours: 16, from: '2026-12-21', to: '2026-12-22', note: 'Held until 2027-01-08' }]);
    expect(body.leave).toEqual([{ date: '2026-12-23', portion: 'FULL' }]);
    expect(body.weeks.map((w) => w.workMissing ?? null)).toEqual([...Array<null>(9).fill(null), 'NOT_SYNCED']);
  });
});

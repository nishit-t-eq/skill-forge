import { capacityForDay, freeHoursForDay, roundHours } from '@skillforge/shared';
import { describe, expect, it } from 'vitest';
import { trackerBooking, trackerPerson, trackerProject } from '../../../test/fake-tracker';
import { mapEmploymentModel, normalisePlan, weeksBetween, type NormaliseInput, type SfPerson } from './tracker-normalise';
import { trackerPlanSchema, type TrackerPlan } from './tracker-schemas';

/**
 * The design's worked example (section 3): week of Monday 25 January 2027, Tuesday 26 January a public holiday.
 * All names are made up.
 */
const D = '@equestsolutions.net';
const FROM = '2027-01-25';
const TO = '2027-01-31';

const sf = (id: string, local: string, extra: Partial<SfPerson> = {}): SfPerson => ({
  id,
  email: `${local}${D}`,
  employeeCode: null,
  fullName: local,
  managerEmail: null,
  resourceModel: 'FLOATING',
  isActiveResource: true,
  isActive: true,
  ...extra,
});

function planOf(data: Partial<Record<'people' | 'projects' | 'allocations' | 'leaves' | 'holidays', unknown[]>>, from = FROM, to = TO): TrackerPlan {
  return trackerPlanSchema.parse({
    contract_version: 1,
    generated_at: '2027-01-25T04:35:00.000Z',
    timezone: 'Asia/Kolkata',
    range: { from, to },
    change_marker: { audit_max_id: 1, holidays_count: 1 },
    people: [],
    projects: [],
    allocations: [],
    leaves: [],
    holidays: [],
    ...data,
  });
}

const exampleWeek = () =>
  planOf({
    people: [
      trackerPerson(1, `asha${D}`, { employment_model: 'Dedicated' }),
      trackerPerson(2, `bilal${D}`),
      trackerPerson(3, `dev${D}`, { daily_capacity_hours: 6 }),
      trackerPerson(4, `esha${D}`),
      trackerPerson(5, `farah${D}`),
    ],
    projects: [trackerProject(10, 'Atlas'), trackerProject(11, 'Birch'), trackerProject(12, 'Cedar', 'On Hold'), trackerProject(13, 'Delta', 'Pipeline')],
    allocations: [
      trackerBooking(100, 1, 10, '2027-01-25', '2027-01-29', { allocation_percentage: 50, allocated_hours: 4 }),
      trackerBooking(101, 1, 10, '2027-01-27', '2027-02-05', { allocation_percentage: 50, allocated_hours: 4 }),
      trackerBooking(102, 3, 11, '2027-01-25', '2027-01-29', { allocation_percentage: 50, allocated_hours: 3 }),
      trackerBooking(103, 4, 12, '2027-01-25', '2027-01-29', { allocated_hours: 8 }),
      trackerBooking(104, 5, 13, '2027-01-25', '2027-02-05', { allocated_hours: 8, booking_status: 'TENTATIVE', hold_until: '2027-02-05' }),
    ],
    leaves: [{ id: 50, resource_id: 2, date: '2027-01-27', leave_type: 'HALF_DAY', status: 'APPROVED' }],
    holidays: [{ id: 1, date: '2027-01-26', name: 'Republic Day' }],
  });

const people = [sf('u-asha', 'asha'), sf('u-bilal', 'bilal'), sf('u-dev', 'dev'), sf('u-esha', 'esha'), sf('u-farah', 'farah')];
const week6 = [6, 6, 6, 6, 6];

function input(plan: TrackerPlan, extra: Partial<NormaliseInput> = {}): NormaliseInput {
  return {
    plan,
    from: FROM,
    to: TO,
    today: '2027-01-27',
    emailDomain: 'equestsolutions.net',
    countedStatuses: ['active', 'pipeline'],
    people,
    patternHours: (userId, date) => capacityForDay(date, { week: userId === 'u-dev' ? week6 : null }),
    ...extra,
  };
}

const rowsOn = (r: ReturnType<typeof normalisePlan>, userId: string, date: string) =>
  r.weeks.find((w) => w.userId === userId)!.rows.filter((x) => x.date === date);

describe('normalisePlan: the design worked example, Wednesday 27 January 2027', () => {
  const result = normalisePlan(input(exampleWeek()));

  it('adds up the same project twice on one day and reports it (Asha: 4 h + 4 h = 8 h)', () => {
    expect(rowsOn(result, 'u-asha', '2027-01-27')).toEqual([
      { date: '2027-01-27', project: 'Atlas', hours: 8, countsAsWork: true, note: null, externalRef: '100,101', billable: true },
    ]);
    expect(result.problems.filter((p) => p.kind === 'DUPLICATE_BOOKING').map((p) => p.date)).toContain('2027-01-27');
  });

  it('takes half the day for approved half-day leave (Bilal: 4 h free)', () => {
    const bilal = result.weeks.find((w) => w.userId === 'u-bilal')!;
    expect(bilal.absences).toEqual([{ date: '2027-01-27', portion: 'HALF', status: 'APPROVED' }]);
    expect(bilal.rows).toEqual([]);
  });

  it('uses tracker hours, not 50% of 8, for a 6-hour person (Dev: 3 h booked)', () => {
    expect(rowsOn(result, 'u-dev', '2027-01-27').map((r) => r.hours)).toEqual([3]);
  });

  it('keeps a booking on an On Hold project as a marker that leaves the time free (Esha)', () => {
    expect(rowsOn(result, 'u-esha', '2027-01-27')).toMatchObject([{ project: 'Cedar', hours: 8, countsAsWork: false, note: 'Project On Hold' }]);
    expect(result.problems.some((p) => p.kind === 'NOT_COUNTED' && p.email === `esha${D}`)).toBe(true);
  });

  it('keeps a hold as a marker with its end date (Farah)', () => {
    expect(rowsOn(result, 'u-farah', '2027-01-27')).toMatchObject([{ project: 'Delta', hours: 8, countsAsWork: false, note: 'Held until 2027-02-05' }]);
    expect(result.problems.some((p) => p.kind === 'HELD' && p.email === `farah${D}`)).toBe(true);
  });

  it('gives 23 h free of 34 h available for the team, as the design says', () => {
    const date = '2027-01-27';
    let capacity = 0;
    let free = 0;
    for (const p of people) {
      const w = result.weeks.find((x) => x.userId === p.id)!;
      const leave = w.absences.find((a) => a.date === date && a.status === 'APPROVED');
      const day = capacityForDay(date, { week: p.id === 'u-dev' ? week6 : null });
      const cap = leave ? (leave.portion === 'FULL' ? 0 : roundHours(day / 2)) : day;
      const blocks = w.rows.filter((r) => r.date === date && r.countsAsWork).map((r) => ({ kind: 'PROJECT' as const, hours: r.hours }));
      capacity += cap;
      free += freeHoursForDay(cap, blocks);
    }
    expect({ capacity, free }).toEqual({ capacity: 34, free: 23 });
  });

  it('skips the public holiday: no rows for anyone on Tuesday 26 January', () => {
    expect(result.holidays).toEqual([{ date: '2027-01-26', name: 'Republic Day' }]);
    for (const w of result.weeks) expect(w.rows.filter((r) => r.date === '2027-01-26')).toEqual([]);
  });

  it('skips weekends', () => {
    for (const w of result.weeks) expect(w.rows.some((r) => r.date === '2027-01-30' || r.date === '2027-01-31')).toBe(false);
  });

  it('sets the model from the current week: Dedicated, Floating, and BENCH with no counted booking', () => {
    expect(result.models.get('u-asha')).toBe('DEDICATED');
    expect(result.models.get('u-dev')).toBe('FLOATING');
    expect(result.models.get('u-bilal')).toBe('BENCH');
    expect(result.models.get('u-esha')).toBe('BENCH');
    expect(result.models.get('u-farah')).toBe('BENCH');
  });

  it('reports that Dev works 6 hours in SkillForge but the tracker says 6 only if they differ', () => {
    expect(result.problems.some((p) => p.kind === 'CAPACITY_DIFFERENCE' && p.email === `dev${D}`)).toBe(false);
  });
});

describe('normalisePlan: leave, half days and capping', () => {
  it('skips a booking on approved full-day leave, keeps pending leave as a marker only', () => {
    const plan = planOf({
      people: [trackerPerson(1, `asha${D}`)],
      projects: [trackerProject(10, 'Atlas')],
      allocations: [trackerBooking(100, 1, 10, FROM, TO)],
      leaves: [
        { id: 1, resource_id: 1, date: '2027-01-25', leave_type: 'FULL_DAY', status: 'APPROVED' },
        { id: 2, resource_id: 1, date: '2027-01-28', leave_type: 'FULL_DAY', status: 'PENDING' },
      ],
    });
    const r = normalisePlan(input(plan, { people: [sf('u-asha', 'asha')] }));
    const w = r.weeks[0]!;
    expect(w.rows.map((x) => x.date)).toEqual(['2027-01-26', '2027-01-27', '2027-01-28', '2027-01-29']);
    expect(w.absences).toEqual([
      { date: '2027-01-25', portion: 'FULL', status: 'APPROVED' },
      { date: '2027-01-28', portion: 'FULL', status: 'PENDING' },
    ]);
  });

  it('caps work on a half-day leave to the hours left, without reporting over-allocation (Bilal booked 50%)', () => {
    const plan = planOf({
      people: [trackerPerson(2, `bilal${D}`)],
      projects: [trackerProject(10, 'Atlas')],
      allocations: [trackerBooking(100, 2, 10, '2027-01-27', '2027-01-27', { allocation_percentage: 50 })],
      leaves: [{ id: 1, resource_id: 2, date: '2027-01-27', leave_type: 'HALF_DAY', status: 'APPROVED' }],
    });
    const r = normalisePlan(input(plan, { people: [sf('u-bilal', 'bilal')] }));
    expect(r.weeks[0]!.rows).toMatchObject([{ date: '2027-01-27', hours: 4, countsAsWork: true, note: null }]);
    expect(r.problems.some((p) => p.kind === 'OVER_ALLOCATED')).toBe(false);
  });

  it('caps a full booking on a half-day leave and notes it', () => {
    const plan = planOf({
      people: [trackerPerson(2, `bilal${D}`)],
      projects: [trackerProject(10, 'Atlas')],
      allocations: [trackerBooking(100, 2, 10, '2027-01-27', '2027-01-27')],
      leaves: [{ id: 1, resource_id: 2, date: '2027-01-27', leave_type: 'HALF_DAY', status: 'APPROVED' }],
    });
    const r = normalisePlan(input(plan, { people: [sf('u-bilal', 'bilal')] }));
    expect(r.weeks[0]!.rows).toMatchObject([{ hours: 4, note: 'Capped to the working day' }]);
  });

  it('reports bookings beyond the working day and caps them', () => {
    const plan = planOf({
      people: [trackerPerson(1, `asha${D}`)],
      projects: [trackerProject(10, 'Atlas'), trackerProject(11, 'Birch')],
      allocations: [trackerBooking(100, 1, 10, '2027-01-25', '2027-01-25', { allocated_hours: 6 }), trackerBooking(101, 1, 11, '2027-01-25', '2027-01-25', { allocated_hours: 6 })],
    });
    const r = normalisePlan(input(plan, { people: [sf('u-asha', 'asha')] }));
    expect(r.weeks[0]!.rows.map((x) => [x.project, x.hours])).toEqual([
      ['Atlas', 6],
      ['Birch', 2],
    ]);
    expect(r.problems.find((p) => p.kind === 'OVER_ALLOCATED')?.detail).toBe('Booked 12 h on a 8 h day');
  });

  it('ignores leave on a holiday or weekend', () => {
    const plan = planOf({
      people: [trackerPerson(1, `asha${D}`)],
      leaves: [
        { id: 1, resource_id: 1, date: '2027-01-26', leave_type: 'FULL_DAY', status: 'APPROVED' },
        { id: 2, resource_id: 1, date: '2027-01-30', leave_type: 'FULL_DAY', status: 'APPROVED' },
      ],
      holidays: [{ id: 1, date: '2027-01-26', name: 'Republic Day' }],
    });
    expect(normalisePlan(input(plan, { people: [sf('u-asha', 'asha')] })).weeks[0]!.absences).toEqual([]);
  });
});

describe('normalisePlan: people', () => {
  it('reports tracker people without an account, SkillForge people missing from the tracker, and leavers', () => {
    const plan = planOf({
      people: [trackerPerson(1, `asha${D}`, { is_active: false }), trackerPerson(2, `newhire${D}`), trackerPerson(3, `old${D}`, { is_active: false })],
    });
    const r = normalisePlan(input(plan, { people: [sf('u-asha', 'asha'), sf('u-omar', 'omar'), sf('u-admin', 'admin', { isActiveResource: false })] }));
    const kinds = r.problems.map((p) => `${p.kind}:${p.email}`);
    expect(kinds).toContain(`UNMATCHED_TRACKER_PERSON:newhire${D}`);
    expect(kinds).not.toContain(`UNMATCHED_TRACKER_PERSON:old${D}`);
    expect(kinds).toContain(`NOT_IN_TRACKER:omar${D}`);
    expect(kinds).not.toContain(`NOT_IN_TRACKER:admin${D}`);
    expect(kinds).toContain(`TRACKER_LEAVER:asha${D}`);
    expect(r.counts).toMatchObject({ trackerPeople: 3, trackerActive: 1, matched: 1, unmatchedTracker: 1, notInTracker: 1, leavers: 1 });
    expect(r.matches).toEqual([{ userId: 'u-asha', trackerId: 1, by: 'email', trackerActive: false }]);
  });

  it('matches by employee ID when the email is on another domain, and reports it', () => {
    const plan = planOf({ people: [trackerPerson(1, 'asha@equest.solutions', { employee_id: 'EQ-42' })] });
    const r = normalisePlan(input(plan, { people: [sf('u-asha', 'asha', { employeeCode: 'eq-42' })] }));
    expect(r.matches).toEqual([{ userId: 'u-asha', trackerId: 1, by: 'employee_id', trackerActive: true }]);
    expect(r.problems.map((p) => p.kind)).toContain('MATCHED_BY_EMPLOYEE_ID');
  });

  it('matches by email before employee ID, whatever order the tracker lists people in (review M3)', () => {
    // Rehired: the old record keeps the old address and the employee ID SkillForge still has; the new record has
    // the SkillForge email. The email always wins, and an inactive record never matches by employee ID.
    const old = trackerPerson(7, 'asha.old@equest.solutions', { employee_id: 'EQ-42', is_active: false });
    const current = trackerPerson(9, `asha${D}`, { employee_id: 'EQ-99' });
    const sfPeople = [sf('u-asha', 'asha', { employeeCode: 'EQ-42' })];
    for (const order of [[old, current], [current, old]]) {
      const r = normalisePlan(input(planOf({ people: order }), { people: sfPeople }));
      expect(r.matches).toEqual([{ userId: 'u-asha', trackerId: 9, by: 'email', trackerActive: true }]);
    }
  });

  it('matches by employee ID only when it is unique on both sides and the tracker record is active (review M3)', () => {
    const twins = [trackerPerson(1, 'a@equest.solutions', { employee_id: 'EQ-1' }), trackerPerson(2, 'b@equest.solutions', { employee_id: 'eq-1' })];
    expect(normalisePlan(input(planOf({ people: twins }), { people: [sf('u-a', 'a', { employeeCode: 'EQ-1' })] })).matches).toEqual([]);
    const one = [trackerPerson(1, 'a@equest.solutions', { employee_id: 'EQ-1' })];
    const sfTwins = [sf('u-a', 'a', { employeeCode: 'EQ-1' }), sf('u-b', 'b', { employeeCode: 'EQ-1' })];
    expect(normalisePlan(input(planOf({ people: one }), { people: sfTwins })).matches).toEqual([]);
    const inactive = [trackerPerson(1, 'a@equest.solutions', { employee_id: 'EQ-1', is_active: false })];
    expect(normalisePlan(input(planOf({ people: inactive }), { people: [sf('u-a', 'a', { employeeCode: 'EQ-1' })] })).matches).toEqual([]);
  });

  it('does not report a leaver already offboarded in SkillForge (review L12)', () => {
    const plan = planOf({ people: [trackerPerson(1, `asha${D}`, { is_active: false })] });
    const r = normalisePlan(input(plan, { people: [sf('u-asha', 'asha', { isActive: false })] }));
    expect(r.problems.map((p) => p.kind)).not.toContain('TRACKER_LEAVER');
  });

  it('never matches an email on another domain by email', () => {
    const plan = planOf({ people: [trackerPerson(1, 'asha@elsewhere.example')] });
    const r = normalisePlan(input(plan, { people: [sf('u-asha', 'asha', { email: 'asha@elsewhere.example' })] }));
    expect(r.matches).toEqual([]);
  });

  it('reports a different manager and different working hours, and keeps SkillForge', () => {
    const plan = planOf({ people: [trackerPerson(1, `asha${D}`, { reporting_manager_email: `meera${D}`, daily_capacity_hours: 8 })] });
    const r = normalisePlan(input(plan, { people: [sf('u-asha', 'asha', { managerEmail: `ravi${D}` })], patternHours: (_u, d) => capacityForDay(d, { week: [4, 8, 8, 8, 8] }) }));
    expect(r.problems.find((p) => p.kind === 'MANAGER_DIFFERENCE')?.detail).toContain(`Tracker manager meera${D}`);
    expect(r.problems.find((p) => p.kind === 'CAPACITY_DIFFERENCE')?.detail).toContain('Mon 4 h');
  });

  it('clears future weeks of people missing from the tracker when asked', () => {
    const r = normalisePlan(input(planOf({ people: [] }), { people: [sf('u-omar', 'omar')], clearMissingFrom: '2027-01-25' }));
    expect(r.weeks).toEqual([{ userId: 'u-omar', weekStart: '2027-01-25', rows: [], absences: [] }]);
  });

  it('leaves the model alone for an unknown employment model and for people set to UNASSIGNED', () => {
    const plan = planOf({
      people: [trackerPerson(1, `asha${D}`, { employment_model: 'Intern' }), trackerPerson(2, `lead${D}`)],
      projects: [trackerProject(10, 'Atlas')],
      allocations: [trackerBooking(100, 1, 10, FROM, TO), trackerBooking(101, 2, 10, FROM, TO)],
    });
    const r = normalisePlan(input(plan, { people: [sf('u-asha', 'asha'), sf('u-lead', 'lead', { resourceModel: 'UNASSIGNED' })] }));
    expect(r.models.has('u-asha')).toBe(false);
    expect(r.models.has('u-lead')).toBe(false);
    expect(r.problems.map((p) => p.kind)).toContain('MODEL_UNKNOWN');
  });

  it('sets no model when the range does not contain the current week (backfill)', () => {
    const plan = planOf({ people: [trackerPerson(1, `asha${D}`)] });
    expect(normalisePlan(input(plan, { today: '2027-03-03' })).models.size).toBe(0);
  });
});

describe('normalisePlan: projects and holidays', () => {
  it('labels two projects with the same name by client', () => {
    const plan = planOf({
      people: [trackerPerson(1, `asha${D}`)],
      projects: [trackerProject(10, 'Portal', 'Active', { client_name: 'Northwind' }), trackerProject(11, 'Portal', 'Active', { client_name: 'Harbor' })],
      allocations: [trackerBooking(100, 1, 10, '2027-01-25', '2027-01-25', { allocated_hours: 2 }), trackerBooking(101, 1, 11, '2027-01-25', '2027-01-25', { allocated_hours: 3 })],
    });
    const r = normalisePlan(input(plan, { people: [sf('u-asha', 'asha')] }));
    expect(r.weeks[0]!.rows.map((x) => x.project)).toEqual(['Portal (Harbor)', 'Portal (Northwind)']);
    expect(r.problems.some((p) => p.kind === 'DUPLICATE_BOOKING')).toBe(false);
  });

  it('counts only the configured statuses (Completed does not count by default; can be turned on)', () => {
    const plan = planOf({
      people: [trackerPerson(1, `asha${D}`)],
      projects: [trackerProject(10, 'Elm', 'Completed')],
      allocations: [trackerBooking(100, 1, 10, '2027-01-25', '2027-01-25')],
    });
    expect(normalisePlan(input(plan, { people: [sf('u-asha', 'asha')] })).weeks[0]!.rows[0]).toMatchObject({ countsAsWork: false, note: 'Project Completed' });
    expect(normalisePlan(input(plan, { people: [sf('u-asha', 'asha')], countedStatuses: ['active', 'completed'] })).weeks[0]!.rows[0]).toMatchObject({ countsAsWork: true, note: null });
  });

  it('merges two tracker holidays on one date and reports it', () => {
    const plan = planOf({ holidays: [{ id: 1, date: '2027-01-26', name: 'Republic Day' }, { id: 2, date: '2027-01-26', name: 'National Day' }] });
    const r = normalisePlan(input(plan));
    expect(r.holidays).toEqual([{ date: '2027-01-26', name: 'Republic Day / National Day' }]);
    expect(r.problems.map((p) => p.kind)).toContain('DUPLICATE_HOLIDAY');
  });

  it('uses the percentage of the SkillForge day when the booking has no hours', () => {
    const plan = planOf({
      people: [trackerPerson(3, `dev${D}`)],
      projects: [trackerProject(11, 'Birch')],
      allocations: [trackerBooking(100, 3, 11, '2027-01-25', '2027-01-25', { allocation_percentage: 50, allocated_hours: null })],
    });
    expect(normalisePlan(input(plan, { people: [sf('u-dev', 'dev')] })).weeks[0]!.rows[0]!.hours).toBe(3);
  });
});

describe('contract dates (review I3)', () => {
  it('refuses a date that does not exist, instead of reading 2027-02-30 as 2 March', () => {
    expect(() => planOf({ holidays: [{ id: 1, date: '2027-02-30', name: 'Nope' }] })).toThrow();
    expect(() => planOf({ leaves: [{ id: 1, resource_id: 1, date: '2027-01-32', leave_type: 'FULL_DAY', status: 'APPROVED' }], people: [trackerPerson(1, `asha${D}`)] })).toThrow();
    expect(planOf({ holidays: [{ id: 1, date: '2027-01-26', name: 'Republic Day' }] }).holidays).toHaveLength(1);
  });
});

describe('helpers', () => {
  it('maps employment models', () => {
    expect(mapEmploymentModel(' dedicated ')).toBe('DEDICATED');
    expect(mapEmploymentModel('Buffer')).toBe('FLOATING');
    expect(mapEmploymentModel('Contract')).toBe('FLOATING');
    expect(mapEmploymentModel('Intern')).toBeNull();
    expect(mapEmploymentModel(null)).toBeNull();
  });

  it('lists the Mondays of a range', () => {
    expect(weeksBetween('2027-01-25', '2027-02-07')).toEqual(['2027-01-25', '2027-02-01']);
  });
});

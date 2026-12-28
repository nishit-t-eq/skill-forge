import { addDays, mondayOf, roundHours, type TrackerProblem, type TrackerProblemKind } from '@skillforge/shared';
import type { ResourceModel } from '../../../db/types';
import type { TrackerPlan } from './tracker-schemas';

/**
 * Turns the tracker's plan answer into what SkillForge stores (ADR-033 items 6 and 7, design section 10).
 * Pure: no database, no clock; every rule is unit tested with the design's worked examples.
 *
 * Hours follow the tracker's own rule (`dayBench` in its src/utils/benchRules.js), so both systems show the same
 * numbers: a booking is its percentage (empty or 0 counts as 100) of the person's tracker day
 * (`daily_capacity_hours`, 8 when missing or 0), never `allocated_hours`. Leave rows on one day are added up and
 * capped at a full day; approved leave takes its share of the tracker day, and on a leave day the work counted is
 * capped at what is left (the tracker's "worked" share). Without leave nothing is capped: over-booking (above
 * 100%) is stored as it is, so it shows in the Weekly Matrix, and is reported. Weekends and holidays are skipped.
 * The same project twice on one day is added up and reported.
 *
 * Capacity stays SkillForge's (its work pattern is the master for working hours, ADR-033): when the work pattern
 * differs from the tracker day, the booked hours are still the tracker's, so a gap shows as over-booking or free
 * time in SkillForge and the CAPACITY_DIFFERENCE problem asks an admin to align the two. A booking on a day the
 * work pattern has no hours is kept too, rather than silently dropped.
 */

/** The tracker's `capacityOf`: its day in hours, 8 when missing or not above 0. */
export function trackerDayHours(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 8;
}

/** The tracker's percentage rule: empty or 0 counts as a full booking (`allocation_percentage || 100`). */
export function trackerPercentage(value: number | null | undefined): number {
  return value ? value : 100;
}

export interface SfPerson {
  id: string;
  email: string;
  employeeCode: string | null;
  fullName: string;
  managerEmail: string | null;
  resourceModel: ResourceModel;
  /** ACTIVE in SkillForge and on the Weekly Matrix (resource model not UNASSIGNED). */
  isActiveResource: boolean;
  /** ACTIVE in SkillForge (not offboarded or suspended). */
  isActive: boolean;
}

/** One stored day row for one project. */
export interface SyncRow {
  date: string;
  project: string;
  hours: number;
  countsAsWork: boolean;
  note: string | null;
  externalRef: string | null;
  billable: boolean | null;
}

export interface SyncAbsence {
  date: string;
  portion: 'FULL' | 'HALF';
  status: 'APPROVED' | 'PENDING';
}

export interface PersonWeek {
  userId: string;
  weekStart: string;
  rows: SyncRow[];
  absences: SyncAbsence[];
}

export interface PersonMatch {
  userId: string;
  trackerId: number;
  by: 'email' | 'employee_id';
  trackerActive: boolean;
}

export interface NormaliseInput {
  plan: TrackerPlan;
  /** Monday … Sunday, the range asked for. */
  from: string;
  to: string;
  /** Today in the company time zone. */
  today: string;
  emailDomain: string;
  /** Lower case. */
  countedStatuses: readonly string[];
  people: readonly SfPerson[];
  /** Work pattern hours of a person on a date (0 on weekends), ignoring holidays and leave. */
  patternHours: (userId: string, date: string) => number;
  /** Clear future synced weeks of SkillForge people missing from the tracker (from this Monday on). */
  clearMissingFrom?: string;
  /**
   * The holiday dates SkillForge uses after this run: the tracker's list once a Super Admin adopted it, else
   * SkillForge's own list. Bookings and leave are skipped only on these dates (security review L6). Defaults to
   * the tracker's list.
   */
  holidayDates?: ReadonlySet<string>;
}

export interface NormaliseResult {
  matches: PersonMatch[];
  weeks: PersonWeek[];
  /** Person-weeks touched by a rejected booking or leave row: not written, so stored data is kept. */
  frozen: { userId: string; weekStart: string }[];
  /** One per date; names joined when the tracker has two on one date. */
  holidays: { date: string; name: string }[];
  /** Only when the range contains the current week; people set to UNASSIGNED in SkillForge are left out. */
  models: Map<string, ResourceModel>;
  problems: TrackerProblem[];
  counts: {
    trackerPeople: number;
    trackerActive: number;
    matched: number;
    matchedByEmployeeId: number;
    unmatchedTracker: number;
    notInTracker: number;
    leavers: number;
    bookings: number;
    /** Booking and leave rows set aside as outside the contract. */
    rejectedRows: number;
    /** Person-weeks left as stored because of a rejected row. */
    frozenWeeks: number;
    /** Day rows that count as work after mapping (the unit the safety brake compares with stored rows). */
    countedRows: number;
    /** Every problem found, also those beyond MAX_PROBLEMS. */
    problems: number;
  };
}

/** Problems kept for one run; the count is always complete. */
export const MAX_PROBLEMS = 1000;

const isWeekend = (date: string) => {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  return dow === 0 || dow === 6;
};

/** Mondays of the weeks from `from` to `to`. */
export function weeksBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let m = mondayOf(from); m <= to; m = addDays(m, 7)) out.push(m);
  return out;
}

/** Tracker employment model (free text) to SkillForge's, or null when not recognised. */
export function mapEmploymentModel(text: string | null): ResourceModel | null {
  const t = (text ?? '').trim().toLowerCase();
  if (t === 'dedicated') return 'DEDICATED';
  if (t === 'floating' || t === 'buffer' || t === 'contract') return 'FLOATING';
  return null;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function normalisePlan(input: NormaliseInput): NormaliseResult {
  const { plan, from, to, today } = input;
  const domain = `@${input.emailDomain.toLowerCase()}`;
  const counted = new Set(input.countedStatuses.map((s) => s.toLowerCase()));
  const problems: TrackerProblem[] = [];
  let problemTotal = 0;
  const report = (kind: TrackerProblemKind, p: { email?: string | null; name?: string | null; date?: string | null; detail: string }) => {
    problemTotal += 1;
    if (problems.length < MAX_PROBLEMS) problems.push({ kind, email: p.email ?? null, name: p.name ?? null, date: p.date ?? null, detail: p.detail });
  };

  // ---- Holidays: one per date ----
  const holidayByDate = new Map<string, string[]>();
  for (const h of plan.holidays) {
    if (h.date < from || h.date > to) continue;
    holidayByDate.set(h.date, [...(holidayByDate.get(h.date) ?? []), h.name]);
  }
  const holidays: { date: string; name: string }[] = [];
  for (const [date, names] of [...holidayByDate].sort(([a], [b]) => a.localeCompare(b))) {
    const unique = [...new Set(names)];
    if (names.length > 1) report('DUPLICATE_HOLIDAY', { date, detail: `${names.length} holidays on ${date} in the tracker (${names.join(', ')}); SkillForge keeps one` });
    holidays.push({ date, name: clip(unique.join(' / '), 120) });
  }
  const dayOff = input.holidayDates ?? new Set(holidayByDate.keys());
  const isHoliday = (date: string) => dayOff.has(date);

  // ---- People (security review M3): every email first, then employee IDs ----
  // Pass 1: the exact email at the company domain (the schema refuses an answer with one email twice, as the
  // tracker sends one entry per email). Pass 2: only for people still unmatched on both sides, only active tracker records, and only when
  // the employee ID appears once among active tracker records and once in SkillForge. So an old record can never
  // take over a current employee, and an employee-ID match is never a leaver.
  const sfByEmail = new Map(input.people.map((p) => [p.email.toLowerCase(), p]));
  const matchedTracker = new Map<number, SfPerson>();
  const matchedSf = new Map<string, { tp: TrackerPlan['people'][number]; by: PersonMatch['by'] }>();
  for (const tp of plan.people) {
    const sf = tp.email.endsWith(domain) ? sfByEmail.get(tp.email) : undefined;
    if (!sf) continue;
    matchedSf.set(sf.id, { tp, by: 'email' });
    matchedTracker.set(tp.id, sf);
  }
  const codeOf = (c: string | null | undefined) => (c ?? '').trim().toLowerCase();
  const trackerCodeCount = new Map<string, number>();
  for (const tp of plan.people) if (tp.is_active && codeOf(tp.employee_id)) trackerCodeCount.set(codeOf(tp.employee_id), (trackerCodeCount.get(codeOf(tp.employee_id)) ?? 0) + 1);
  const sfCodeCount = new Map<string, number>();
  for (const p of input.people) if (codeOf(p.employeeCode)) sfCodeCount.set(codeOf(p.employeeCode), (sfCodeCount.get(codeOf(p.employeeCode)) ?? 0) + 1);
  const sfByCode = new Map(input.people.filter((p) => codeOf(p.employeeCode)).map((p) => [codeOf(p.employeeCode), p]));
  for (const tp of plan.people) {
    const code = codeOf(tp.employee_id);
    if (matchedTracker.has(tp.id) || !tp.is_active || !code) continue;
    if (trackerCodeCount.get(code) !== 1 || sfCodeCount.get(code) !== 1) continue;
    const sf = sfByCode.get(code);
    if (!sf || matchedSf.has(sf.id)) continue;
    matchedSf.set(sf.id, { tp, by: 'employee_id' });
    matchedTracker.set(tp.id, sf);
  }
  const matches: PersonMatch[] = [];
  let leavers = 0;
  for (const tp of plan.people) {
    const sf = matchedTracker.get(tp.id);
    if (!sf) {
      if (tp.is_active) report('UNMATCHED_TRACKER_PERSON', { email: tp.email, name: tp.full_name, detail: tp.email.endsWith(domain) ? 'No SkillForge account with this email, and no unique employee ID matched' : `Email is not at ${input.emailDomain} and no unique employee ID matched` });
      continue;
    }
    const by = matchedSf.get(sf.id)!.by;
    matches.push({ userId: sf.id, trackerId: tp.id, by, trackerActive: tp.is_active });
    if (by === 'employee_id') report('MATCHED_BY_EMPLOYEE_ID', { email: sf.email, name: sf.fullName, detail: `Tracker email ${tp.email} differs; matched on employee ID ${tp.employee_id}. They cannot sign in with the tracker password until the emails agree` });
    if (!tp.is_active && sf.isActive) {
      leavers += 1;
      report('TRACKER_LEAVER', { email: sf.email, name: sf.fullName, detail: 'Inactive or deleted in the tracker; still active in SkillForge (offboard on the People screen if they left)' });
    }
    if (tp.reporting_manager_email && tp.reporting_manager_email !== (sf.managerEmail ?? '').toLowerCase()) {
      report('MANAGER_DIFFERENCE', { email: sf.email, name: sf.fullName, detail: `Tracker manager ${tp.reporting_manager_email}; SkillForge manager ${sf.managerEmail ?? 'none'} (SkillForge is kept)` });
    }
  }
  const notInTracker = input.people.filter((p) => p.isActiveResource && p.email.toLowerCase().endsWith(domain) && !matchedSf.has(p.id));
  for (const p of notInTracker) report('NOT_IN_TRACKER', { email: p.email, name: p.fullName, detail: 'On the Weekly Matrix in SkillForge but not in the tracker' });

  // ---- Leave per person and date ----
  // As the tracker's leavePctForDay: rows on one day are added up (half = 50, full = 100) and capped at a full
  // day; the database does not stop two rows on one date. Approved leave wins over pending.
  const leaveSums = new Map<string, { date: string; sf: SfPerson; approved: number; pending: number; rows: number }>();
  for (const l of plan.leaves) {
    const sf = matchedTracker.get(l.resource_id);
    if (!sf || l.date < from || l.date > to || isWeekend(l.date) || isHoliday(l.date)) continue;
    const key = `${sf.id}|${l.date}`;
    const sum = leaveSums.get(key) ?? { date: l.date, sf, approved: 0, pending: 0, rows: 0 };
    const pct = l.leave_type === 'HALF_DAY' ? 50 : 100;
    if (l.status === 'APPROVED') sum.approved = Math.min(100, sum.approved + pct);
    else sum.pending = Math.min(100, sum.pending + pct);
    sum.rows += 1;
    leaveSums.set(key, sum);
  }
  const leave = new Map<string, SyncAbsence>();
  for (const [key, sum] of leaveSums) {
    if (sum.rows > 1) report('DUPLICATE_LEAVE', { email: sum.sf.email, name: sum.sf.fullName, date: sum.date, detail: `${sum.rows} leave rows on ${sum.date} in the tracker; added up, at most a full day` });
    const status = sum.approved > 0 ? 'APPROVED' : 'PENDING';
    const pct = sum.approved > 0 ? sum.approved : sum.pending;
    leave.set(key, { date: sum.date, portion: pct >= 100 ? 'FULL' : 'HALF', status });
  }
  /** Approved leave as a share of the day (0, 50 or 100), as the tracker counts it. */
  const leavePct = (userId: string, date: string) => leaveSums.get(`${userId}|${date}`)?.approved ?? 0;
  const trackerById = new Map(plan.people.map((p) => [p.id, p]));
  const trackerDayOf = new Map<string, number>();
  for (const [tid, sf] of matchedTracker) trackerDayOf.set(sf.id, trackerDayHours(trackerById.get(tid)?.daily_capacity_hours));

  // ---- Project labels: "Name (Client)" when two projects share a name ----
  const nameCount = new Map<string, number>();
  for (const p of plan.projects) nameCount.set(p.name.toLowerCase(), (nameCount.get(p.name.toLowerCase()) ?? 0) + 1);
  const projects = new Map(
    plan.projects.map((p) => {
      const label = (nameCount.get(p.name.toLowerCase()) ?? 0) > 1 ? `${p.name} (${p.client_name ?? `project ${p.id}`})` : p.name;
      return [p.id, { label: clip(label, 150), status: p.status }];
    }),
  );

  // ---- Bookings to day pieces ----
  interface Piece { hours: number; pct: number; counts: boolean; note: string | null; refs: number[]; billable: boolean; projectId: number }
  const pieces = new Map<string, Map<string, Piece>>(); // userId|date → label → piece
  let bookings = 0;
  for (const a of plan.allocations) {
    const sf = matchedTracker.get(a.resource_id);
    const project = projects.get(a.project_id);
    if (!sf || !project) continue;
    bookings += 1;
    const statusCounts = counted.has(project.status.toLowerCase());
    const confirmed = a.booking_status === 'CONFIRMED';
    const countsAsWork = confirmed && statusCounts;
    const note = !confirmed ? clip(a.hold_until ? `Held until ${a.hold_until}` : 'Held (tentative)', 80) : !statusCounts ? clip(`Project ${project.status}`, 80) : null;
    let reported = false;
    const start = a.start_date > from ? a.start_date : from;
    const end = a.end_date < to ? a.end_date : to;
    for (let date = start; date <= end; date = addDays(date, 1)) {
      if (isWeekend(date) || isHoliday(date)) continue;
      if (leavePct(sf.id, date) >= 100) continue;
      const hours = roundHours((trackerPercentage(a.allocation_percentage) / 100) * trackerDayOf.get(sf.id)!);
      if (hours <= 0) continue;
      if (!reported && note) {
        report(confirmed ? 'NOT_COUNTED' : 'HELD', { email: sf.email, name: sf.fullName, date, detail: `${project.label}: ${note}; the time stays free` });
        reported = true;
      }
      const key = `${sf.id}|${date}`;
      const byLabel = pieces.get(key) ?? new Map<string, Piece>();
      pieces.set(key, byLabel);
      const labelKey = project.label.toLowerCase();
      const prev = byLabel.get(labelKey);
      if (!prev) {
        byLabel.set(labelKey, { hours, pct: trackerPercentage(a.allocation_percentage), counts: countsAsWork, note, refs: [a.id], billable: a.is_billable, projectId: a.project_id });
        continue;
      }
      if (prev.projectId === a.project_id) {
        report('DUPLICATE_BOOKING', { email: sf.email, name: sf.fullName, date, detail: `${project.label} is booked twice on ${date} (bookings ${[...prev.refs, a.id].join(', ')}); the hours are added up` });
      }
      // A counted booking wins over a marker on the same project and day; markers alone add up.
      const pct = trackerPercentage(a.allocation_percentage);
      if (countsAsWork && !prev.counts) byLabel.set(labelKey, { hours, pct, counts: true, note: null, refs: [...prev.refs, a.id], billable: a.is_billable, projectId: a.project_id });
      else if (countsAsWork === prev.counts) byLabel.set(labelKey, { ...prev, hours: roundHours(prev.hours + hours), pct: prev.pct + pct, refs: [...prev.refs, a.id], billable: prev.billable || a.is_billable });
      else byLabel.set(labelKey, { ...prev, refs: [...prev.refs, a.id] });
    }
  }

  // ---- Rows set aside by the schema: reported; the person-weeks they touch keep what is stored ----
  const weekStarts = weeksBetween(from, to);
  const frozenKeys = new Set<string>();
  for (const r of plan.rejected) {
    const sf = r.resourceId !== null ? matchedTracker.get(r.resourceId) : undefined;
    const what = `${r.list === 'allocations' ? 'Booking' : 'Leave'} ${r.id ?? '(no id)'}`;
    if (!sf) {
      report('REJECTED_ROW', { detail: `${what} set aside: ${r.reason}. It names no matched person, so nothing was changed for it` });
      continue;
    }
    const first = r.from ?? from;
    const last = r.to ?? to;
    for (const w of weekStarts) if (w <= last && addDays(w, 6) >= first) frozenKeys.add(`${sf.id}|${w}`);
    report('REJECTED_ROW', { email: sf.email, name: sf.fullName, date: r.from, detail: `${what} set aside: ${r.reason}. ${r.from ? 'The weeks it covers keep' : 'Every week of this run keeps'} what SkillForge has stored` });
  }

  // ---- Per person and week: rows and absences ----
  const weeks: PersonWeek[] = [];
  const nameOf = new Map(input.people.map((p) => [p.id, p]));
  const countedThisWeek = new Set<string>();
  const workingThisWeek = new Set<string>();
  const thisWeek = mondayOf(today);
  const weekHasToday = weekStarts.includes(thisWeek);
  for (const m of matches) {
    const sf = nameOf.get(m.userId)!;
    if (weekHasToday) {
      for (let i = 0; i < 7; i++) {
        const date = addDays(thisWeek, i);
        const lv = leave.get(`${m.userId}|${date}`);
        if (isWeekend(date) || isHoliday(date) || input.patternHours(m.userId, date) <= 0) continue;
        if (lv?.status === 'APPROVED' && lv.portion === 'FULL') continue;
        workingThisWeek.add(m.userId);
      }
    }
    for (const weekStart of weekStarts) {
      if (frozenKeys.has(`${m.userId}|${weekStart}`)) continue;
      const rows: SyncRow[] = [];
      const absences: SyncAbsence[] = [];
      for (let i = 0; i < 7; i++) {
        const date = addDays(weekStart, i);
        if (date < from || date > to) continue;
        const lv = leave.get(`${m.userId}|${date}`);
        if (lv) absences.push(lv);
        const byLabel = pieces.get(`${m.userId}|${date}`);
        if (!byLabel) continue;
        const trackerDay = trackerDayOf.get(m.userId)!;
        const onLeave = leavePct(m.userId, date);
        const list = [...byLabel.entries()].sort(([a], [b]) => a.localeCompare(b));
        const countedPct = list.reduce((s, [, p]) => s + (p.counts ? p.pct : 0), 0);
        if (countedPct > 100) {
          const total = roundHours(list.reduce((s, [, p]) => s + (p.counts ? p.hours : 0), 0));
          report('OVER_ALLOCATED', { email: sf.email, name: sf.fullName, date, detail: `Booked ${roundHours(countedPct)}% (${total} h) of a ${trackerDay} h tracker day` });
        }
        // On a leave day the tracker counts at most what is left of the day; otherwise nothing is capped.
        let left = onLeave > 0 ? roundHours(((100 - onLeave) / 100) * trackerDay) : Number.POSITIVE_INFINITY;
        for (const [, p] of list) {
          const label = projects.get(p.projectId)!.label;
          let hours = Math.min(p.hours, 24);
          let note = p.note;
          if (p.counts) {
            if (hours > left) {
              hours = roundHours(Math.max(0, left));
              note = 'Capped by half-day leave';
            }
            left = left === Number.POSITIVE_INFINITY ? left : roundHours(left - hours);
            if (hours <= 0) continue;
            if (date >= thisWeek && date <= addDays(thisWeek, 6)) countedThisWeek.add(m.userId);
          }
          rows.push({ date, project: label, hours: roundHours(hours), countsAsWork: p.counts, note, externalRef: clip(p.refs.join(','), 64), billable: p.billable });
        }
      }
      weeks.push({ userId: m.userId, weekStart, rows, absences });
    }
  }
  // SkillForge people missing from the tracker: their future synced weeks are cleared, past weeks kept.
  if (input.clearMissingFrom) {
    for (const p of notInTracker) {
      for (const weekStart of weekStarts) if (weekStart >= input.clearMissingFrom) weeks.push({ userId: p.id, weekStart, rows: [], absences: [] });
    }
  }

  // ---- Working hours and employment model ----
  const models = new Map<string, ResourceModel>();
  for (const m of matches) {
    const sf = nameOf.get(m.userId)!;
    const tp = trackerById.get(m.trackerId)!;
    const differing: string[] = [];
    for (const weekStart of weekStarts.slice(0, 1)) {
      for (let i = 0; i < 5; i++) {
        const date = addDays(weekStart, i);
        const h = input.patternHours(m.userId, date);
        if (Math.abs(h - tp.daily_capacity_hours) > 0.01) differing.push(`${['Mon', 'Tue', 'Wed', 'Thu', 'Fri'][i]} ${h} h`);
      }
    }
    if (differing.length) {
      report('CAPACITY_DIFFERENCE', { email: sf.email, name: sf.fullName, detail: `Tracker ${tp.daily_capacity_hours} h a day; SkillForge work pattern ${differing.join(', ')} (SkillForge is kept)` });
    }
    if (!weekHasToday || sf.resourceModel === 'UNASSIGNED' || !m.trackerActive) continue;
    // BENCH only for someone with working time this week (not on leave or holidays all week; review L12).
    if (!countedThisWeek.has(m.userId) && !workingThisWeek.has(m.userId)) continue;
    if (!countedThisWeek.has(m.userId)) {
      models.set(m.userId, 'BENCH');
      continue;
    }
    const mapped = mapEmploymentModel(tp.employment_model);
    if (mapped) models.set(m.userId, mapped);
    else report('MODEL_UNKNOWN', { email: sf.email, name: sf.fullName, detail: `Employment model "${tp.employment_model ?? ''}" is not recognised; SkillForge keeps ${sf.resourceModel}` });
  }

  const counts = {
    trackerPeople: plan.people.length,
    trackerActive: plan.people.filter((p) => p.is_active).length,
    matched: matches.length,
    matchedByEmployeeId: matches.filter((m) => m.by === 'employee_id').length,
    unmatchedTracker: plan.people.filter((p) => p.is_active && !matchedTracker.has(p.id)).length,
    notInTracker: notInTracker.length,
    leavers,
    bookings,
    rejectedRows: plan.rejected.length,
    frozenWeeks: frozenKeys.size,
    countedRows: weeks.reduce((n, w) => n + w.rows.filter((r) => r.countsAsWork).length, 0),
    problems: problemTotal,
  };
  const frozen = [...frozenKeys].map((k) => {
    const [userId, weekStart] = k.split('|') as [string, string];
    return { userId, weekStart };
  });
  return { matches, weeks, frozen, holidays, models, problems, counts };
}

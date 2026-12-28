import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import {
  addDays,
  mondayOf,
  type TrackerBrakeKind,
  type TrackerHolidayComparison,
  type TrackerProblem,
  type TrackerRunKind,
  type TrackerRunStatus,
} from '@skillforge/shared';
import type { RequestMeta } from '../../../common/actor';
import { clock } from '../../../common/clock';
import { companyTimeZone, todayInZone } from '../../../common/company-time';
import { UnitOfWork, type UowActor } from '../../../common/unit-of-work';
import type { DB } from '../../../db/database';
import { newId } from '../../../db/ids';
import { WorkPatternService } from '../../calendar/work-pattern.service';
import { replaceSyncedWeek, type ReplacedManualRow } from '../../matrix/resource-sync.service';
import { TrackerError, type TrackerApi } from './tracker-client';
import { MAX_PROBLEMS, normalisePlan, type NormaliseResult, type PersonWeek, type SfPerson } from './tracker-normalise';
import { isTrackerCompany } from './tracker-company';
import type { TrackerSettings } from './tracker-settings';

/** The worker and admins; the worker's audit entries carry this instead of a person. */
export const SYSTEM_ACTOR_EMAIL = 'system:tracker-sync';
/** Backfill pieces (design section 6). */
export const BACKFILL_PIECE_WEEKS = 4;
/** Most replaced hand-typed rows listed in one run's audit entry; the count is always complete. */
const MAX_LISTED_REPLACED = 50;
/** Most model changes and holiday changes listed in one run's audit entry; the counts are always complete. */
const MAX_LISTED_CHANGES = 200;
/** Run rows are kept this long (security review L10). */
export const RUN_RETENTION_DAYS = 30;
/** A backfill stops after this many failed or held-back pieces in a row (security review L10). */
export const BACKFILL_MAX_FAILURES = 3;
/** How long a Super Admin's "Apply anyway" stays valid (security review L4). */
export const BRAKE_OVERRIDE_MINUTES = 30;

export interface RunRequest {
  tenantId: string;
  kind: TrackerRunKind;
  from: string;
  to: string;
  /** The admin who asked; null for the worker. */
  startedBy: UowActor | null;
  meta?: RequestMeta | null;
  /** Rewrite every week, even those whose fingerprint did not change (Sync now). */
  force?: boolean;
  /** Backfill without overwrite: leave weeks that were synced before alone. */
  skipSyncedWeeks?: boolean;
  /** Id for the run row, when the caller must know it before the run ends (Sync now). */
  runId?: string;
  /** True once the run lost its lock (security review L5): it stops before the next write. */
  lockLost?: () => boolean;
}

export interface RunOutcome {
  runId: string;
  status: TrackerRunStatus;
  counts: Record<string, number>;
  error: string | null;
  /** The tracker error kind when the call failed. */
  errorKind?: TrackerError['kind'];
}

export interface Windows {
  near: { from: string; to: string };
  full: { from: string; to: string };
}

/** Near: this week and next. Full: `weeksBack` weeks back to `weeksAhead` weeks ahead. Monday to Sunday. */
export function syncWindows(today: string, s: Pick<TrackerSettings, 'weeksBack' | 'weeksAhead'>): Windows {
  const monday = mondayOf(today);
  return {
    near: { from: monday, to: addDays(monday, 13) },
    full: { from: addDays(monday, -7 * s.weeksBack), to: addDays(monday, 7 * (s.weeksAhead + 1) - 1) },
  };
}

/** SHA-256 of what one person-week stores; unchanged weeks are skipped. */
export function weekFingerprint(w: Pick<PersonWeek, 'rows' | 'absences'>): string {
  return createHash('sha256').update(JSON.stringify({ r: w.rows, a: w.absences })).digest('hex');
}

export interface BrakeInput {
  result: NormaliseResult;
  /** Active SkillForge people on the Weekly Matrix with an email at the tracker's domain. */
  sfCandidates: number;
  /** Counted synced rows SkillForge holds now for the same dates (security review M5). */
  storedCountedRows: number;
  /** Holiday changes this run would write; null while holidays are only compared. */
  holidayChanges: TrackerHolidayComparison | null;
  /** Holidays the tracker listed for the window. */
  trackerHolidays: number;
}

/** Why the safety brake holds a run back, or null (design section 11; security review M4, M5). */
export function brakeCheck(b: BrakeInput): { kind: TrackerBrakeKind; reason: string } | null {
  const { result } = b;
  if (result.counts.trackerActive === 0) return { kind: 'PEOPLE', reason: 'The tracker answered with no active people.' };
  const matchedActive = result.matches.filter((m) => m.trackerActive).length;
  if (b.sfCandidates >= 5 && matchedActive / b.sfCandidates < 0.5) {
    return { kind: 'MATCHING', reason: `Fewer than half of SkillForge's people were found in the tracker (${matchedActive} of ${b.sfCandidates}). Check TRACKER_EMAIL_DOMAIN and the tracker address.` };
  }
  // The same dates on both sides: a window that moved on Monday does not count as a drop.
  if (b.storedCountedRows >= 20 && result.counts.countedRows < b.storedCountedRows / 2) {
    return { kind: 'BOOKINGS', reason: `Counted booking days for these dates would drop from ${b.storedCountedRows} to ${result.counts.countedRows}.` };
  }
  const removed = b.holidayChanges?.skillforgeOnly.length ?? 0;
  if (removed >= 2 || (removed > 0 && b.trackerHolidays === 0)) {
    return { kind: 'HOLIDAYS', reason: `It would remove ${removed} holiday${removed === 1 ? '' : 's'} (${b.holidayChanges!.skillforgeOnly.map((h) => `${h.date} ${h.name}`).slice(0, 5).join(', ')}).` };
  }
  return null;
}

/**
 * The resource tracker pull (ADR-033): reads the plan for a window, maps it, checks the safety brake and
 * applies it: holidays (once adopted), leave, bookings (through the same code as the push endpoint), the
 * current week's model, and leavers. One transaction per person-week; fingerprints skip unchanged weeks.
 * Each run is one `tracker_sync_runs` row and one audit entry with the counts (never each row).
 */
export class TrackerSync {
  constructor(
    private readonly db: DB,
    private readonly uow: UnitOfWork,
    readonly settings: TrackerSettings,
    private readonly client: TrackerApi | null,
    private readonly patterns: WorkPatternService,
    /** Ends every session of a person (refresh tokens and issued access tokens). */
    private readonly endSessions: (userId: string) => Promise<void>,
  ) {}

  async today(tenantId: string): Promise<string> {
    return todayInZone(await companyTimeZone(this.db, tenantId));
  }

  async windows(tenantId: string): Promise<Windows> {
    return syncWindows(await this.today(tenantId), this.settings);
  }

  /** The admin and scheduler state row, created on first use. */
  async state(tenantId: string) {
    await this.db.insertInto('tracker_sync_state').ignore().values({ tenant_id: tenantId }).execute();
    return this.db.selectFrom('tracker_sync_state').selectAll().where('tenant_id', '=', tenantId).executeTakeFirstOrThrow();
  }

  async run(req: RunRequest): Promise<RunOutcome> {
    const runId = req.runId ?? newId();
    const started = clock.now();
    // Runs only happen under the lock, so any run still marked RUNNING was cut off (process restarted).
    await this.db
      .updateTable('tracker_sync_runs')
      .set({ status: 'FAILED', finished_at: started, error_message: 'Stopped before it finished (the server restarted or the run was cut off). The next run covers it.' })
      .where('tenant_id', '=', req.tenantId)
      .where('status', '=', 'RUNNING')
      .execute();
    await this.db
      .insertInto('tracker_sync_runs')
      .values({ id: runId, tenant_id: req.tenantId, kind: req.kind, window_from: req.from, window_to: req.to, status: 'RUNNING', started_by: req.startedBy?.userId ?? null, started_at: started })
      .execute();
    const state = await this.state(req.tenantId);
    try {
      if (!this.client || this.settings.sync !== 'on') throw new RunFailure('The resource tracker sync is not turned on.');
      // Second guard after the service's own check (security review H3).
      if (!(await isTrackerCompany(this.db, this.settings.emailDomain, req.tenantId))) {
        throw new RunFailure(`The resource tracker belongs to the company on ${this.settings.emailDomain}, not this one.`);
      }
      let plan;
      try {
        plan = await this.client.getPlan(req.from, req.to);
      } catch (err) {
        if (err instanceof TrackerError) throw new RunFailure(err.message, err.kind, err.retryAfterMs);
        throw err;
      }
      const zone = await companyTimeZone(this.db, req.tenantId);
      if (plan.timezone !== zone) {
        throw new RunFailure(`The tracker works in ${plan.timezone} but SkillForge's company time zone is ${zone}; dates would shift. Set the same zone in both.`, 'invalid_response');
      }
      const today = todayInZone(zone);
      const people = await this.people(req.tenantId);
      const dates: string[] = [];
      for (let d = req.from; d <= req.to; d = addDays(d, 1)) dates.push(d);
      const pattern = await this.patterns.patternMap(req.tenantId, people.map((p) => p.id), dates);
      const ourHolidays = await this.holidaysIn(req.tenantId, req.from, req.to);
      const adopted = state.holidays_adopted_at !== null;
      const result = normalisePlan({
        plan,
        from: req.from,
        to: req.to,
        today,
        emailDomain: this.settings.emailDomain,
        countedStatuses: this.settings.countedStatuses,
        people,
        patternHours: (userId, date) => pattern.get(userId)?.get(date) ?? 0,
        clearMissingFrom: req.kind === 'BACKFILL' ? undefined : mondayOf(today),
        // The days SkillForge treats as holidays after this run (security review L6).
        holidayDates: adopted ? undefined : new Set(ourHolidays.map((h) => h.date)),
      });
      const comparison = this.compareHolidays(ourHolidays, result.holidays);

      const sfCandidates = people.filter((p) => p.isActiveResource && p.email.endsWith(`@${this.settings.emailDomain}`)).length;
      const brake = brakeCheck({
        result,
        sfCandidates,
        // Person-weeks kept as stored because of a rejected row are left out on both sides.
        storedCountedRows: await this.storedCountedRows(req.tenantId, req.from, req.to, result.frozen),
        holidayChanges: adopted ? comparison : null,
        trackerHolidays: result.holidays.length,
      });
      const counts: Record<string, number> = {
        ...result.counts,
        weeksWritten: 0,
        weeksUnchanged: 0,
        weeksFailed: 0,
        rowsWritten: 0,
        markersWritten: 0,
        absencesWritten: 0,
        replacedManualRows: 0,
        holidaysAdded: 0,
        holidaysRenamed: 0,
        holidaysRemoved: 0,
        modelsChanged: 0,
        sessionsEnded: 0,
        sessionsNotEnded: 0,
        linkChanges: 0,
      };
      const problems = [...result.problems];
      const addProblem = (p: TrackerProblem) => {
        counts.problems = (counts.problems ?? 0) + 1;
        if (problems.length < MAX_PROBLEMS) problems.push(p);
      };
      // "Apply anyway" applies only to a manual run, only to the kind of brake that was reviewed, and only for
      // 30 minutes (security review L4).
      const override =
        req.kind === 'MANUAL' &&
        brake !== null &&
        state.brake_override_kind === brake.kind &&
        state.brake_override_until !== null &&
        new Date(state.brake_override_until) > clock.now();
      if (brake && !override) {
        // Leavers are still handled unless the brake doubts the people list itself (security review H2).
        if (brake.kind === 'BOOKINGS' || brake.kind === 'HOLIDAYS') await this.applyPeople(req, result, people, counts, addProblem);
        return await this.finish(req, runId, 'BRAKED', counts, problems, comparison, `Safety brake: ${brake.reason} Nothing else was applied. A Super Admin can review it and apply it once with "Apply anyway".`, {
          brakeKind: brake.kind,
        });
      }

      const audit: RunAuditLists = { replaced: [], models: [], holidays: null };
      if (adopted) audit.holidays = await this.applyHolidays(req.tenantId, comparison, counts, addProblem);
      audit.replaced = await this.applyWeeks(req, result.weeks, people, counts, addProblem);
      this.assertLock(req);
      audit.models = await this.applyModels(result, people, counts);
      await this.applyPeople(req, result, people, counts, addProblem);
      return await this.finish(req, runId, 'SUCCEEDED', counts, problems, comparison, null, { audit, usedOverride: override ? brake!.kind : undefined });
    } catch (err) {
      const failure = err instanceof RunFailure ? err : new RunFailure('The sync stopped because of an unexpected error; nothing more was applied. See the server log.');
      if (!(err instanceof RunFailure)) this.onUnexpected?.(err);
      return this.finish(req, runId, 'FAILED', {}, [], null, failure.message, { failure });
    }
  }

  private assertLock(req: RunRequest) {
    if (req.lockLost?.()) throw new RunFailure('The run lost its lock (Redis did not answer in time), so it stopped to avoid writing over a newer run. The next run covers it.');
  }

  /** Set by the worker to log unexpected errors (never with tracker data). */
  onUnexpected?: (err: unknown) => void;

  private async people(tenantId: string): Promise<SfPerson[]> {
    const rows = await this.db
      .selectFrom('users as u')
      .leftJoin('users as m', 'm.id', 'u.manager_id')
      .select(['u.id', 'u.email', 'u.employee_code', 'u.full_name', 'u.resource_model', 'u.status', 'm.email as manager_email'])
      .where('u.tenant_id', '=', tenantId)
      .where('u.deleted_at', 'is', null)
      .execute();
    return rows.map((r) => ({
      id: r.id,
      email: r.email.toLowerCase(),
      employeeCode: r.employee_code,
      fullName: r.full_name,
      managerEmail: r.manager_email?.toLowerCase() ?? null,
      resourceModel: r.resource_model,
      isActiveResource: r.status === 'ACTIVE' && r.resource_model !== 'UNASSIGNED',
      isActive: r.status === 'ACTIVE',
    }));
  }

  /**
   * Counted day rows an earlier tracker run wrote for these dates (weeks with a fingerprint; rows from the push
   * endpoint do not count). The safety brake compares like with like (security review M5).
   */
  private async storedCountedRows(tenantId: string, from: string, to: string, frozen: { userId: string; weekStart: string }[] = []): Promise<number> {
    const skip = new Set(frozen.map((f) => `${f.userId}|${f.weekStart}`));
    const rows = await this.db
      .selectFrom('resource_allocations as a')
      .innerJoin('tracker_sync_fingerprints as f', (j) =>
        j
          .onRef('f.tenant_id', '=', 'a.tenant_id')
          .onRef('f.user_id', '=', 'a.user_id')
          .on(sql<boolean>`a.allocation_date BETWEEN f.week_start AND DATE_ADD(f.week_start, INTERVAL 6 DAY)`),
      )
      .select((eb) => ['a.user_id', 'f.week_start', eb.fn.countAll<number>().as('n')])
      .where('a.tenant_id', '=', tenantId)
      .where('a.source', '=', 'RESOURCE_SYNC')
      .where('a.counts_as_work', '=', 1)
      .where('a.allocation_date', '>=', from)
      .where('a.allocation_date', '<=', to)
      .groupBy(['a.user_id', 'f.week_start'])
      .execute();
    return rows.reduce((n, r) => (skip.has(`${r.user_id}|${r.week_start}`) ? n : n + Number(r.n)), 0);
  }

  private async holidaysIn(tenantId: string, from: string, to: string) {
    return this.db
      .selectFrom('public_holidays')
      .select(['holiday_date as date', 'name', 'source'])
      .where('tenant_id', '=', tenantId)
      .where('holiday_date', '>=', from)
      .where('holiday_date', '<=', to)
      .orderBy('holiday_date')
      .execute();
  }

  private compareHolidays(ours: { date: string; name: string; source: string }[], tracker: { date: string; name: string }[]): TrackerHolidayComparison & { skillforgeOnly: { date: string; name: string; source?: string }[] } {
    const oursByDate = new Map(ours.map((h) => [h.date, h.name]));
    const trackerWeekdays = tracker.filter((h) => !isWeekend(h.date));
    const theirs = new Map(trackerWeekdays.map((h) => [h.date, h.name]));
    return {
      trackerOnly: trackerWeekdays.filter((h) => !oursByDate.has(h.date)),
      skillforgeOnly: ours.filter((h) => !theirs.has(h.date)).map((h) => ({ date: h.date, name: h.name, source: h.source })),
      differentName: trackerWeekdays.filter((h) => oursByDate.has(h.date) && oursByDate.get(h.date) !== h.name).map((h) => ({ date: h.date, tracker: h.name, skillforge: oursByDate.get(h.date)! })),
    };
  }

  /**
   * After adoption, the tracker's list is written for the window: added, renamed, removed (weekends skipped).
   * Returns the changes for the run's audit entry (security review M4): date, name and, for removals, the source.
   */
  private async applyHolidays(tenantId: string, c: ReturnType<TrackerSync['compareHolidays']>, counts: Record<string, number>, addProblem: (p: TrackerProblem) => void) {
    if (!c.trackerOnly.length && !c.skillforgeOnly.length && !c.differentName.length) return null;
    await this.db.transaction().execute(async (tx) => {
      for (const h of c.skillforgeOnly) {
        await tx.deleteFrom('public_holidays').where('tenant_id', '=', tenantId).where('holiday_date', '=', h.date).execute();
        counts.holidaysRemoved! += 1;
      }
      for (const h of c.differentName) {
        await tx.updateTable('public_holidays').set({ name: h.tracker, source: 'RESOURCE_SYNC' }).where('tenant_id', '=', tenantId).where('holiday_date', '=', h.date).execute();
        counts.holidaysRenamed! += 1;
      }
      for (const h of c.trackerOnly) {
        await tx.insertInto('public_holidays').values({ id: newId(), tenant_id: tenantId, holiday_date: h.date, name: h.name, source: 'RESOURCE_SYNC', created_by: null }).execute();
        counts.holidaysAdded! += 1;
        // Training already planned that day is flagged in the matrix ("Over by"), never moved (ADR-008).
        const planned = await tx
          .selectFrom('learning_schedule_blocks')
          .select((eb) => eb.fn.countAll<number>().as('n'))
          .where('tenant_id', '=', tenantId)
          .where('schedule_date', '=', h.date)
          .where('status', 'in', ['PLANNED', 'IN_PROGRESS'])
          .executeTakeFirstOrThrow();
        if (Number(planned.n) > 0) addProblem({ kind: 'TRAINING_ON_NEW_HOLIDAY', email: null, name: null, date: h.date, detail: `${planned.n} training block(s) planned on the new holiday ${h.name}; shown as over-booked, not moved` });
      }
    });
    return {
      added: c.trackerOnly.slice(0, MAX_LISTED_CHANGES),
      renamed: c.differentName.map((h) => ({ date: h.date, from: h.skillforge, to: h.tracker })).slice(0, MAX_LISTED_CHANGES),
      removed: c.skillforgeOnly.slice(0, MAX_LISTED_CHANGES),
    };
  }

  private async applyWeeks(req: RunRequest, weeks: PersonWeek[], people: SfPerson[], counts: Record<string, number>, addProblem: (p: TrackerProblem) => void) {
    const replaced: (ReplacedManualRow & { email: string })[] = [];
    if (weeks.length === 0) return replaced;
    const byId = new Map(people.map((p) => [p.id, p]));
    const existing = await this.db
      .selectFrom('tracker_sync_fingerprints')
      .select(['user_id', 'week_start', 'hash'])
      .where('tenant_id', '=', req.tenantId)
      .where('week_start', '>=', mondayOf(req.from))
      .where('week_start', '<=', req.to)
      .execute();
    const known = new Map(existing.map((f) => [`${f.user_id}|${f.week_start}`, f.hash]));
    for (const w of weeks) {
      this.assertLock(req);
      const key = `${w.userId}|${w.weekStart}`;
      const hash = weekFingerprint(w);
      const previous = known.get(key);
      if (req.skipSyncedWeeks && previous !== undefined) {
        counts.weeksUnchanged! += 1;
        continue;
      }
      // A person missing from the tracker who never had synced data: nothing to clear.
      if (previous === undefined && w.rows.length === 0 && w.absences.length === 0 && !(await this.hasSyncedData(req.tenantId, w))) {
        continue;
      }
      if (!req.force && previous === hash) {
        counts.weeksUnchanged! += 1;
        continue;
      }
      try {
        const written = await this.db.transaction().execute(async (tx) => {
          const r = await replaceSyncedWeek(tx, req.tenantId, w.userId, w.weekStart, w.rows);
          await tx
            .deleteFrom('user_absences')
            .where('tenant_id', '=', req.tenantId)
            .where('user_id', '=', w.userId)
            .where('source', '=', 'RESOURCE_SYNC')
            .where('absence_date', '>=', w.weekStart)
            .where('absence_date', '<=', addDays(w.weekStart, 6))
            .execute();
          if (w.absences.length) {
            await tx
              .insertInto('user_absences')
              .values(w.absences.map((a) => ({ id: newId(), tenant_id: req.tenantId, user_id: w.userId, absence_date: a.date, portion: a.portion, status: a.status, source: 'RESOURCE_SYNC' as const })))
              .execute();
          }
          await tx
            .insertInto('tracker_sync_fingerprints')
            .values({ tenant_id: req.tenantId, user_id: w.userId, week_start: w.weekStart, hash, synced_at: clock.now() })
            .onDuplicateKeyUpdate({ hash, synced_at: clock.now() })
            .execute();
          return r;
        });
        counts.weeksWritten! += 1;
        counts.rowsWritten! += w.rows.filter((r) => r.countsAsWork).length;
        counts.markersWritten! += w.rows.filter((r) => !r.countsAsWork).length;
        counts.absencesWritten! += w.absences.length;
        counts.replacedManualRows! += written.replaced.length;
        for (const m of written.replaced) replaced.push({ ...m, email: byId.get(w.userId)?.email ?? '' });
      } catch {
        counts.weeksFailed! += 1;
        const p = byId.get(w.userId);
        addProblem({ kind: 'WEEK_FAILED', email: p?.email ?? null, name: p?.fullName ?? null, date: w.weekStart, detail: 'This week could not be saved; it keeps its earlier data and is tried again at the next run' });
      }
    }
    return replaced;
  }

  /** Synced bookings or synced leave stored for this person and week (security review L11: leave too). */
  private async hasSyncedData(tenantId: string, w: PersonWeek): Promise<boolean> {
    const end = addDays(w.weekStart, 6);
    const row = await this.db
      .selectFrom('resource_allocations')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', w.userId)
      .where('source', '=', 'RESOURCE_SYNC')
      .where('allocation_date', '>=', w.weekStart)
      .where('allocation_date', '<=', end)
      .limit(1)
      .executeTakeFirst();
    if (row) return true;
    const absence = await this.db
      .selectFrom('user_absences')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', w.userId)
      .where('source', '=', 'RESOURCE_SYNC')
      .where('absence_date', '>=', w.weekStart)
      .where('absence_date', '<=', end)
      .limit(1)
      .executeTakeFirst();
    return Boolean(absence);
  }

  /** Current-week models; returns who changed from what to what, for the audit entry (security review L9). */
  private async applyModels(result: NormaliseResult, people: SfPerson[], counts: Record<string, number>) {
    const current = new Map(people.map((p) => [p.id, p.resourceModel]));
    const changed: { userId: string; from: string; to: string }[] = [];
    for (const [userId, model] of result.models) {
      const before = current.get(userId);
      if (before === model) continue;
      await this.db.updateTable('users').set({ resource_model: model }).where('id', '=', userId).execute();
      counts.modelsChanged! += 1;
      if (changed.length < MAX_LISTED_CHANGES) changed.push({ userId, from: before ?? 'UNKNOWN', to: model });
    }
    return changed;
  }

  /**
   * Tracker links and leavers (ADR-034; security review H2, M2, M3). Each person on their own, so one failure
   * does not stop the others:
   * - A matched person gets their tracker person id and how they were matched. A different, non-null id is never
   *   written over: sign-in is refused and a Super Admin confirms the new link on the panel (M2).
   * - Inactive in the tracker (deactivated, deleted, or a linked person missing from the answer): while tracker
   *   sign-in governs the company, sessions end first, then the mark is saved. If ending them fails, the mark is
   *   not saved and the next run tries again; refresh refuses marked people in any case.
   * - Local accounts are outside the tracker: marked for the panel, sessions kept.
   * Never offboards (ADR-034 item 5).
   */
  private async applyPeople(req: RunRequest, result: NormaliseResult, people: SfPerson[], counts: Record<string, number>, addProblem: (p: TrackerProblem) => void) {
    this.assertLock(req);
    const tenantId = req.tenantId;
    const governed = this.settings.signIn !== 'off';
    const rows = await this.db
      .selectFrom('users')
      .select(['id', 'tracker_inactive_since', 'local_sign_in', 'tracker_person_id', 'tracker_match_by', 'tracker_person_pending_id', 'status'])
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .where((eb) => eb.or([eb('tracker_person_id', 'is not', null), eb('id', 'in', result.matches.length ? result.matches.map((m) => m.userId) : ['-'])]))
      .execute();
    const nameOf = new Map(people.map((p) => [p.id, p]));
    const matchOf = new Map(result.matches.map((m) => [m.userId, m]));
    const trackerPeople = new Set(result.matches.map((m) => m.trackerId));
    const problemFor = (userId: string, kind: TrackerProblem['kind'], detail: string) => {
      const p = nameOf.get(userId);
      addProblem({ kind, email: p?.email ?? null, name: p?.fullName ?? null, date: null, detail });
    };

    for (const row of rows) {
      const m = matchOf.get(row.id);
      const linked = row.tracker_person_id;
      // Inactive: deactivated or deleted in the tracker (contract section 3), or linked but gone from the answer.
      let inactive = false;
      if (m) {
        if (linked !== null && linked !== m.trackerId) {
          // A different tracker person has this email or employee ID now (M2): hold, never overwrite.
          if (row.tracker_person_pending_id !== m.trackerId) {
            await this.endIfGoverned(row, governed, counts, problemFor, async () => {
              await this.db.updateTable('users').set({ tracker_person_pending_id: m.trackerId }).where('id', '=', row.id).execute();
              await this.uow.run({ tenantId, userId: null, email: SYSTEM_ACTOR_EMAIL }, null, (ctx) =>
                ctx.audit({ action: 'tracker_sync.link_changed', resourceType: 'user', resourceId: row.id, details: { trackerPersonId: linked, newTrackerPersonId: m.trackerId } }),
              );
              counts.linkChanges! += 1;
            });
          }
          problemFor(row.id, 'TRACKER_PERSON_CHANGED', `Linked to tracker person ${linked}; the tracker now lists person ${m.trackerId}. Sign-in is refused until a Super Admin confirms the new link on the Integrations page`);
          continue;
        }
        const by = m.by === 'email' ? 'EMAIL' : 'EMPLOYEE_ID';
        if (linked === null || row.tracker_match_by !== by || (row.tracker_person_pending_id !== null && row.tracker_person_pending_id === linked)) {
          await this.db.updateTable('users').set({ tracker_person_id: m.trackerId, tracker_match_by: by }).where('id', '=', row.id).execute();
        }
        inactive = !m.trackerActive;
      } else if (linked !== null) {
        if (trackerPeople.has(linked)) {
          // Their tracker record matched someone else now; treat like a changed link.
          problemFor(row.id, 'LINKED_PERSON_INACTIVE', `Tracker person ${linked} now matches another SkillForge account`);
          inactive = true;
        } else {
          // Linked, but no longer in the answer or no longer matching: deleted in the tracker, its email changed, or
          // its email is empty or unusable (the tracker then leaves the person out). Fails closed on purpose: without
          // a usable email the tracker cannot check their password either, and SkillForge cannot tell whether they
          // are still active, so their sessions end until the record is fixed.
          problemFor(row.id, 'LINKED_PERSON_INACTIVE', `Tracker person ${linked} is no longer in the tracker's answer: deleted, or their email changed or is empty there`);
          inactive = true;
        }
      }

      if (!inactive && row.tracker_inactive_since) {
        await this.db.updateTable('users').set({ tracker_inactive_since: null }).where('id', '=', row.id).execute();
      }
      if (inactive && !row.tracker_inactive_since) {
        await this.endIfGoverned(row, governed, counts, problemFor, async () => {
          await this.db.updateTable('users').set({ tracker_inactive_since: clock.now() }).where('id', '=', row.id).execute();
          await this.uow.run({ tenantId, userId: null, email: SYSTEM_ACTOR_EMAIL }, null, (ctx) =>
            ctx.audit({
              action: 'tracker_sync.leaver_marked',
              resourceType: 'user',
              resourceId: row.id,
              details: { employeeName: nameOf.get(row.id)?.fullName ?? null, sessionsEnded: governed && !row.local_sign_in, localAccount: row.local_sign_in === 1 },
            }),
          );
        });
      }
    }
  }

  /** Ends the person's sessions while tracker sign-in governs them, then saves the change; a failure is retried next run. */
  private async endIfGoverned(
    row: { id: string; local_sign_in: number; status: string },
    governed: boolean,
    counts: Record<string, number>,
    problemFor: (userId: string, kind: TrackerProblem['kind'], detail: string) => void,
    save: () => Promise<void>,
  ) {
    const end = governed && !row.local_sign_in && row.status === 'ACTIVE';
    if (end) {
      try {
        await this.endSessions(row.id);
      } catch {
        counts.sessionsNotEnded! += 1;
        problemFor(row.id, 'SESSIONS_NOT_ENDED', 'Their sessions could not be ended (Redis did not answer); nothing was saved for them and the next run tries again. Renewing a session already refuses them.');
        return;
      }
      counts.sessionsEnded! += 1;
    }
    await save();
  }

  private async finish(
    req: RunRequest,
    runId: string,
    status: TrackerRunStatus,
    counts: Record<string, number>,
    problems: TrackerProblem[],
    comparison: TrackerHolidayComparison | null,
    error: string | null,
    opts: { audit?: RunAuditLists; usedOverride?: TrackerBrakeKind; failure?: RunFailure; brakeKind?: TrackerBrakeKind } = {},
  ): Promise<RunOutcome> {
    const now = clock.now();
    const actor: UowActor = req.startedBy ?? { tenantId: req.tenantId, userId: null, email: SYSTEM_ACTOR_EMAIL };
    const { audit, usedOverride, failure } = opts;
    await this.uow.run(actor, req.meta ?? null, async (ctx) => {
      // Only a run still RUNNING is finished: a run that lost its lock and was marked failed stays failed (L5).
      await ctx.tx
        .updateTable('tracker_sync_runs')
        .set({
          status,
          finished_at: now,
          counts: JSON.stringify(counts),
          problems: JSON.stringify(problems),
          holiday_comparison: comparison ? JSON.stringify(comparison) : null,
          error_message: error ? error.slice(0, 500) : null,
          brake_kind: opts.brakeKind ?? null,
        })
        .where('id', '=', runId)
        .where('status', '=', 'RUNNING')
        .execute();
      // Run history (security review L10): 30 days, and problem lists only on the newest run of each kind.
      await ctx.tx
        .deleteFrom('tracker_sync_runs')
        .where('tenant_id', '=', req.tenantId)
        .where('started_at', '<', new Date(now.getTime() - RUN_RETENTION_DAYS * 86_400_000))
        .execute();
      await ctx.tx
        .updateTable('tracker_sync_runs')
        .set({ problems: null })
        .where('tenant_id', '=', req.tenantId)
        .where('kind', '=', req.kind)
        .where('id', '<>', runId)
        .where('status', '<>', 'RUNNING')
        .where('problems', 'is not', null)
        .execute();
      const stateChange: Record<string, unknown> = { last_run_id: runId };
      // Any manual run uses up a reviewed "Apply anyway" (L4).
      if (req.kind === 'MANUAL') Object.assign(stateChange, { brake_override_run_id: null, brake_override_kind: null, brake_override_until: null });
      if (req.kind === 'BACKFILL') {
        if (status === 'SUCCEEDED') stateChange.backfill_failures = 0;
        else stateChange.backfill_failures = sql`backfill_failures + 1`;
      }
      if (status === 'SUCCEEDED') Object.assign(stateChange, { last_success_at: now, consecutive_failures: 0, retry_after: null });
      if (status === 'FAILED') {
        stateChange.consecutive_failures = sql`consecutive_failures + 1`;
        if (failure?.kind === 'key_refused') stateChange.key_refused_at = now;
        if (failure?.kind === 'rate_limited') stateChange.retry_after = new Date(now.getTime() + (failure.retryAfterMs ?? 60_000));
      }
      await ctx.tx.updateTable('tracker_sync_state').set(stateChange).where('tenant_id', '=', req.tenantId).execute();
      if (req.kind === 'BACKFILL' && status !== 'SUCCEEDED') {
        // Stop the backfill after three failed pieces in a row; Start backfill again retries (L10).
        await ctx.tx
          .updateTable('tracker_sync_state')
          .set({ backfill_next: null })
          .where('tenant_id', '=', req.tenantId)
          .where('backfill_failures', '>=', BACKFILL_MAX_FAILURES)
          .execute();
      }
      await ctx.audit({
        action: 'tracker_sync.run',
        resourceType: 'integration',
        resourceId: runId,
        details: {
          kind: req.kind,
          from: req.from,
          to: req.to,
          status,
          counts,
          ...(error ? { error: error.slice(0, 300) } : {}),
          ...(opts.brakeKind ? { brakeKind: opts.brakeKind } : {}),
          ...(usedOverride ? { brakeOverride: usedOverride } : {}),
          ...(audit?.replaced.length ? { replaced: audit.replaced.slice(0, MAX_LISTED_REPLACED) } : {}),
          ...(audit?.models.length ? { modelChanges: audit.models } : {}),
          ...(audit?.holidays ? { holidayChanges: audit.holidays } : {}),
        },
      });
    });
    return { runId, status, counts, error, ...(failure?.kind ? { errorKind: failure.kind } : {}) };
  }
}

interface RunAuditLists {
  replaced: (ReplacedManualRow & { email: string })[];
  models: { userId: string; from: string; to: string }[];
  holidays: { added: { date: string; name: string }[]; renamed: { date: string; from: string; to: string }[]; removed: { date: string; name: string; source?: string }[] } | null;
}

/** A run that stopped for a reason that is shown to admins as it is. */
class RunFailure extends Error {
  constructor(
    message: string,
    readonly kind?: TrackerError['kind'],
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

function isWeekend(date: string): boolean {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  return dow === 0 || dow === 6;
}

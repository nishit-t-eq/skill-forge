import { Inject, Injectable } from '@nestjs/common';
import { addDays, type WorkMissing } from '@skillforge/shared';
import { CONFIG, type AppConfig } from '../../config/config';
import { DB } from '../../db/database';
import { isTrackerCompany } from '../integrations/tracker/tracker-company';
import { trackerSettings } from '../integrations/tracker/tracker-settings';

export type MissingLookup = (userId: string, weekStart: string) => { workMissing?: WorkMissing };

/**
 * Whether the tracker sync has loaded a person's work for a week (ADR-033, ADR-035). The sync only covers some weeks,
 * and only people found in the tracker; for the rest, "no bookings" must not read as bench time.
 */
@Injectable()
export class MatrixWorkData {
  private readonly tracker: ReturnType<typeof trackerSettings>;

  constructor(
    @Inject(DB) private readonly db: DB,
    @Inject(CONFIG) config: AppConfig,
  ) {
    this.tracker = trackerSettings(config);
  }

  /** Only for the tracker's company: another company's work never comes from the tracker (security review H3). */
  async syncOn(tenantId: string): Promise<boolean> {
    return this.tracker.sync === 'on' && isTrackerCompany(this.db, this.tracker.emailDomain, tenantId);
  }

  async missing(tenantId: string, userIds: readonly string[], weekStarts: readonly string[]): Promise<MissingLookup> {
    if (userIds.length === 0 || weekStarts.length === 0 || !(await this.syncOn(tenantId))) return () => ({});
    const first = weekStarts[0]!;
    const last = weekStarts[weekStarts.length - 1]!;
    const [matched, written, windows] = await Promise.all([
      this.db.selectFrom('users').select('id').where('id', 'in', [...userIds]).where('tracker_person_id', 'is not', null).execute(),
      this.db
        .selectFrom('tracker_sync_fingerprints')
        .select(['user_id', 'week_start'])
        .where('tenant_id', '=', tenantId)
        .where('user_id', 'in', [...userIds])
        .where('week_start', '>=', first)
        .where('week_start', '<=', last)
        .execute(),
      // A week with nothing booked leaves no fingerprint, so a finished run over the week counts as loaded too. The
      // near runs (every few minutes) are left out: a full run covers the same weeks.
      this.db
        .selectFrom('tracker_sync_runs')
        .select(['window_from', 'window_to'])
        .distinct()
        .where('tenant_id', '=', tenantId)
        .where('kind', 'in', ['FULL', 'MANUAL', 'BACKFILL'])
        .where('status', '=', 'SUCCEEDED')
        .where('window_from', '<=', addDays(last, 4))
        .where('window_to', '>=', first)
        .execute(),
    ]);
    const inTracker = new Set(matched.map((m) => m.id));
    const loaded = new Set(written.map((w) => `${w.user_id}|${w.week_start}`));
    const covered = new Set(weekStarts.filter((w) => windows.some((r) => r.window_from <= w && r.window_to >= addDays(w, 4))));
    return (userId, weekStart) => {
      if (loaded.has(`${userId}|${weekStart}`)) return {};
      if (!covered.has(weekStart)) return { workMissing: 'NOT_SYNCED' };
      return inTracker.has(userId) ? {} : { workMissing: 'NOT_IN_TRACKER' };
    };
  }
}

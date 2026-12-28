import {
  TRACKER_PROBLEM_TITLES,
  type TrackerBrakeKind,
  type TrackerLocalAccountResult,
  type TrackerProblem,
  type TrackerProblemKind,
  type TrackerRunKind,
  type TrackerRunStatus,
  type TrackerSyncOverview,
} from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarSync, TriangleAlert, UserRound } from 'lucide-react';
import { useId, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Pill, type PillTone } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { api, ApiError } from '@/lib/apiClient';
import { TemporaryPasswordNotice } from '@/features/users/TemporaryPasswordNotice';

/** The resource tracker sync (ADR-033) and tracker sign-in (ADR-034): status and controls for Super Admins. */
export const trackerApi = {
  overview: async (signal?: AbortSignal) => {
    const o = await api.get<TrackerSyncOverview>('/tracker-sync', undefined, signal);
    // An older server (or a proxy page) answers something else: show the load error, not a broken panel.
    if (!o?.settings || !o.state || !Array.isArray(o.runs)) throw new Error('Unexpected answer');
    return o;
  },
  syncNow: () => api.post<{ runId: string; status: 'RUNNING' }>('/tracker-sync/sync-now'),
  pause: () => api.post<void>('/tracker-sync/pause'),
  resume: () => api.post<void>('/tracker-sync/resume'),
  adoptHolidays: () => api.post<void>('/tracker-sync/adopt-holidays'),
  backfill: (overwrite: boolean) =>
    api.post<{ from: string; until: string }>('/tracker-sync/backfill', { overwrite }),
  applyBraked: () => api.post<void>('/tracker-sync/apply-braked'),
  setLocal: (email: string, local: boolean, issueTemporaryPassword = false) =>
    api.put<TrackerLocalAccountResult>('/tracker-sync/local-accounts', {
      email,
      local,
      issueTemporaryPassword,
    }),
  confirmLink: (userId: string, trackerPersonId: number) =>
    api.post<void>('/tracker-sync/confirm-link', { userId, trackerPersonId }),
};
export const trackerKey = ['admin', 'tracker-sync'] as const;

const timeFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const when = (iso: string | null) => (iso ? timeFmt.format(new Date(iso)) : 'never');
const headCell =
  'px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary';
const cell = 'px-3 py-2 text-sm text-fg align-top';
const fieldClass =
  'h-9 w-full rounded-md border border-border-strong bg-surface px-2 text-base text-fg';
const message = (err: unknown, fallback: string) =>
  err instanceof ApiError ? err.message : fallback;

const KIND_LABEL: Record<TrackerRunKind, string> = {
  NEAR: 'This and next week',
  FULL: 'Full window',
  MANUAL: 'Sync now',
  BACKFILL: 'Backfill',
};
const STATUS_LABEL: Record<TrackerRunStatus, string> = {
  RUNNING: 'Running',
  SUCCEEDED: 'Done',
  FAILED: 'Failed',
  BRAKED: 'Held back',
};
const STATUS_TONE: Record<TrackerRunStatus, PillTone> = {
  RUNNING: 'brand',
  SUCCEEDED: 'dedicated',
  FAILED: 'review',
  BRAKED: 'review',
};
const MAX_PROBLEM_ROWS = 100;
const BRAKE_LABEL: Record<TrackerBrakeKind, string> = {
  PEOPLE: 'far fewer people',
  MATCHING: 'far fewer people matched',
  BOOKINGS: 'far fewer counted booking days',
  HOLIDAYS: 'holidays removed',
};

function stateOf(o: TrackerSyncOverview): { label: string; tone: PillTone } {
  if (o.settings.sync === 'off') return { label: 'Off', tone: 'neutral' };
  if (o.settings.sync === 'incomplete') return { label: 'Not set up', tone: 'review' };
  if (o.state.paused) return { label: 'Paused', tone: 'neutral' };
  if (o.state.failing) return { label: 'Failing', tone: 'review' };
  if (o.state.heldBack) return { label: 'Held back', tone: 'review' };
  return { label: 'On', tone: 'dedicated' };
}

function countsLine(counts: Record<string, number>): string {
  const parts: string[] = [];
  if (counts.matched !== undefined) parts.push(`${counts.matched} people matched`);
  if (counts.weeksWritten !== undefined)
    parts.push(`${counts.weeksWritten} weeks written, ${counts.weeksUnchanged ?? 0} unchanged`);
  if (counts.replacedManualRows)
    parts.push(`${counts.replacedManualRows} hand-typed rows replaced`);
  if (counts.problems) parts.push(`${counts.problems} problems`);
  return parts.join(' · ');
}

function ProblemList({ problems, failed }: { problems: TrackerProblem[]; failed: boolean }) {
  if (problems.length === 0)
    return (
      <p className="text-sm text-fg-secondary">
        {failed
          ? 'The last run failed before it could compare anything; see its result above.'
          : 'No problems in the last run.'}
      </p>
    );
  const byKind = new Map<TrackerProblemKind, number>();
  for (const p of problems) byKind.set(p.kind, (byKind.get(p.kind) ?? 0) + 1);
  return (
    <div className="space-y-2">
      <ul className="flex flex-wrap gap-2" aria-label="Problems by kind">
        {[...byKind].map(([kind, n]) => (
          <li key={kind}>
            <Pill tone="neutral">
              {TRACKER_PROBLEM_TITLES[kind]}: {n}
            </Pill>
          </li>
        ))}
      </ul>
      <div className="max-h-80 overflow-auto">
        <table className="w-full border-collapse">
          <caption className="sr-only">Problems in the last run</caption>
          <thead>
            <tr>
              <th className={headCell}>Problem</th>
              <th className={headCell}>Person</th>
              <th className={headCell}>Date</th>
              <th className={headCell}>Detail</th>
            </tr>
          </thead>
          <tbody>
            {problems.slice(0, MAX_PROBLEM_ROWS).map((p, i) => (
              <tr key={i} className="border-t border-border-subtle">
                <td className={cell}>{TRACKER_PROBLEM_TITLES[p.kind]}</td>
                <td className={cell}>{p.name ?? p.email ?? '—'}</td>
                <td className={cell}>{p.date ?? '—'}</td>
                <td className={cell}>{p.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {problems.length > MAX_PROBLEM_ROWS && (
        <p className="text-xs text-fg-secondary">
          Showing the first {MAX_PROBLEM_ROWS} of {problems.length}.
        </p>
      )}
    </div>
  );
}

function LocalAccounts({ overview }: { overview: TrackerSyncOverview }) {
  const id = useId();
  const queryClient = useQueryClient();
  const [email, setEmail] = useState('');
  const [issue, setIssue] = useState(true);
  const [issued, setIssued] = useState<{ address: string; result: TrackerLocalAccountResult } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const change = useMutation({
    mutationFn: ({ address, local, temp }: { address: string; local: boolean; temp: boolean }) =>
      trackerApi.setLocal(address, local, temp),
    onSuccess: (result, v) => {
      toast.success(
        v.local
          ? `${v.address} now signs in with a SkillForge password.`
          : `${v.address} now signs in with the tracker password.`,
      );
      setIssued(result.temporaryPassword ? { address: v.address, result } : null);
      setEmail('');
      setError(null);
      void queryClient.invalidateQueries({ queryKey: trackerKey });
    },
    onError: (err) => setError(message(err, 'Could not change the account. Please try again.')),
  });
  return (
    <section aria-labelledby={`${id}-title`} className="space-y-2">
      <h3 id={`${id}-title`} className="text-base font-semibold text-fg">
        Local accounts
      </h3>
      <p className="max-w-2xl text-sm text-fg-secondary">
        While tracker sign-in is on, everyone signs in with their resource tracker password, except
        people marked here: they use their SkillForge password and the tracker is never asked. For
        SkillForge admins and others with no tracker account. Changing this ends the person’s
        sessions. Keep at least one Super Admin local: they are the way in if the tracker is down.
      </p>
      {overview.localAccounts.length === 0 ? (
        <p className="text-sm text-fg-secondary">No local accounts.</p>
      ) : (
        <ul className="divide-y divide-border-subtle rounded-md border border-border-subtle">
          {overview.localAccounts.map((a) => (
            <li key={a.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
              <span className="flex items-center gap-2">
                <UserRound size={14} aria-hidden="true" />
                {a.fullName} <span className="text-fg-secondary">{a.email}</span>
              </span>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => change.mutate({ address: a.email, local: false, temp: false })}
                aria-label={`Use the tracker password for ${a.fullName}`}
              >
                Use tracker password
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (email.trim())
            change.mutate({ address: email.trim().toLowerCase(), local: true, temp: issue });
        }}
      >
        <label className="block min-w-64 flex-1 text-sm text-fg" htmlFor={`${id}-email`}>
          Email of a person to mark as local
          <input
            id={`${id}-email`}
            type="email"
            className={fieldClass}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        <label className="flex h-9 items-center gap-2 text-sm text-fg">
          <input type="checkbox" checked={issue} onChange={(e) => setIssue(e.target.checked)} />
          Give a temporary password
        </label>
        <Button type="submit" size="sm" disabled={!email.trim() || change.isPending}>
          Mark as local
        </Button>
      </form>
      {issued && (
        <TemporaryPasswordNotice
          password={issued.result.temporaryPassword}
          expiresAt={issued.result.expiresAt}
          fullName={issued.address}
        />
      )}
      {error && (
        <p role="alert" className="text-sm text-pill-review-fg">
          {error}
        </p>
      )}
    </section>
  );
}

function LinkChanges({ overview }: { overview: TrackerSyncOverview }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const confirm = useMutation({
    mutationFn: ({ userId, personId }: { userId: string; personId: number }) =>
      trackerApi.confirmLink(userId, personId),
    onSuccess: () => {
      toast.success('Link confirmed. They can sign in with the tracker password again.');
      setError(null);
      void queryClient.invalidateQueries({ queryKey: trackerKey });
    },
    onError: (err) => setError(message(err, 'Could not confirm the link. Please try again.')),
  });
  if (overview.linkChanges.length === 0) return null;
  return (
    <section aria-labelledby="tracker-links-title" className="space-y-2">
      <h3 id="tracker-links-title" className="text-base font-semibold text-fg">
        Tracker links to confirm
      </h3>
      <p className="max-w-2xl text-sm text-fg-secondary">
        These SkillForge accounts now match a different person in the tracker (for example, an
        email given to someone new). They cannot sign in until you check the tracker and confirm.
      </p>
      <ul className="divide-y divide-border-subtle rounded-md border border-border-subtle">
        {overview.linkChanges.map((l) => (
          <li key={l.userId} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-sm">
            <span>
              {l.fullName} <span className="text-fg-secondary">{l.email}</span>
              <span className="block text-xs text-fg-secondary">
                Tracker person {l.trackerPersonId ?? 'none'} → {l.pendingTrackerPersonId}
              </span>
            </span>
            <Button
              size="sm"
              disabled={confirm.isPending}
              onClick={() => confirm.mutate({ userId: l.userId, personId: l.pendingTrackerPersonId })}
              aria-label={`Confirm the new tracker person for ${l.fullName}`}
            >
              Confirm
            </Button>
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="text-sm text-pill-review-fg">
          {error}
        </p>
      )}
    </section>
  );
}

export function TrackerSyncPanel() {
  const queryClient = useQueryClient();
  const overview = useQuery({
    queryKey: trackerKey,
    queryFn: ({ signal }) => trackerApi.overview(signal),
    refetchInterval: (q) =>
      q.state.data?.runs.some((r) => r.status === 'RUNNING') ? 3000 : 60_000,
  });
  const [error, setError] = useState<string | null>(null);
  const act = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => {
      setError(null);
      void queryClient.invalidateQueries({ queryKey: trackerKey });
    },
    onError: (err) => setError(message(err, 'That did not work. Please try again.')),
  });
  const run = (fn: () => Promise<unknown>, done: string) =>
    act.mutate(fn, { onSuccess: () => toast.success(done) });
  // The tracker belongs to one company on this installation; for any other it does not exist (review H3).
  if (overview.error instanceof ApiError && overview.error.status === 404) return null;

  return (
    <Card>
      <section aria-labelledby="tracker-sync-title" className="space-y-4 p-4 md:p-5">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <CalendarSync size={18} aria-hidden="true" className="text-brand" />
            <h2 id="tracker-sync-title" className="text-lg font-semibold text-fg">
              Resource tracker
            </h2>
            {overview.data && (
              <Pill tone={stateOf(overview.data).tone}>{stateOf(overview.data).label}</Pill>
            )}
          </div>
          <p className="mt-1 max-w-2xl text-sm text-fg-secondary">
            Project bookings, leave and holidays come from the resource tracker. People, roles,
            managers and working hours stay in SkillForge; differences are listed below. The sync
            never changes the tracker.
          </p>
        </div>

        {overview.isPending ? (
          <div
            role="status"
            aria-label="Loading the resource tracker sync"
            className="skeleton h-10"
          />
        ) : overview.isError ? (
          <StateMessage
            role="alert"
            icon={TriangleAlert}
            title="Could not load the resource tracker sync"
            body={
              overview.error instanceof ApiError && overview.error.status === 403
                ? 'Only a Super Admin for the whole company can see this.'
                : 'Please try again in a moment.'
            }
          />
        ) : (
          <Body overview={overview.data} run={run} busy={act.isPending} />
        )}
        {error && (
          <p role="alert" className="text-sm text-pill-review-fg">
            {error}
          </p>
        )}
      </section>
    </Card>
  );
}

function Body({
  overview: o,
  run,
  busy,
}: {
  overview: TrackerSyncOverview;
  run: (fn: () => Promise<unknown>, done: string) => void;
  busy: boolean;
}) {
  const running = o.runs.some((r) => r.status === 'RUNNING');
  const lastFinished = o.runs.find((r) => r.status !== 'RUNNING');
  if (o.settings.sync !== 'on') {
    return (
      <div className="space-y-2 text-sm text-fg">
        <p>
          {o.settings.sync === 'off'
            ? 'The sync is off. A server admin turns it on in the settings file (TRACKER_SYNC=on); see the operations runbook.'
            : o.settings.problems.length > 0
              ? 'The sync or tracker sign-in is not set up completely:'
              : 'The sync is turned on but not set up completely.'}
        </p>
        {o.settings.problems.length > 0 && (
          <ul className="list-disc pl-5">
            {o.settings.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        )}
        <p className="text-fg-secondary">
          Tracker sign-in:{' '}
          {o.settings.signIn === 'on' ? 'on' : o.settings.signIn === 'off' ? 'off' : 'not set up'}.
        </p>
        {o.settings.signIn !== 'off' && <LinkChanges overview={o} />}
        {o.settings.signIn !== 'off' && <LocalAccounts overview={o} />}
      </div>
    );
  }
  return (
    <div className="space-y-5">
      <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
        <dt className="text-fg-secondary">Last successful run</dt>
        <dd className="text-fg">{when(o.state.lastSuccessAt)}</dd>
        <dt className="text-fg-secondary">Schedule</dt>
        <dd className="text-fg">
          This and next week every {o.settings.nearMinutes} min; {o.settings.weeksBack} week(s) back
          to {o.settings.weeksAhead} ahead every {o.settings.fullMinutes} min
        </dd>
        <dt className="text-fg-secondary">Holidays</dt>
        <dd className="text-fg">
          {o.state.holidaysAdoptedAt
            ? `Taken from the tracker since ${when(o.state.holidaysAdoptedAt)}`
            : 'Compared only; not taken yet'}
        </dd>
        <dt className="text-fg-secondary">Tracker sign-in</dt>
        <dd className="text-fg">
          {o.settings.signIn === 'on' ? 'On' : o.settings.signIn === 'off' ? 'Off' : 'Not set up'}
        </dd>
        {o.state.backfillStopped && (
          <>
            <dt className="text-fg-secondary">Backfill</dt>
            <dd className="text-fg">Stopped after three failed pieces in a row. Start it again to retry.</dd>
          </>
        )}
        {o.state.backfill && (
          <>
            <dt className="text-fg-secondary">Backfill</dt>
            <dd className="text-fg">
              In progress: next piece from {o.state.backfill.next}, until {o.state.backfill.until}
            </dd>
          </>
        )}
      </dl>
      {o.settings.problems.length > 0 && (
        <ul role="alert" className="list-disc pl-5 text-sm text-pill-review-fg">
          {o.settings.problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {o.state.heldBack && lastFinished?.brakeKind && (
        <p role="alert" className="text-sm text-pill-review-fg">
          The last run was held back by the safety brake ({BRAKE_LABEL[lastFinished.brakeKind]}).
          Leavers were still handled. Check the tracker; if the change is real, review it below and
          apply it once with Sync now.
        </p>
      )}
      {o.state.keyRefusedAt && (
        <p role="alert" className="text-sm text-pill-review-fg">
          The tracker refused the integration key on {when(o.state.keyRefusedAt)}. Runs are stopped.
          Check TRACKER_API_KEY, then press Resume.
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          size="sm"
          disabled={busy || running}
          onClick={() =>
            run(trackerApi.syncNow, 'Sync started. The list below updates when it ends.')
          }
        >
          {running ? 'Running…' : 'Sync now'}
        </Button>
        {o.state.paused || o.state.keyRefusedAt || o.state.retryAfter ? (
          <Button size="sm" disabled={busy} onClick={() => run(trackerApi.resume, 'Sync resumed.')}>
            Resume
          </Button>
        ) : (
          <Button
            size="sm"
            disabled={busy}
            onClick={() => run(trackerApi.pause, 'Scheduled runs paused.')}
          >
            Pause
          </Button>
        )}
        {!o.state.holidaysAdoptedAt && (
          <Button
            size="sm"
            disabled={busy}
            onClick={() =>
              run(
                trackerApi.adoptHolidays,
                'Holidays will be taken from the tracker from the next run.',
              )
            }
          >
            Take holidays from the tracker
          </Button>
        )}
        {!o.state.backfill && (
          <Button
            size="sm"
            disabled={busy}
            onClick={() =>
              run(
                () => trackerApi.backfill(false),
                `Backfill started from ${o.settings.backfillFrom}.`,
              )
            }
          >
            Backfill from {o.settings.backfillFrom}
          </Button>
        )}
        {o.state.heldBack && !o.state.brakeOverride && (
          <Button
            size="sm"
            disabled={busy}
            onClick={() =>
              run(
                trackerApi.applyBraked,
                'Reviewed. Press Sync now within 30 minutes to apply this change once.',
              )
            }
          >
            I checked the tracker: apply once
          </Button>
        )}
        {o.state.brakeOverride && (
          <span className="self-center text-sm text-fg-secondary">
            Reviewed: the next Sync now before {when(o.state.brakeOverride.until)} applies it.
          </span>
        )}
      </div>

      <section aria-labelledby="tracker-runs-title" className="space-y-2">
        <h3 id="tracker-runs-title" className="text-base font-semibold text-fg">
          Recent runs
        </h3>
        {o.runs.length === 0 ? (
          <p className="text-sm text-fg-secondary">
            No runs yet. The first one starts within a minute.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <caption className="sr-only">Recent runs</caption>
              <thead>
                <tr>
                  <th className={headCell}>Started</th>
                  <th className={headCell}>Run</th>
                  <th className={headCell}>Status</th>
                  <th className={headCell}>Result</th>
                </tr>
              </thead>
              <tbody>
                {o.runs.map((r) => (
                  <tr key={r.id} className="border-t border-border-subtle">
                    <td className={cell}>
                      {when(r.startedAt)}
                      {r.startedBy && (
                        <div className="text-xs text-fg-secondary">by {r.startedBy}</div>
                      )}
                    </td>
                    <td className={cell}>
                      {KIND_LABEL[r.kind]}
                      <div className="text-xs text-fg-secondary">
                        {r.windowFrom} to {r.windowTo}
                      </div>
                    </td>
                    <td className={cell}>
                      <Pill tone={STATUS_TONE[r.status]}>{STATUS_LABEL[r.status]}</Pill>
                    </td>
                    <td className={cell}>{r.error ?? countsLine(r.counts)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section aria-labelledby="tracker-problems-title" className="space-y-2">
        <h3 id="tracker-problems-title" className="text-base font-semibold text-fg">
          Differences and problems
        </h3>
        <ProblemList problems={o.problems} failed={lastFinished?.status === 'FAILED'} />
      </section>

      {o.holidayComparison && (
        <section aria-labelledby="tracker-holidays-title" className="space-y-1 text-sm">
          <h3 id="tracker-holidays-title" className="text-base font-semibold text-fg">
            Holidays compared
          </h3>
          {o.holidayComparison.trackerOnly.length +
            o.holidayComparison.skillforgeOnly.length +
            o.holidayComparison.differentName.length ===
          0 ? (
            <p className="text-fg-secondary">Both lists agree.</p>
          ) : (
            <ul className="list-disc pl-5 text-fg">
              {o.holidayComparison.trackerOnly.map((h) => (
                <li key={`t${h.date}`}>
                  Only in the tracker: {h.date} {h.name}
                </li>
              ))}
              {o.holidayComparison.skillforgeOnly.map((h) => (
                <li key={`s${h.date}`}>
                  Only in SkillForge: {h.date} {h.name}
                </li>
              ))}
              {o.holidayComparison.differentName.map((h) => (
                <li key={`d${h.date}`}>
                  {h.date}: “{h.tracker}” in the tracker, “{h.skillforge}” in SkillForge
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {o.settings.signIn !== 'off' && <LinkChanges overview={o} />}
      {o.settings.signIn !== 'off' && <LocalAccounts overview={o} />}
    </div>
  );
}

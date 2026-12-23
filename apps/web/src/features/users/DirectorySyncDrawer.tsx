import {
  LEAVER_REASON_LABELS,
  type DirectoryDepartment,
  type DirectorySyncApplyResult,
  type DirectorySyncOverview,
  type DirectorySyncPreview,
  type DirectorySyncRow,
  type DirectorySyncRunSummary,
  type PeopleImportAction,
} from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleCheck, RefreshCw, TriangleAlert } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Drawer } from '@/components/ui/Drawer';
import { Pill, type PillTone } from '@/components/ui/Pill';
import { toast } from '@/components/ui/Toast';
import { api, ApiError } from '@/lib/apiClient';

type Filter = 'ALL' | PeopleImportAction;

const FILTERS: { value: Filter; label: string; count: (p: DirectorySyncPreview) => number }[] = [
  { value: 'ALL', label: 'All', count: (p) => p.counts.total },
  { value: 'NEW', label: 'New', count: (p) => p.counts.new },
  { value: 'UPDATE', label: 'Updates', count: (p) => p.counts.update },
  { value: 'ERROR', label: 'Skipped', count: (p) => p.counts.error },
  { value: 'UNCHANGED', label: 'No change', count: (p) => p.counts.unchanged },
];

const ACTION_LABEL: Record<PeopleImportAction, { text: string; tone: PillTone }> = {
  NEW: { text: 'New', tone: 'dedicated' },
  UPDATE: { text: 'Update', tone: 'brand' },
  UNCHANGED: { text: 'No change', tone: 'neutral' },
  ERROR: { text: 'Skipped', tone: 'review' },
};

const RUN_STATUS: Record<DirectorySyncRunSummary['status'], string> = {
  PREVIEWED: 'Preview ready',
  APPLIED: 'Applied',
  FAILED: 'Failed',
  REPLACED: 'Replaced by a newer preview',
};

const headCell = 'px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary';
const errorMessage = (err: unknown) => (err instanceof ApiError ? err.message : 'Something went wrong. Please try again.');
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/**
 * Google Directory sync (ADR-027): optional and off by default. Shows whether it is on, recent runs,
 * and the preview waiting to be applied. Sync now reads the directory and shows a preview; applying it
 * is a separate step.
 */
export function DirectorySyncDrawer({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('ALL');
  const [result, setResult] = useState<DirectorySyncApplyResult | null>(null);
  const overview = useQuery({ queryKey: ['directory-sync'], queryFn: ({ signal }) => api.get<DirectorySyncOverview>('/directory-sync', undefined, signal) });

  const syncNow = useMutation({
    mutationFn: () => api.post<DirectorySyncPreview>('/directory-sync/preview'),
    onSuccess: async (p) => {
      setResult(null);
      setFilter(p.counts.error > 0 ? 'ERROR' : 'ALL');
      await queryClient.invalidateQueries({ queryKey: ['directory-sync'] });
    },
    onError: async (err) => {
      setError(errorMessage(err));
      await queryClient.invalidateQueries({ queryKey: ['directory-sync'] });
    },
  });

  const apply = useMutation({
    mutationFn: (p: DirectorySyncPreview) => api.post<DirectorySyncApplyResult>('/directory-sync/apply', { runId: p.runId, previewToken: p.previewToken }),
    onSuccess: async (res) => {
      setResult(res);
      await Promise.all(['directory-sync', 'users', 'people', 'matrix'].map((k) => queryClient.invalidateQueries({ queryKey: [k] })));
      toast.success(`Directory sync done: ${res.created} added, ${res.updated} updated, ${res.offboarded} offboarded.`);
    },
    onError: async (err) => {
      setError(
        err instanceof ApiError && err.code === 'DIRECTORY_SYNC_CHANGED'
          ? `${err.message} The preview below has been refreshed.`
          : errorMessage(err),
      );
      await queryClient.invalidateQueries({ queryKey: ['directory-sync'] });
    },
  });

  const data = overview.data;
  const pending = data?.pending ?? null;
  const changes = pending ? pending.counts.new + pending.counts.update + pending.counts.offboard : 0;

  const footer = (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {pending && changes === 0 && <p className="mr-auto text-sm text-fg-secondary">Nothing to change: SkillForge matches the directory.</p>}
      <Button onClick={onClose}>Close</Button>
      {data?.state === 'on' && (
        <Button
          onClick={() => {
            setError(null);
            syncNow.mutate();
          }}
          disabled={syncNow.isPending}
        >
          <RefreshCw size={14} aria-hidden="true" /> {syncNow.isPending ? 'Reading the directory…' : 'Sync now'}
        </Button>
      )}
      {pending && (
        <Button
          variant="primary"
          disabled={changes === 0 || apply.isPending}
          onClick={() => {
            setError(null);
            apply.mutate(pending);
          }}
        >
          {apply.isPending ? 'Applying…' : `Apply ${changes} change${changes === 1 ? '' : 's'}`}
        </Button>
      )}
    </div>
  );

  return (
    <Drawer
      open
      onClose={onClose}
      size="wide"
      title="Google Directory sync"
      description="Adds and updates people from the company Google directory, matched by email. Roles and passwords never change."
      footer={footer}
    >
      <div className="space-y-5">
        {error && (
          <p role="alert" className="flex items-start gap-2 rounded-md bg-pill-review-bg p-3 text-sm text-pill-review-fg">
            <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
            {error}
          </p>
        )}
        {overview.isPending ? (
          <div role="status" aria-label="Loading directory sync" className="skeleton h-24" />
        ) : overview.isError || !data ? (
          <p role="alert" className="text-sm text-fg-secondary">
            Could not load the directory sync. Please try again in a moment.
          </p>
        ) : (
          <>
            <StatusSection overview={data} />
            {result && <ApplySummary result={result} />}
            {data.state === 'on' && pending && <PreviewView preview={pending} departments={data.departments} filter={filter} onFilter={setFilter} />}
            {data.runs.length > 0 && <RunHistory runs={data.runs} />}
          </>
        )}
      </div>
    </Drawer>
  );
}

function StatusSection({ overview }: { overview: DirectorySyncOverview }) {
  const { state, settings } = overview;
  if (state === 'off') {
    return (
      <section aria-labelledby="dir-status" className="space-y-2 text-sm text-fg-secondary">
        <h3 id="dir-status" className="flex items-center gap-2 text-base font-semibold text-fg">
          Status <Pill tone="neutral">Off</Pill>
        </h3>
        <p>The sync is off. People are added with Import from CSV, and everyone signs in with a password.</p>
        <p>
          A server admin can turn it on in the settings file. The guide <strong className="text-fg">Optional integrations</strong> (docs/optional-integrations.md) explains what is needed from the Google Workspace admin.
        </p>
      </section>
    );
  }
  return (
    <section aria-labelledby="dir-status" className="space-y-2 text-sm text-fg-secondary">
      <h3 id="dir-status" className="flex items-center gap-2 text-base font-semibold text-fg">
        Status {state === 'on' ? <Pill tone="dedicated">On</Pill> : <Pill tone="review">Not set up</Pill>}
      </h3>
      {overview.problems.length > 0 && (
        <ul className="list-disc space-y-1 pl-5">
          {overview.problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      <ul className="space-y-1">
        <li>Domain: {settings.domain ?? '—'}</li>
        <li>Org units: {settings.orgUnits.length > 0 ? settings.orgUnits.join(', ') : 'the whole directory'}</li>
        <li>People no longer in the directory: {settings.offboardMissing ? 'offboarded when you apply' : 'listed only, never offboarded'}</li>
        <li>
          Nightly run after {String(settings.nightlyHourUtc).padStart(2, '0')}:00 UTC: {settings.autoApply ? 'applies its preview on its own' : 'prepares a preview for you to apply'}
        </li>
      </ul>
    </section>
  );
}

function ApplySummary({ result }: { result: DirectorySyncApplyResult }) {
  return (
    <section aria-labelledby="dir-done" className="space-y-2">
      <h3 id="dir-done" className="flex items-center gap-2 text-base font-semibold text-fg">
        <CircleCheck size={18} aria-hidden="true" /> Sync applied
      </h3>
      <ul className="list-disc space-y-1 pl-5 text-sm text-fg-secondary">
        <li>{result.created} added as employees</li>
        <li>{result.updated} updated</li>
        <li>{result.offboarded} offboarded</li>
        {result.skipped > 0 && <li>{result.skipped} skipped because of an error</li>}
      </ul>
    </section>
  );
}

function PreviewView({
  preview,
  departments,
  filter,
  onFilter,
}: {
  preview: DirectorySyncPreview;
  departments: DirectoryDepartment[];
  filter: Filter;
  onFilter: (f: Filter) => void;
}) {
  const rows = useMemo(() => preview.rows.filter((r) => filter === 'ALL' || r.action === filter), [preview, filter]);
  return (
    <section aria-labelledby="dir-preview" className="space-y-4">
      <div>
        <h3 id="dir-preview" className="text-base font-semibold text-fg">
          Preview from {when(preview.startedAt)}
        </h3>
        <p className="text-sm text-fg-secondary">Nothing has been saved yet. Check it, then apply.</p>
      </div>

      {preview.unlinkedOrgUnits.length > 0 && <OrgUnitLinks units={preview.unlinkedOrgUnits} departments={departments} />}

      {preview.leavers.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-sm font-semibold text-fg">No longer in the directory ({preview.leavers.length})</h4>
          <ul className="space-y-1 text-sm text-fg-secondary">
            {preview.leavers.map((l) => (
              <li key={l.userId}>
                <span className="font-medium text-fg">{l.fullName}</span> ({l.email}) · {LEAVER_REASON_LABELS[l.reason]} ·{' '}
                {l.action === 'OFFBOARD' ? 'will be offboarded' : l.action === 'PROTECTED' ? 'a Super Admin: never offboarded by the sync' : 'listed only'}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div role="group" aria-label="Show people" className="flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <Button key={f.value} size="sm" variant={filter === f.value ? 'primary' : 'secondary'} aria-pressed={filter === f.value} onClick={() => onFilter(f.value)}>
            {f.label} ({f.count(preview)})
          </Button>
        ))}
      </div>

      {rows.length === 0 ? (
        <p className="text-sm text-fg-secondary">No one in this group.</p>
      ) : (
        <div className="overflow-x-auto rounded-md border border-border-subtle">
          <table className="w-full border-collapse">
            <caption className="sr-only">Directory sync preview, one row per person</caption>
            <thead className="bg-surface-subtle">
              <tr>
                <th scope="col" className={headCell}>Person</th>
                <th scope="col" className={headCell}>Org unit</th>
                <th scope="col" className={headCell}>Result</th>
                <th scope="col" className={headCell}>Details</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.email} className="border-t border-border-subtle align-top">
                  <th scope="row" className="px-3 py-2 text-left font-normal">
                    <span className="block text-sm font-semibold text-fg">{r.fullName}</span>
                    <span className="block text-xs text-fg-secondary">{r.email}</span>
                  </th>
                  <td className="px-3 py-2 text-sm text-fg-secondary">{r.orgUnitPath}</td>
                  <td className="px-3 py-2">
                    <Pill tone={ACTION_LABEL[r.action].tone}>{ACTION_LABEL[r.action].text}</Pill>
                  </td>
                  <td className="px-3 py-2 text-sm">
                    <RowDetails row={r} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function OrgUnitLinks({ units, departments }: { units: DirectorySyncPreview['unlinkedOrgUnits']; departments: DirectoryDepartment[] }) {
  return (
    <div className="space-y-2 rounded-md bg-surface-subtle p-3">
      <h4 className="text-sm font-semibold text-fg">Org units without a department</h4>
      <p className="text-sm text-fg-secondary">People in these org units keep their current department. Link each one to a department to fill it in.</p>
      <ul className="space-y-2">
        {units.map((u) => (
          <OrgUnitLink key={u.orgUnitPath} path={u.orgUnitPath} people={u.people} departments={departments} />
        ))}
      </ul>
    </div>
  );
}

function OrgUnitLink({ path, people, departments }: { path: string; people: number; departments: DirectoryDepartment[] }) {
  const queryClient = useQueryClient();
  const id = useId();
  const [departmentId, setDepartmentId] = useState('');
  const link = useMutation({
    mutationFn: () => api.put<DirectoryDepartment[]>('/directory-sync/org-units', { orgUnitPath: path, departmentId }),
    onSuccess: async () => {
      toast.success(`${path} is now linked.`);
      await queryClient.invalidateQueries({ queryKey: ['directory-sync'] });
    },
    onError: (err) => toast.error(errorMessage(err)),
  });
  return (
    <li className="flex flex-wrap items-center gap-2 text-sm">
      <label htmlFor={id} className="min-w-48 text-fg">
        {path} <span className="text-fg-secondary">({people} {people === 1 ? 'person' : 'people'})</span>
      </label>
      <select id={id} value={departmentId} onChange={(e) => setDepartmentId(e.target.value)} className="h-9 rounded-md border border-border-strong bg-surface px-2 text-fg">
        <option value="">Choose a department</option>
        {departments.map((d) => (
          <option key={d.id} value={d.id}>
            {d.name}
            {d.orgUnitPath ? ` (linked to ${d.orgUnitPath})` : ''}
          </option>
        ))}
      </select>
      <Button size="sm" disabled={!departmentId || link.isPending} onClick={() => link.mutate()} aria-label={`Link ${path}`}>
        Link
      </Button>
    </li>
  );
}

function RowDetails({ row }: { row: DirectorySyncRow }) {
  if (row.errors.length === 0 && row.changes.length === 0 && row.warnings.length === 0) return <span className="text-fg-muted">—</span>;
  return (
    <ul className="space-y-1">
      {row.errors.map((e) => (
        <li key={e} className="text-pill-review-fg">
          {e}
        </li>
      ))}
      {row.changes.map((c) => (
        <li key={c.field} className="text-fg-secondary">
          <span className="font-medium text-fg">{c.label}:</span> {c.from !== null ? `${c.from} → ` : ''}
          {c.to}
        </li>
      ))}
      {row.warnings.map((w) => (
        <li key={w} className="text-fg-secondary">
          <TriangleAlert size={12} aria-hidden="true" className="mr-1 inline" />
          {w}
        </li>
      ))}
    </ul>
  );
}

function RunHistory({ runs }: { runs: DirectorySyncRunSummary[] }) {
  return (
    <section aria-labelledby="dir-runs" className="space-y-2">
      <h3 id="dir-runs" className="text-base font-semibold text-fg">
        Recent runs
      </h3>
      <ul className="space-y-1 text-sm text-fg-secondary">
        {runs.map((r) => (
          <li key={r.id}>
            <span className="font-medium text-fg">{when(r.startedAt)}</span> · {r.trigger === 'NIGHTLY' ? 'Nightly' : `Sync now by ${r.startedBy ?? 'someone'}`} · {RUN_STATUS[r.status]}
            {r.appliedAt && ` by ${r.appliedBy}`}
            {r.counts && ` · ${r.counts.new} new, ${r.counts.update} updates, ${r.counts.error} skipped, ${r.counts.missing} not in the directory`}
            {r.error && <span className="block text-pill-review-fg">{r.error}</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}

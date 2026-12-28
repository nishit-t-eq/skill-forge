import { ASSIGNMENT_STATUS_FILTERS, ASSIGNMENT_STATUS_LABELS, type AssignmentListItem } from '@skillforge/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Package, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { DangerConfirmModal } from '@/components/DangerConfirmModal';
import { PdfButton } from '@/components/PdfButton';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Pill } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { formatLongDate, humanize } from '@/lib/formatters';
import { useCan } from '@/lib/permissions';
import { ChangeAssignmentDrawer, ReassignDrawer } from './AssignmentDrawers';
import { assignmentKeys, assignmentsApi, EMPTY_FILTERS, type AssignmentFilters } from './assignmentsApi';

const headCell = 'px-3 py-3 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary';
const fieldClass = 'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-sm text-fg';

type Action = { kind: 'cancel' | 'change' | 'reassign' | 'complete'; item: AssignmentListItem };

export function errorText(err: unknown): string {
  return err instanceof ApiError ? err.message : 'Something went wrong. Please try again.';
}

export function AssignmentStatus({ item }: { item: AssignmentListItem }) {
  const tone = item.status === 'COMPLETED' ? 'dedicated' : item.status === 'ACTIVE' ? 'brand' : 'neutral';
  return (
    <span className="flex flex-wrap gap-1">
      <Pill tone={tone}>{ASSIGNMENT_STATUS_LABELS[item.status]}</Pill>
      {item.overdue && <Pill tone="review">Overdue</Pill>}
      {item.completedManually && <Pill tone="neutral">Marked complete by hand</Pill>}
    </span>
  );
}

/**
 * The Assignments page (ADR-030 item 3): every assignment in the viewer's scope, with filters, and the
 * actions that fix a wrong one. Managers act on their own team; L&D Admins can also mark complete;
 * Auditors read only. Bundles themselves are built in Content Studio.
 */
export function AssignmentsPage() {
  const queryClient = useQueryClient();
  const canAssign = useCan('assignment:create');
  const canBuildBundles = useCan('content:manage');
  const canSeeMatrix = useCan('matrix:read');
  const canExport = useCan('report:export');
  const [filters, setFilters] = useState<AssignmentFilters>(EMPTY_FILTERS);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [action, setAction] = useState<Action | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const ids = { q: useId(), status: useId(), bundle: useId(), course: useId(), manager: useId(), dept: useId(), from: useId(), to: useId() };

  const list = useQuery({
    queryKey: assignmentKeys.list(filters, page),
    queryFn: ({ signal }) => assignmentsApi.list(filters, page, signal),
    placeholderData: keepPreviousData,
  });
  const options = useQuery({ queryKey: assignmentKeys.options, queryFn: ({ signal }) => assignmentsApi.options(signal) });
  const data = list.data;
  useEffect(() => {
    if (data && !list.isPlaceholderData && page > data.pageCount) setPage(data.pageCount);
  }, [data, page, list.isPlaceholderData]);

  const set = (patch: Partial<AssignmentFilters>) => {
    setFilters((f) => ({ ...f, ...patch }));
    setPage(1);
  };
  const close = () => {
    setAction(null);
    setActionError(null);
  };
  const refresh = () =>
    Promise.all([queryClient.invalidateQueries({ queryKey: assignmentKeys.all }), queryClient.invalidateQueries({ queryKey: ['matrix'] })]);

  const cancel = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => assignmentsApi.cancel(id, { reason }),
    onSuccess: async (res) => {
      await refresh();
      toast.success(`Cancelled: ${res.assignment.bundle.title} for ${res.assignment.person.fullName}.`);
      close();
    },
    onError: (err) => setActionError(errorText(err)),
  });
  const complete = useMutation({
    mutationFn: ({ id, note }: { id: string; note: string }) => assignmentsApi.complete(id, { note }),
    onSuccess: async (res) => {
      await refresh();
      const certs = res.certificatesIssued ?? 0;
      toast.success(
        `Marked complete: ${res.assignment.person.fullName}, ${res.completedCourses ?? 0} course${res.completedCourses === 1 ? '' : 's'} passed by hand${certs ? `, ${certs} certificate${certs === 1 ? '' : 's'} issued` : ''}.`,
      );
      close();
    },
    onError: (err) => setActionError(errorText(err)),
  });

  const submitSearch = (e: FormEvent) => {
    e.preventDefault();
    set({ q: search });
  };
  const pages = data?.pageCount ?? 1;
  const filtered = JSON.stringify(filters) !== JSON.stringify(EMPTY_FILTERS);

  return (
    <div className="space-y-4">
      <p className="text-sm text-fg-secondary">
        {canAssign ? 'Cancel, move, reassign or mark complete the assignments of people in your scope.' : 'You can read assignments. Managers and L&D Admins change them.'}{' '}
        {canSeeMatrix && canAssign && (
          <>
            To assign a bundle, use{' '}
            <Link to="/matrix" className="text-brand underline underline-offset-2 hover:no-underline">
              the Weekly Matrix
            </Link>
            .{' '}
          </>
        )}
        {canBuildBundles && (
          <>
            Bundles are built in{' '}
            <Link to="/content/bundles" className="text-brand underline underline-offset-2 hover:no-underline">
              Content Studio → Bundles
            </Link>
            .
          </>
        )}
      </p>

      <Card className="p-4">
        <form onSubmit={submitSearch} aria-label="Filter assignments" className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="space-y-1">
            <label htmlFor={ids.q} className="block text-xs font-medium text-fg-secondary">
              Person
            </label>
            <div className="flex gap-2">
              <input id={ids.q} type="search" className={fieldClass} placeholder="Name, email or code" value={search} onChange={(e) => setSearch(e.target.value)} />
              <Button type="submit" size="sm" className="h-9">
                Search
              </Button>
            </div>
          </div>
          <Select id={ids.status} label="Status" value={filters.status} onChange={(v) => set({ status: v })} empty="Any status">
            {ASSIGNMENT_STATUS_FILTERS.map((s) => (
              <option key={s} value={s}>
                {ASSIGNMENT_STATUS_LABELS[s]}
              </option>
            ))}
          </Select>
          <Select id={ids.bundle} label="Bundle" value={filters.bundleId} onChange={(v) => set({ bundleId: v })} empty="Any bundle">
            {options.data?.bundles.map((b) => (
              <option key={b.id} value={b.id}>
                {b.title}
              </option>
            ))}
          </Select>
          <Select id={ids.course} label="Course" value={filters.courseId} onChange={(v) => set({ courseId: v })} empty="Any course">
            {options.data?.courses.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </Select>
          <Select id={ids.manager} label="Manager" value={filters.managerId} onChange={(v) => set({ managerId: v })} empty="Any manager">
            {options.data?.managers.map((m) => (
              <option key={m.id} value={m.id}>
                {m.fullName}
              </option>
            ))}
          </Select>
          <Select id={ids.dept} label="Department" value={filters.departmentId} onChange={(v) => set({ departmentId: v })} empty="Any department">
            {options.data?.departments.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </Select>
          <div className="space-y-1">
            <label htmlFor={ids.from} className="block text-xs font-medium text-fg-secondary">
              Due from
            </label>
            <input id={ids.from} type="date" className={fieldClass} value={filters.dueFrom} onChange={(e) => set({ dueFrom: e.target.value })} />
          </div>
          <div className="space-y-1">
            <label htmlFor={ids.to} className="block text-xs font-medium text-fg-secondary">
              Due to
            </label>
            <input id={ids.to} type="date" className={fieldClass} value={filters.dueTo} onChange={(e) => set({ dueTo: e.target.value })} />
          </div>
          {filtered && (
            <div className="flex items-end sm:col-span-2 lg:col-span-4">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setSearch('');
                  set(EMPTY_FILTERS);
                }}
              >
                Clear filters
              </Button>
            </div>
          )}
        </form>
      </Card>

      <Card className="overflow-x-auto" aria-busy={list.isFetching}>
        {list.isPending ? (
          <div role="status" aria-label="Loading assignments" className="skeleton m-4 h-40" />
        ) : list.isError ? (
          <StateMessage role="alert" icon={TriangleAlert} title="Could not load assignments" body={list.error.message} />
        ) : data!.items.length === 0 ? (
          <StateMessage icon={Package} title="No assignments" body="No assignments match these filters." />
        ) : (
          <table className="w-full text-sm">
            <caption className="sr-only">Assignments, {data!.total} in all</caption>
            <thead className="border-b border-border-subtle">
              <tr>
                <th scope="col" className={headCell}>
                  Person
                </th>
                <th scope="col" className={headCell}>
                  Bundle
                </th>
                <th scope="col" className={headCell}>
                  Status
                </th>
                <th scope="col" className={headCell}>
                  Progress
                </th>
                <th scope="col" className={headCell}>
                  Due
                </th>
                <th scope="col" className={headCell}>
                  Hours a day
                </th>
                <th scope="col" className={headCell}>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {data!.items.map((i) => (
                <Row key={i.id} item={i} canExport={canExport} onAction={(kind) => setAction({ kind, item: i })} />
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {data && pages > 1 && (
        <nav aria-label="Pages" className="flex items-center justify-end gap-2 text-sm text-fg-secondary">
          <Button size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            Previous
          </Button>
          <span aria-live="polite">
            Page {page} of {pages} · {data.total} assignments
          </span>
          <Button size="sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>
            Next
          </Button>
        </nav>
      )}

      <DangerConfirmModal
        open={action?.kind === 'cancel'}
        title="Cancel this assignment?"
        impact={action && <Impact item={action.item} />}
        warning="Planned training from today on is removed and courses not finished are closed. A cancelled assignment cannot be reopened; assign the bundle again if needed."
        confirmLabel="Cancel assignment"
        reason={{ label: 'Reason', minLength: 3, maxLength: 500, hint: 'Kept with the assignment and in the audit log.' }}
        pending={cancel.isPending}
        error={action?.kind === 'cancel' ? actionError : null}
        onConfirm={({ reason }) => action && cancel.mutate({ id: action.item.id, reason })}
        onCancel={close}
      />
      <DangerConfirmModal
        open={action?.kind === 'complete'}
        title="Mark this assignment complete?"
        impact={action && <Impact item={action.item} />}
        warning="Every course not yet passed is marked passed by hand. A certificate is issued only for courses that issue one on completion. This is recorded in the audit log and cannot be undone here."
        confirmLabel="Mark complete"
        reason={{ label: 'Note', minLength: 3, maxLength: 1000, hint: 'Why it is complete, for example training done elsewhere.' }}
        pending={complete.isPending}
        error={action?.kind === 'complete' ? actionError : null}
        onConfirm={({ reason }) => action && complete.mutate({ id: action.item.id, note: reason })}
        onCancel={close}
      />
      {action?.kind === 'change' && <ChangeAssignmentDrawer item={action.item} onClose={close} onDone={refresh} />}
      {action?.kind === 'reassign' && <ReassignDrawer item={action.item} people={options.data?.people ?? []} onClose={close} onDone={refresh} />}
    </div>
  );
}

function Select({ id, label, value, onChange, empty, children }: { id: string; label: string; value: string; onChange: (v: string) => void; empty: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-xs font-medium text-fg-secondary">
        {label}
      </label>
      <select id={id} className={fieldClass} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{empty}</option>
        {children}
      </select>
    </div>
  );
}

function Impact({ item }: { item: AssignmentListItem }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
      <dt className="text-fg-secondary">Person</dt>
      <dd>{item.person.fullName}</dd>
      <dt className="text-fg-secondary">Bundle</dt>
      <dd>{item.bundle.title}</dd>
      <dt className="text-fg-secondary">Progress</dt>
      <dd>
        {item.progress.passed} of {item.progress.courses} courses passed ({item.progress.pct}%)
      </dd>
      <dt className="text-fg-secondary">Due</dt>
      <dd>{item.dueDate ? formatLongDate(item.dueDate) : 'No due date'}</dd>
    </dl>
  );
}

function Row({ item: i, canExport, onAction }: { item: AssignmentListItem; canExport: boolean; onAction: (kind: Action['kind']) => void }) {
  const who = `${i.person.fullName}, ${i.bundle.title}`;
  const actions: { kind: Action['kind']; label: string; allowed: boolean }[] = [
    { kind: 'change', label: 'Change dates', allowed: i.can.change },
    { kind: 'reassign', label: 'Reassign', allowed: i.can.reassign },
    { kind: 'cancel', label: 'Cancel', allowed: i.can.cancel },
    { kind: 'complete', label: 'Mark complete', allowed: i.can.complete },
  ];
  return (
    <tr className="align-top hover:bg-surface-hover">
      <th scope="row" className="px-3 py-2 text-left font-medium text-fg">
        {i.person.fullName}
        <span className="block text-xs font-normal text-fg-secondary">{i.person.email}</span>
        {canExport && (
          <PdfButton size="sm" variant="ghost" className="-ml-3" path={`/people/${i.person.id}/transcript/pdf`} fallbackName="training-transcript.pdf">
            Transcript <span className="sr-only">of {i.person.fullName}</span>
          </PdfButton>
        )}
      </th>
      <td className="px-3 py-2 text-fg">
        {i.bundle.title}
        <span className="block text-xs text-fg-secondary">{humanize(i.reason)}</span>
      </td>
      <td className="px-3 py-2">
        <AssignmentStatus item={i} />
        {i.cancelled && <span className="mt-1 block text-xs text-fg-secondary">Reason: {i.cancelled.reason}</span>}
        {i.replacedBy && <span className="block text-xs text-fg-secondary">Reassigned to {i.replacedBy.person?.fullName ?? 'another person'}</span>}
        {i.replaces && <span className="block text-xs text-fg-secondary">Reassigned from {i.replaces.person?.fullName ?? 'another person'}</span>}
      </td>
      <td className="px-3 py-2 text-fg">
        {i.progress.passed}/{i.progress.courses} passed
        <span className="block text-xs text-fg-secondary">{i.progress.pct}% overall</span>
      </td>
      <td className="px-3 py-2 text-fg">
        {i.dueDate ? formatLongDate(i.dueDate) : 'No due date'}
        {i.plannedFinish && i.status === 'ACTIVE' && <span className="block text-xs text-fg-secondary">Planned finish {formatLongDate(i.plannedFinish)}</span>}
      </td>
      <td className="px-3 py-2 text-fg">{i.hoursPerDay == null ? '–' : `${i.hoursPerDay}h`}</td>
      <td className="px-3 py-2">
        <div className="flex flex-wrap justify-end gap-1">
          {actions
            .filter((a) => a.allowed)
            .map((a) => (
              <Button key={a.kind} size="sm" variant={a.kind === 'cancel' || a.kind === 'complete' ? 'ghost' : 'secondary'} onClick={() => onAction(a.kind)}>
                {a.label}{' '}
                <span className="sr-only">for {who}</span>
              </Button>
            ))}
        </div>
      </td>
    </tr>
  );
}

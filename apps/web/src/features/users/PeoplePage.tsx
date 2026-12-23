import { describeWeek, isStandardWeek, ROLE_CODES, ROLE_NAMES, type PeoplePage as PeoplePageData, type PersonListItem } from '@skillforge/shared';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Clock, FolderSync, Search, TriangleAlert, Upload, UserPlus, Users } from 'lucide-react';
import { useDeferredValue, useEffect, useId, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Pill } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { api } from '@/lib/apiClient';
import { useCan } from '@/lib/permissions';
import { AddPersonDrawer } from './AddPersonDrawer';
import { DirectorySyncDrawer } from './DirectorySyncDrawer';
import { PasswordActions, PasswordStatusCell } from './PasswordActions';
import { PersonPanel, StatusPill } from './PersonPanel';
import { PeopleImportDrawer } from './PeopleImportDrawer';
import { usePersonOptions } from './personForm';
import { WorkHoursDrawer } from './WorkHoursDrawer';

const PAGE_SIZE = 25;
const headCell = 'px-3 py-3 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary';
const filterClass = 'h-9 rounded-md border border-border-strong bg-surface px-2 text-base text-fg';

interface Filters {
  departmentId: string;
  managerId: string;
  role: string;
  status: 'ACTIVE' | 'OFFBOARDED' | 'ALL';
}
const NO_FILTERS: Filters = { departmentId: '', managerId: '', role: '', status: 'ACTIVE' };

/**
 * The People screen (ADR-030): everyone in the viewer's scope, with search and filters, one page at a time.
 * Add a person, open one to change details and roles or to deactivate a leaver; import from CSV, directory
 * sync, temporary passwords and working hours as before.
 */
export function PeoplePage() {
  const [q, setQ] = useState('');
  const query = useDeferredValue(q.trim());
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [editingHours, setEditingHours] = useState<PersonListItem | null>(null);
  const [importing, setImporting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const canManage = useCan('user:manage');
  const { departments, managers } = usePersonOptions();
  const ids = { dept: useId(), mgr: useId(), role: useId(), status: useId() };

  useEffect(() => setPage(1), [query, filters]);

  const params = {
    q: query || undefined,
    departmentId: filters.departmentId || undefined,
    managerId: filters.managerId || undefined,
    role: filters.role || undefined,
    status: filters.status,
    page: String(page),
    pageSize: String(PAGE_SIZE),
  };
  const people = useQuery({
    queryKey: ['people', 'list', params],
    queryFn: ({ signal }) => api.get<PeoplePageData>('/people', params, signal),
    placeholderData: keepPreviousData,
  });
  const set = (field: keyof Filters) => (e: { target: { value: string } }) => setFilters((f) => ({ ...f, [field]: e.target.value }));
  const data = people.data;
  const from = data && data.total > 0 ? (data.page - 1) * data.pageSize + 1 : 0;
  const to = data ? Math.min(data.total, data.page * data.pageSize) : 0;

  return (
    <Card>
      <header className="space-y-3 border-b border-border-subtle px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold text-fg">People</h2>
          {canManage && (
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="primary" onClick={() => setAdding(true)}>
                <UserPlus size={16} aria-hidden="true" /> Add person
              </Button>
              <Button onClick={() => setImporting(true)}>
                <Upload size={16} aria-hidden="true" /> Import from CSV
              </Button>
              <Button onClick={() => setSyncing(true)}>
                <FolderSync size={16} aria-hidden="true" /> Directory sync
              </Button>
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-end gap-3" role="search" aria-label="Find people">
          <label className="relative">
            <span className="sr-only">Search people</span>
            <Search size={16} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg-muted" />
            <input
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Name, email or employee code…"
              className="h-9 w-64 rounded-md border border-border-strong bg-surface pl-9 pr-3 text-base text-fg"
            />
          </label>
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.dept} className="text-xs font-medium text-fg-secondary">
              Department
            </label>
            <select id={ids.dept} className={filterClass} value={filters.departmentId} onChange={set('departmentId')}>
              <option value="">All departments</option>
              {departments.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.mgr} className="text-xs font-medium text-fg-secondary">
              Manager
            </label>
            <select id={ids.mgr} className={filterClass} value={filters.managerId} onChange={set('managerId')}>
              <option value="">Any manager</option>
              {managers.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.fullName}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.role} className="text-xs font-medium text-fg-secondary">
              Role
            </label>
            <select id={ids.role} className={filterClass} value={filters.role} onChange={set('role')}>
              <option value="">Any role</option>
              {ROLE_CODES.map((r) => (
                <option key={r} value={r}>
                  {ROLE_NAMES[r]}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.status} className="text-xs font-medium text-fg-secondary">
              Status
            </label>
            <select id={ids.status} className={filterClass} value={filters.status} onChange={set('status')}>
              <option value="ACTIVE">Active</option>
              <option value="OFFBOARDED">Deactivated</option>
              <option value="ALL">Everyone</option>
            </select>
          </div>
        </div>
      </header>
      {people.isPending ? (
        <div role="status" aria-label="Loading people" className="space-y-2 p-4">
          {Array.from({ length: 5 }, (_, i) => (
            <div key={i} className="skeleton h-10" />
          ))}
        </div>
      ) : people.isError ? (
        <StateMessage role="alert" icon={TriangleAlert} title="Could not load people" body="Please try again in a moment." />
      ) : data!.items.length === 0 ? (
        <StateMessage icon={Users} title="No one matches" body="Try another search or filter." />
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1100px] border-collapse">
              <caption className="sr-only">People, their roles and working hours</caption>
              <thead className="bg-surface-subtle">
                <tr>
                  <th scope="col" className={headCell}>Name</th>
                  <th scope="col" className={headCell}>Department</th>
                  <th scope="col" className={headCell}>Manager</th>
                  <th scope="col" className={headCell}>Roles</th>
                  <th scope="col" className={headCell}>Working hours</th>
                  <th scope="col" className={headCell}>Password sign-in</th>
                  <th scope="col" className={headCell}><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {data!.items.map((u) => (
                  <tr key={u.id} className="border-t border-border-subtle align-top hover:bg-surface-hover">
                    <th scope="row" className="px-3 py-3 text-left font-normal">
                      <button type="button" onClick={() => setOpenId(u.id)} className="text-left text-sm font-semibold text-brand underline-offset-2 hover:underline">
                        {u.fullName}
                      </button>
                      <span className="block text-xs text-fg-secondary">{u.email}</span>
                      {u.status !== 'ACTIVE' && (
                        <span className="mt-1 block">
                          <StatusPill status={u.status} />
                        </span>
                      )}
                    </th>
                    <td className="px-3 py-3 text-sm text-fg-secondary">{u.department?.name ?? '—'}</td>
                    <td className="px-3 py-3 text-sm text-fg-secondary">{u.manager?.fullName ?? '—'}</td>
                    <td className="px-3 py-3 text-sm">
                      <span className="flex flex-wrap gap-1">
                        {u.roles.map((r) => (
                          <Pill key={r} tone={r === 'EMPLOYEE' ? 'neutral' : 'brand'}>
                            {ROLE_NAMES[r]}
                          </Pill>
                        ))}
                      </span>
                    </td>
                    <td className="px-3 py-3 text-sm">
                      {isStandardWeek(u.workHours) ? (
                        <span className="text-fg-secondary">Standard · 8h a day</span>
                      ) : (
                        <Pill tone="floating">
                          <Clock size={11} aria-hidden="true" /> {describeWeek(u.workHours)}
                        </Pill>
                      )}
                    </td>
                    <td className="px-3 py-3 text-sm">
                      <PasswordStatusCell status={u.passwordStatus} />
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex flex-wrap justify-end gap-2">
                        <Button size="sm" onClick={() => setOpenId(u.id)} aria-label={`Open ${u.fullName}`}>
                          Open
                        </Button>
                        {u.status === 'ACTIVE' && <PasswordActions user={u} />}
                        <Button size="sm" onClick={() => setEditingHours(u)} aria-label={`Edit hours for ${u.fullName}`}>
                          Edit hours
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <nav aria-label="Pages" className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle px-4 py-3 text-sm text-fg-secondary">
            <p aria-live="polite">
              Showing {from}–{to} of {data!.total}
            </p>
            <div className="flex gap-2">
              <Button size="sm" onClick={() => setPage((n) => n - 1)} disabled={page <= 1}>
                Previous
              </Button>
              <Button size="sm" onClick={() => setPage((n) => n + 1)} disabled={to >= data!.total}>
                Next
              </Button>
            </div>
          </nav>
        </>
      )}
      {openId && <PersonPanel key={openId} personId={openId} onClose={() => setOpenId(null)} />}
      {adding && (
        <AddPersonDrawer
          onClose={() => setAdding(false)}
          onOpenPerson={(id) => {
            setAdding(false);
            setOpenId(id);
          }}
        />
      )}
      {editingHours && <WorkHoursDrawer key={editingHours.id} user={editingHours} onClose={() => setEditingHours(null)} />}
      {importing && <PeopleImportDrawer onClose={() => setImporting(false)} />}
      {syncing && <DirectorySyncDrawer onClose={() => setSyncing(false)} />}
    </Card>
  );
}

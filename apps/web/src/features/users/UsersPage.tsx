import { describeWeek, isStandardWeek, type UserListItem } from '@skillforge/shared';
import { useQuery } from '@tanstack/react-query';
import { Clock, FolderSync, Search, TriangleAlert, Upload, Users } from 'lucide-react';
import { useDeferredValue, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Pill } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { api } from '@/lib/apiClient';
import { humanize } from '@/lib/formatters';
import { useCan } from '@/lib/permissions';
import { PasswordActions, PasswordStatusCell } from './PasswordActions';
import { DirectorySyncDrawer } from './DirectorySyncDrawer';
import { PeopleImportDrawer } from './PeopleImportDrawer';
import { WorkHoursDrawer } from './WorkHoursDrawer';

const fetchUsers = (q: string, signal?: AbortSignal) => api.get<UserListItem[]>('/users', { q: q.trim(), limit: '500' }, signal);

const headCell = 'px-3 py-3 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary';

/** People list for admins, with each employee's working hours (ADR-009). */
export function UsersPage() {
  const [q, setQ] = useState('');
  const query = useDeferredValue(q);
  const [editing, setEditing] = useState<UserListItem | null>(null);
  const [importing, setImporting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const canManage = useCan('user:manage');
  const users = useQuery({ queryKey: ['users', query], queryFn: ({ signal }) => fetchUsers(query, signal) });

  return (
    <Card>
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle px-4 py-3">
        <h2 className="text-lg font-semibold text-fg">People</h2>
        <div className="flex flex-wrap items-center gap-2">
          {canManage && (
            <Button onClick={() => setImporting(true)}>
              <Upload size={16} aria-hidden="true" /> Import from CSV
            </Button>
          )}
          {canManage && (
            <Button onClick={() => setSyncing(true)}>
              <FolderSync size={16} aria-hidden="true" /> Directory sync
            </Button>
          )}
          <label className="relative">
            <span className="sr-only">Search people</span>
            <Search size={16} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg-muted" />
            <input
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search name or email…"
              className="h-9 w-64 rounded-md border border-border-strong bg-surface pl-9 pr-3 text-base text-fg"
            />
          </label>
        </div>
      </header>
      {users.isPending ? (
        <div role="status" aria-label="Loading people" className="space-y-2 p-4">
          {Array.from({ length: 5 }, (_, i) => (
            <div key={i} className="skeleton h-10" />
          ))}
        </div>
      ) : users.isError ? (
        <StateMessage role="alert" icon={TriangleAlert} title="Could not load people" body="Please try again in a moment." />
      ) : users.data.length === 0 ? (
        <StateMessage icon={Users} title="No one matches" body="Try another name or email." />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1040px] border-collapse">
            <caption className="sr-only">People and their working hours</caption>
            <thead className="bg-surface-subtle">
              <tr>
                <th scope="col" className={headCell}>Name</th>
                <th scope="col" className={headCell}>Department</th>
                <th scope="col" className={headCell}>Manager</th>
                <th scope="col" className={headCell}>Model</th>
                <th scope="col" className={headCell}>Working hours</th>
                <th scope="col" className={headCell}>Password sign-in</th>
                <th scope="col" className={headCell}><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {users.data.map((u) => (
                <tr key={u.id} className="border-t border-border-subtle align-top hover:bg-surface-hover">
                  <th scope="row" className="px-3 py-3 text-left font-normal">
                    <span className="block text-sm font-semibold text-fg">{u.fullName}</span>
                    <span className="block text-xs text-fg-secondary">{u.email}</span>
                  </th>
                  <td className="px-3 py-3 text-sm text-fg-secondary">{u.department ?? '—'}</td>
                  <td className="px-3 py-3 text-sm text-fg-secondary">{u.managerName ?? '—'}</td>
                  <td className="px-3 py-3 text-sm text-fg-secondary">{humanize(u.resourceModel)}</td>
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
                      <PasswordActions user={u} />
                      <Button size="sm" onClick={() => setEditing(u)} aria-label={`Edit hours for ${u.fullName}`}>
                        Edit hours
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing && <WorkHoursDrawer key={editing.id} user={editing} onClose={() => setEditing(null)} />}
      {importing && <PeopleImportDrawer onClose={() => setImporting(false)} />}
      {syncing && <DirectorySyncDrawer onClose={() => setSyncing(false)} />}
    </Card>
  );
}

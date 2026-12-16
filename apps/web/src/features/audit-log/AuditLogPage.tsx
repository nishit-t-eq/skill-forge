import type { AuditLogEntry, AuditLogPage as AuditPage, UserListItem } from '@skillforge/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, ScrollText, TriangleAlert } from 'lucide-react';
import { Fragment, useId, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Pill } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { api } from '@/lib/apiClient';
import { humanize } from '@/lib/formatters';

export interface AuditFilters {
  actorId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  from: string;
  to: string;
}

const EMPTY: AuditFilters = { actorId: '', action: '', resourceType: '', resourceId: '', from: '', to: '' };

/** Record types that appear in the audit trail, for the filter list. */
const RECORD_TYPES = ['user', 'assignment', 'course', 'course_version', 'asset', 'bundle', 'public_holiday', 'work_pattern', 'enrollment', 'route'];

const PAGE_SIZE = 50;

function params(f: AuditFilters, before?: number): Record<string, string> {
  const p: Record<string, string> = { limit: String(PAGE_SIZE) };
  for (const [k, v] of Object.entries(f)) if (v.trim()) p[k] = v.trim();
  if (before) p.before = String(before);
  return p;
}

const timeFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

const inputClass = 'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg';
const headCell = 'px-3 py-3 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary';

/**
 * Read-only audit trail (ADR-014): every change by any user, newest first. Entries cannot be
 * edited or deleted here.
 */
export function AuditLogPage() {
  const [draft, setDraft] = useState<AuditFilters>(EMPTY);
  const [filters, setFilters] = useState<AuditFilters>(EMPTY);
  const [open, setOpen] = useState<number | null>(null);
  const ids = { actor: useId(), action: useId(), type: useId(), record: useId(), from: useId(), to: useId() };

  const people = useQuery({
    queryKey: ['users', 'audit-filter'],
    queryFn: ({ signal }) => api.get<UserListItem[]>('/users', { limit: '500' }, signal),
    staleTime: 5 * 60_000,
  });

  const log = useInfiniteQuery({
    queryKey: ['audit-logs', filters],
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam, signal }) => api.get<AuditPage>('/audit-logs', params(filters, pageParam), signal),
    getNextPageParam: (last) => last.nextBefore ?? undefined,
  });

  const entries: AuditLogEntry[] = log.data?.pages.flatMap((p) => p.entries) ?? [];
  const set = (k: keyof AuditFilters) => (e: { target: { value: string } }) => setDraft((d) => ({ ...d, [k]: e.target.value }));

  return (
    <div className="space-y-4">
      <Card>
        <form
          className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-6"
          onSubmit={(e) => {
            e.preventDefault();
            setOpen(null);
            setFilters(draft);
          }}
        >
          <div>
            <label htmlFor={ids.actor} className="mb-1 block text-sm font-medium text-fg">
              Person
            </label>
            <select id={ids.actor} className={inputClass} value={draft.actorId} onChange={set('actorId')}>
              <option value="">Everyone</option>
              {(people.data ?? []).map((u) => (
                <option key={u.id} value={u.id}>
                  {u.fullName}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor={ids.action} className="mb-1 block text-sm font-medium text-fg">
              Action starts with
            </label>
            <input id={ids.action} className={inputClass} placeholder="course." value={draft.action} onChange={set('action')} />
          </div>
          <div>
            <label htmlFor={ids.type} className="mb-1 block text-sm font-medium text-fg">
              Record type
            </label>
            <select id={ids.type} className={inputClass} value={draft.resourceType} onChange={set('resourceType')}>
              <option value="">Any</option>
              {RECORD_TYPES.map((t) => (
                <option key={t} value={t}>
                  {humanize(t)}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor={ids.record} className="mb-1 block text-sm font-medium text-fg">
              Record ID
            </label>
            <input id={ids.record} className={inputClass} value={draft.resourceId} onChange={set('resourceId')} />
          </div>
          <div>
            <label htmlFor={ids.from} className="mb-1 block text-sm font-medium text-fg">
              From
            </label>
            <input id={ids.from} type="date" className={inputClass} value={draft.from} onChange={set('from')} />
          </div>
          <div>
            <label htmlFor={ids.to} className="mb-1 block text-sm font-medium text-fg">
              To
            </label>
            <input id={ids.to} type="date" className={inputClass} value={draft.to} onChange={set('to')} />
          </div>
          <div className="flex gap-2 sm:col-span-2 lg:col-span-6">
            <Button type="submit">Apply filters</Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setDraft(EMPTY);
                setFilters(EMPTY);
              }}
            >
              Clear
            </Button>
          </div>
        </form>
      </Card>

      <Card>
        {log.isPending ? (
          <div role="status" aria-label="Loading audit log" className="space-y-2 p-4">
            <div className="skeleton h-10" />
            <div className="skeleton h-10" />
          </div>
        ) : log.isError ? (
          <StateMessage role="alert" icon={TriangleAlert} title="Could not load the audit log" body="Please try again in a moment." />
        ) : entries.length === 0 ? (
          <StateMessage icon={ScrollText} title="No entries match these filters" body="Try a wider date range or clear the filters." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <caption className="sr-only">Audit log entries, newest first</caption>
              <thead className="border-b border-border-subtle">
                <tr>
                  <th className={headCell}>
                    <span className="sr-only">Details</span>
                  </th>
                  <th className={headCell}>When</th>
                  <th className={headCell}>Person</th>
                  <th className={headCell}>Action</th>
                  <th className={headCell}>Record</th>
                  <th className={headCell}>IP address</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {entries.map((e) => (
                  <Fragment key={e.id}>
                    <tr className={e.action === 'request.unaudited' ? 'bg-pill-review-bg' : undefined}>
                      <td className="px-3 py-2">
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-expanded={open === e.id}
                          aria-label={`${open === e.id ? 'Hide' : 'Show'} details of ${e.action}`}
                          onClick={() => setOpen((o) => (o === e.id ? null : e.id))}
                        >
                          {open === e.id ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
                        </Button>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-sm text-fg">{timeFmt.format(new Date(e.createdAt))}</td>
                      <td className="px-3 py-2 text-sm text-fg">
                        {e.actor.fullName ?? e.actor.email ?? <span className="text-fg-muted">System</span>}
                      </td>
                      <td className="px-3 py-2">
                        <code className="text-sm text-fg">{e.action}</code>
                        {e.action === 'request.unaudited' && (
                          <Pill tone="review" className="ml-2">
                            Missing audit entry
                          </Pill>
                        )}
                      </td>
                      <td className="px-3 py-2 text-sm text-fg-secondary">
                        {e.resourceType ? humanize(e.resourceType) : '—'}
                        {e.resourceId && <span className="block font-mono text-xs text-fg-muted">{e.resourceId}</span>}
                      </td>
                      <td className="px-3 py-2 font-mono text-xs text-fg-secondary">{e.ipAddress ?? '—'}</td>
                    </tr>
                    {open === e.id && (
                      <tr>
                        <td />
                        <td colSpan={5} className="px-3 pb-3">
                          <dl className="grid gap-1 text-sm">
                            <div>
                              <dt className="inline font-medium text-fg">Email: </dt>
                              <dd className="inline text-fg-secondary">{e.actor.email ?? '—'}</dd>
                            </div>
                            <div>
                              <dt className="inline font-medium text-fg">Browser: </dt>
                              <dd className="inline text-fg-secondary">{e.userAgent ?? '—'}</dd>
                            </div>
                          </dl>
                          <pre className="mt-2 max-h-64 overflow-auto rounded-md bg-surface-subtle p-3 text-xs text-fg">
                            {e.details ? JSON.stringify(e.details, null, 2) : 'No further details.'}
                          </pre>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {log.hasNextPage && (
          <div className="border-t border-border-subtle p-3 text-center">
            <Button variant="ghost" onClick={() => void log.fetchNextPage()} disabled={log.isFetchingNextPage}>
              {log.isFetchingNextPage ? 'Loading…' : 'Load older entries'}
            </Button>
          </div>
        )}
      </Card>
    </div>
  );
}

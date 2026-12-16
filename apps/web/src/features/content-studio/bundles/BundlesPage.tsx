import type { BundleSummary } from '@skillforge/shared';
import { useQuery } from '@tanstack/react-query';
import { Package, Plus, TriangleAlert } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Card } from '@/components/ui/Card';
import { Pill } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { api } from '@/lib/apiClient';

export const bundleKeys = {
  all: ['bundles'] as const,
  detail: (id: string) => ['bundles', 'detail', id] as const,
};

export const hoursText = (h: number) => `${Number.isInteger(h) ? h : h.toFixed(1)} h`;

/** Bundles tab of Content Studio (spec 4.7). */
export function BundlesPage() {
  const list = useQuery({ queryKey: bundleKeys.all, queryFn: ({ signal }) => api.get<BundleSummary[]>('/bundles', undefined, signal) });

  return (
    <Card>
      <header className="flex items-center justify-between border-b border-border-subtle px-4 py-3">
        <h2 className="text-lg font-semibold text-fg">Bundles</h2>
        <Link
          to="new"
          className="inline-flex h-9 items-center gap-2 rounded-md border border-transparent bg-brand px-4 text-base font-medium text-brand-on hover:bg-brand-hover"
        >
          <Plus size={16} aria-hidden="true" /> New bundle
        </Link>
      </header>
      {list.isPending ? (
        <div role="status" aria-label="Loading bundles" className="space-y-2 p-4">
          <div className="skeleton h-10" />
        </div>
      ) : list.isError ? (
        <StateMessage role="alert" icon={TriangleAlert} title="Could not load bundles" body="Please try again in a moment." />
      ) : list.data.length === 0 ? (
        <StateMessage icon={Package} title="No bundles yet" body="A bundle is an ordered set of published courses that managers assign." />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-fg-secondary">
              <tr>
                <th className="px-4 py-2 font-medium">Title</th>
                <th className="px-4 py-2 font-medium">Courses</th>
                <th className="px-4 py-2 font-medium">Required hours</th>
                <th className="px-4 py-2 font-medium">Optional hours</th>
                <th className="px-4 py-2 font-medium">Active assignments</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {list.data.map((b) => (
                <tr key={b.id}>
                  <td className="px-4 py-2 font-medium">
                    <Link to={b.id} className="text-brand hover:underline">
                      {b.title}
                    </Link>
                    {b.targetStack && <span className="ml-2 text-xs text-fg-secondary">{b.targetStack}</span>}
                  </td>
                  <td className="px-4 py-2 text-fg-secondary">{b.courses.length}</td>
                  <td className="px-4 py-2 text-fg-secondary">
                    {hoursText(b.requiredHours)}
                    {b.coursesMissingHours > 0 && (
                      <Pill tone="review" className="ml-2">
                        {b.coursesMissingHours} without hours
                      </Pill>
                    )}
                  </td>
                  <td className="px-4 py-2 text-fg-secondary">{hoursText(b.optionalHours)}</td>
                  <td className="px-4 py-2 text-fg-secondary">{b.activeAssignments}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

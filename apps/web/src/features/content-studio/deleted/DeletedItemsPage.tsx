import type { DeletedBundleItem, DeletedCourseItem } from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArchiveRestore, TriangleAlert } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Drawer } from '@/components/ui/Drawer';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { useCan } from '@/lib/permissions';
import { retentionApi, retentionKeys } from '../../retention/retentionApi';

const timeFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const headCell = 'px-3 py-3 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary';

type Target = { kind: 'course'; item: DeletedCourseItem } | { kind: 'bundle'; item: DeletedBundleItem };

/** Archived / Deleted (spec 11.1): deleted courses and bundles, with Restore. */
export function DeletedItemsPage() {
  const canCourses = useCan('content:manage');
  const canBundles = useCan('bundle:manage');
  const queryClient = useQueryClient();
  const courses = useQuery({ queryKey: retentionKeys.deletedCourses, queryFn: ({ signal }) => retentionApi.deletedCourses(signal), enabled: canCourses });
  const bundles = useQuery({ queryKey: retentionKeys.deletedBundles, queryFn: ({ signal }) => retentionApi.deletedBundles(signal), enabled: canBundles });
  const [target, setTarget] = useState<Target | null>(null);

  const restore = useMutation({
    mutationFn: (t: Target) => (t.kind === 'course' ? retentionApi.restoreCourse(t.item.id) : retentionApi.restoreBundle(t.item.id)),
    onSuccess: (_r, t) => {
      toast.success(`“${t.item.title}” is back in ${t.kind === 'course' ? 'Courses' : 'Bundles'}.`);
      setTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['deleted'] });
      void queryClient.invalidateQueries({ queryKey: [t.kind === 'course' ? 'courses' : 'bundles'] });
    },
    onError: (err) => {
      setTarget(null);
      toast.error(err instanceof ApiError ? err.message : 'Could not restore. Please try again.');
    },
  });

  return (
    <div className="space-y-4">
      <p className="max-w-2xl text-sm text-fg-secondary">
        Deleted courses and bundles stay here and can be restored. Learners’ results and certificates were never removed.
      </p>
      {canCourses && (
        <Section title="Courses" query={courses} empty="No deleted courses.">
          {(courses.data ?? []).map((c) => (
            <tr key={c.id}>
              <td className="px-3 py-2 text-sm text-fg">{c.title}</td>
              <td className="whitespace-nowrap px-3 py-2 text-sm text-fg">{timeFmt.format(new Date(c.deletedAt))}</td>
              <td className="px-3 py-2 text-sm text-fg">
                {c.publishedVersions === 0 ? 'Never published' : `${c.publishedVersions} published version${c.publishedVersions === 1 ? '' : 's'}`}
                {c.purgedFiles.length > 0 && (
                  <span className="mt-1 block text-xs text-pill-review-fg">
                    Cannot be restored: files removed for good ({c.purgedFiles.join(', ')}).
                  </span>
                )}
              </td>
              <td className="px-3 py-2 text-right">
                <Button size="sm" disabled={c.purgedFiles.length > 0} aria-label={`Restore ${c.title}`} onClick={() => setTarget({ kind: 'course', item: c })}>
                  <ArchiveRestore size={14} aria-hidden="true" /> Restore
                </Button>
              </td>
            </tr>
          ))}
        </Section>
      )}
      {canBundles && (
        <Section title="Bundles" query={bundles} empty="No deleted bundles.">
          {(bundles.data ?? []).map((b) => (
            <tr key={b.id}>
              <td className="px-3 py-2 text-sm text-fg">{b.title}</td>
              <td className="whitespace-nowrap px-3 py-2 text-sm text-fg">{timeFmt.format(new Date(b.deletedAt))}</td>
              <td className="px-3 py-2 text-sm text-fg">
                {b.courseCount} course{b.courseCount === 1 ? '' : 's'}
              </td>
              <td className="px-3 py-2 text-right">
                <Button size="sm" aria-label={`Restore ${b.title}`} onClick={() => setTarget({ kind: 'bundle', item: b })}>
                  <ArchiveRestore size={14} aria-hidden="true" /> Restore
                </Button>
              </td>
            </tr>
          ))}
        </Section>
      )}

      <Drawer
        open={target !== null}
        onClose={() => setTarget(null)}
        title={target ? `Restore ${target.item.title}?` : ''}
        description={
          target?.kind === 'course'
            ? 'The course comes back to Courses as it was. It is not put back into the bundles it was taken out of.'
            : 'The bundle comes back to Bundles with its courses, and managers can assign it again.'
        }
        footer={
          <div className="flex justify-end gap-2">
            <Button onClick={() => setTarget(null)}>Cancel</Button>
            <Button variant="primary" disabled={restore.isPending} onClick={() => target && restore.mutate(target)}>
              {restore.isPending ? 'Restoring…' : 'Restore'}
            </Button>
          </div>
        }
      >
        <p className="text-base text-fg">The restore is recorded in the audit log.</p>
      </Drawer>
    </div>
  );
}

function Section({
  title,
  query,
  empty,
  children,
}: {
  title: string;
  query: { isPending: boolean; isError: boolean; data?: unknown[] };
  empty: string;
  children: ReactNode;
}) {
  return (
    <Card>
      <section aria-label={`Deleted ${title.toLowerCase()}`} className="space-y-2 p-4">
        <h2 className="text-lg font-semibold text-fg">{title}</h2>
        {query.isPending ? (
          <div role="status" aria-label={`Loading deleted ${title.toLowerCase()}`} className="skeleton h-10" />
        ) : query.isError ? (
          <StateMessage role="alert" icon={TriangleAlert} title={`Could not load deleted ${title.toLowerCase()}`} body="Please try again in a moment." />
        ) : (query.data ?? []).length === 0 ? (
          <p className="text-sm text-fg-secondary">{empty}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead className="border-b border-border-subtle">
                <tr>
                  <th className={headCell}>Title</th>
                  <th className={headCell}>Deleted</th>
                  <th className={headCell}>Contents</th>
                  <th className={headCell}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">{children}</tbody>
            </table>
          </div>
        )}
      </section>
    </Card>
  );
}

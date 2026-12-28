import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { weekDays } from '@skillforge/shared';
import { SearchX, TriangleAlert } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { StateMessage } from '@/components/ui/StateMessage';
import { todayIso } from '@/lib/formatters';
import { useCan } from '@/lib/permissions';
import { AssignBundleDrawer } from './AssignBundleDrawer';
import { CourseDetailsDrawer } from './CourseDetailsDrawer';
import { fetchWeeklyMatrix, matrixKeys } from './matrixApi';
import { MatrixGrid, MatrixGridSkeleton } from './MatrixGrid';
import { useReportDownload } from '@/features/reports/useReportDownload';
import { MatrixToolbar } from './MatrixToolbar';
import { OpenCourseContext } from './openCourse';
import { useMatrixFilters } from './useMatrixFilters';
import { useMatrixShortcuts } from './useMatrixShortcuts';

export function WeeklyMatrixPage() {
  const { filters, isCurrentWeek, update, prevWeek, nextWeek, thisWeek } = useMatrixFilters();
  const canAssign = useCan('assignment:create');
  const canSeeAttempts = useCan('assignment:read');
  const canExport = useCan('report:export');
  const { busy: exporting, download } = useReportDownload();
  const searchRef = useRef<HTMLInputElement>(null);
  const [drawer, setDrawer] = useState<{ open: boolean; ids: string[]; key: number }>({ open: false, ids: [], key: 0 });
  const [courseEnrollmentId, setCourseEnrollmentId] = useState<string | null>(null);
  const today = todayIso();

  const query = useQuery({
    queryKey: matrixKeys.week(filters),
    queryFn: ({ signal }) => fetchWeeklyMatrix(filters, signal),
    placeholderData: keepPreviousData,
  });

  const openDrawer = useCallback((ids: string[]) => setDrawer((d) => ({ open: true, ids, key: d.key + 1 })), []);
  const closeDrawer = useCallback(() => setDrawer((d) => ({ ...d, open: false })), []);

  useMatrixShortcuts(
    { onPrevWeek: prevWeek, onNextWeek: nextWeek, onToday: thisWeek, onFocusSearch: () => searchRef.current?.focus() },
    !drawer.open && !courseEnrollmentId,
  );

  const data = query.data;
  const days = data?.days.length ? data.days : weekDays(filters.weekStart);
  const hasFilters = !!(filters.stack || filters.managerId || filters.q || filters.status !== 'ALL');

  return (
    <Card className="overflow-hidden">
      <MatrixToolbar
        ref={searchRef}
        filters={filters}
        isCurrentWeek={isCurrentWeek}
        stacks={data?.filters.stacks ?? []}
        managers={data?.filters.managers ?? []}
        canAssign={canAssign}
        canExport={canExport}
        exporting={!!exporting}
        onExport={(format) =>
          void download('weekly-matrix', { weekStart: filters.weekStart, stack: filters.stack, managerId: filters.managerId, status: filters.status, q: filters.q }, format)
        }
        onPrevWeek={prevWeek}
        onNextWeek={nextWeek}
        onThisWeek={thisWeek}
        onChange={update}
        onAssign={() => openDrawer([])}
      />
      {data?.trackerData?.stale && (
        <p role="status" className="rounded-md bg-pill-review-bg px-3 py-2 text-sm text-pill-review-fg">
          Project bookings and leave were last read from the resource tracker {data.trackerData.asOf ? `on ${new Date(data.trackerData.asOf).toLocaleString()}` : 'a while ago'}.
          The tracker may be unreachable, so recent changes may be missing.
        </p>
      )}
      <div aria-busy={query.isFetching} className={query.isPlaceholderData ? 'opacity-60 transition-opacity' : undefined}>
        {query.isPending ? (
          <MatrixGridSkeleton />
        ) : query.isError ? (
          <StateMessage
            role="alert"
            icon={TriangleAlert}
            title="Couldn’t load the weekly matrix"
            body={query.error.message}
            action={<Button onClick={() => void query.refetch()}>Try again</Button>}
          />
        ) : data && data.rows.length === 0 ? (
          <StateMessage
            icon={SearchX}
            title={hasFilters ? 'No one matches these filters' : 'No team members to show'}
            body={hasFilters ? 'Try clearing a filter or searching for someone else.' : 'People who report to you will appear here.'}
            action={
              hasFilters ? (
                <Button onClick={() => update({ stack: '', manager: '', status: 'ALL', q: '' })}>Clear filters</Button>
              ) : undefined
            }
          />
        ) : data ? (
          <OpenCourseContext.Provider value={canSeeAttempts ? setCourseEnrollmentId : null}>
            <MatrixGrid days={days} holidays={data.holidays} rows={data.rows} today={today} canAssign={canAssign} onAssign={(id) => openDrawer([id])} />
          </OpenCourseContext.Provider>
        ) : null}
      </div>
      {canAssign && drawer.open && (
        <AssignBundleDrawer
          key={drawer.key}
          open={drawer.open}
          onClose={closeDrawer}
          rows={data?.rows ?? []}
          days={days}
          holidays={data?.holidays ?? []}
          today={today}
          preselectedIds={drawer.ids}
        />
      )}
      <CourseDetailsDrawer enrollmentId={courseEnrollmentId} onClose={() => setCourseEnrollmentId(null)} />
      <p className="sr-only">Keyboard shortcuts: left and right arrows change week, T returns to the current week, slash focuses search.</p>
    </Card>
  );
}

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { summarizeWeek, weekDays } from '@skillforge/shared';
import { SearchX, TriangleAlert } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { StateMessage } from '@/components/ui/StateMessage';
import { todayIso } from '@/lib/formatters';
import { useCan } from '@/lib/permissions';
import { AssignBundleDrawer } from './AssignBundleDrawer';
import { CellActionDialog, type CellAction } from './CellActions';
import { CourseDetailsDrawer } from './CourseDetailsDrawer';
import { fetchMonthlyMatrix, fetchWeeklyMatrix, matrixKeys, weekQuery } from './matrixApi';
import { MatrixGrid, MatrixGridSkeleton } from './MatrixGrid';
import { useReportDownload } from '@/features/reports/useReportDownload';
import { MatrixToolbar } from './MatrixToolbar';
import { MonthGrid } from './MonthGrid';
import { OpenCourseContext, OpenPersonContext, ShowContext } from './openCourse';
import { PersonOverviewDrawer } from './PersonOverviewDrawer';
import { isAssignable } from './ResourceRow';
import { useMatrixFilters } from './useMatrixFilters';
import { useMatrixShortcuts } from './useMatrixShortcuts';
import { WorkDataBanner } from './WorkData';

export function WeeklyMatrixPage() {
  const { filters, currentWeek, isCurrent, update, setView, prev, next, current, openWeek } = useMatrixFilters();
  const isMonth = filters.view === 'month';
  const canAssign = useCan('assignment:create');
  const canSeeAttempts = useCan('assignment:read');
  const canExport = useCan('report:export');
  const { busy: exporting, download } = useReportDownload();
  const searchRef = useRef<HTMLInputElement>(null);
  const [drawer, setDrawer] = useState<{ open: boolean; ids: string[]; key: number }>({ open: false, ids: [], key: 0 });
  const [courseEnrollmentId, setCourseEnrollmentId] = useState<string | null>(null);
  const [personId, setPersonId] = useState<string | null>(null);
  const [action, setAction] = useState<CellAction | null>(null);
  const today = todayIso();

  const week = useQuery({
    queryKey: matrixKeys.week(filters),
    queryFn: ({ signal }) => fetchWeeklyMatrix(filters, signal),
    placeholderData: keepPreviousData,
    enabled: !isMonth,
  });
  const month = useQuery({
    queryKey: matrixKeys.month(filters),
    queryFn: ({ signal }) => fetchMonthlyMatrix(filters, signal),
    placeholderData: keepPreviousData,
    enabled: isMonth,
  });
  const query = isMonth ? month : week;

  const openDrawer = useCallback((ids: string[]) => setDrawer((d) => ({ open: true, ids, key: d.key + 1 })), []);
  const closeDrawer = useCallback(() => setDrawer((d) => ({ ...d, open: false })), []);

  useMatrixShortcuts(
    { onPrev: prev, onNext: next, onToday: current, onFocusSearch: () => searchRef.current?.focus() },
    !drawer.open && !courseEnrollmentId && !personId && !action,
  );

  const data = query.data;
  const weekData = isMonth ? undefined : week.data;
  const monthData = isMonth ? month.data : undefined;
  // Assigning from the Month view plans from this week when it is on screen, else from the month's first week.
  const monthWeek = monthData && (monthData.weeks.find((w) => w === currentWeek) ?? monthData.weeks[0]);
  const days = weekData?.days.length ? weekData.days : weekDays(monthWeek ?? filters.weekStart);
  const assignRows = weekData
    ? weekData.rows
    : (monthData?.rows ?? []).map((r) => ({ user: r.user, summary: r.weeks.find((w) => w.weekStart === monthWeek)?.summary ?? summarizeWeek([]) }));
  const hasFilters = !!(filters.stack || filters.managerId || filters.courseId || filters.bundleId || filters.q || filters.status !== 'ALL');

  return (
    <Card className="overflow-hidden">
      <MatrixToolbar
        ref={searchRef}
        filters={filters}
        isCurrent={isCurrent}
        stacks={data?.filters.stacks ?? []}
        managers={data?.filters.managers ?? []}
        canAssign={canAssign}
        // The export is the week on screen; there is no month export.
        canExport={canExport && !isMonth}
        exporting={!!exporting}
        onExport={(format) =>
          void download('weekly-matrix', weekQuery(filters), format)
        }
        onView={setView}
        onPrev={prev}
        onNext={next}
        onCurrent={current}
        onChange={update}
        onAssign={() => openDrawer([])}
      />
      {data && <WorkDataBanner trackerSyncOn={data.trackerSyncOn} trackerData={data.trackerData} />}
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
                <Button onClick={() => update({ stack: '', manager: '', status: '', course: '', bundle: '', q: '' })}>Clear filters</Button>
              ) : undefined
            }
          />
        ) : data ? (
          <OpenCourseContext.Provider value={canSeeAttempts ? setCourseEnrollmentId : null}>
            <OpenPersonContext.Provider value={setPersonId}>
              <ShowContext.Provider value={filters.show}>
                {weekData && (
                  <MatrixGrid days={days} holidays={weekData.holidays} rows={weekData.rows} today={today} canAssign={canAssign} onAssign={(id) => openDrawer([id])} />
                )}
                {monthData && <MonthGrid weeks={monthData.weeks} holidays={monthData.holidays} rows={monthData.rows} currentWeek={currentWeek} onOpenWeek={openWeek} />}
              </ShowContext.Provider>
            </OpenPersonContext.Provider>
          </OpenCourseContext.Provider>
        ) : null}
      </div>
      {canAssign && drawer.open && (
        <AssignBundleDrawer
          key={drawer.key}
          open={drawer.open}
          onClose={closeDrawer}
          rows={assignRows.filter((r) => isAssignable(r.user))}
          days={days}
          holidays={data?.holidays ?? []}
          today={today}
          preselectedIds={drawer.ids}
        />
      )}
      {/* One dialog at a time: an action replaces the course details, which replace the person's overview. */}
      <PersonOverviewDrawer
        userId={courseEnrollmentId || action ? null : personId}
        onClose={() => setPersonId(null)}
        onOpenCourse={canSeeAttempts ? setCourseEnrollmentId : undefined}
      />
      <CourseDetailsDrawer enrollmentId={action ? null : courseEnrollmentId} onClose={() => setCourseEnrollmentId(null)} onAction={setAction} />
      <CellActionDialog action={action} onClose={() => setAction(null)} onDone={() => setCourseEnrollmentId(null)} />
      <p className="sr-only">Keyboard shortcuts: left and right arrows change the {filters.view}, T returns to the current {filters.view}, slash focuses search.</p>
    </Card>
  );
}

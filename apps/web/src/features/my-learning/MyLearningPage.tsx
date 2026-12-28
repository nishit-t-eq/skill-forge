import type { MyAssignment } from '@skillforge/shared';
import { useQuery } from '@tanstack/react-query';
import { BellRing, CalendarClock, CircleCheck, GraduationCap, Play, TriangleAlert } from 'lucide-react';
import { Link } from 'react-router-dom';
import { PdfButton } from '@/components/PdfButton';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Pill, type PillTone } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { ModuleTypeIcon } from '@/components/ModuleTypeIcon';
import { api } from '@/lib/apiClient';
import { MyCertificates } from '../certificates/MyCertificates';
import { learningKeys } from './learningApi';
import { daysBetween, formatLongDate, humanize, todayIso } from '@/lib/formatters';
import { ProgressRing } from './ProgressRing';

const fetchMyAssignments = (signal?: AbortSignal) => api.get<MyAssignment[]>('/me/assignments', undefined, signal);

const isDone = (status: string) => ['COMPLETED', 'PASSED'].includes(status.toUpperCase());

function statusTone(status: string): PillTone {
  const s = status.toUpperCase();
  if (isDone(s)) return 'dedicated';
  if (s === 'OVERDUE' || s === 'NEEDS_REVIEW' || s === 'FAILED') return 'review';
  if (s === 'IN_PROGRESS') return 'brand';
  return 'neutral';
}

/** Assignments not yet complete whose due date is today or within the next 3 days. */
export function countDueSoon(assignments: readonly MyAssignment[], today: string): number {
  return assignments.filter((a) => {
    if (!a.dueDate || isDone(a.status)) return false;
    const diff = daysBetween(today, a.dueDate.slice(0, 10));
    return diff >= 0 && diff <= 3;
  }).length;
}

function DueSoonBanner({ dueSoon, total }: { dueSoon: number; total: number }) {
  if (dueSoon > 0) {
    return (
      <div role="status" className="flex items-center gap-3 rounded-lg border border-pill-floating-border bg-pill-floating-bg p-4 text-pill-floating-fg">
        <BellRing size={20} aria-hidden="true" />
        <p className="text-base font-semibold">
          {dueSoon} assignment{dueSoon === 1 ? '' : 's'} due in the next 3 days
        </p>
      </div>
    );
  }
  return (
    <div role="status" className="flex items-center gap-3 rounded-lg border border-border-subtle bg-brand-soft p-4 text-brand">
      <CircleCheck size={20} aria-hidden="true" />
      <p className="text-base font-semibold">
        {total === 0 ? 'Nothing assigned yet.' : 'Nothing due in the next 3 days. Nice pacing!'}
      </p>
    </div>
  );
}

function AssignmentCard({ assignment, today }: { assignment: MyAssignment; today: string }) {
  const due = assignment.dueDate?.slice(0, 10) ?? null;
  const overdue = !!due && due < today && !isDone(assignment.status);
  const next = assignment.courses.find((c) => !isDone(c.status) && c.status.toUpperCase() !== 'FAILED');
  return (
    <Card className="flex flex-col p-5">
      <div className="flex items-start gap-4">
        <ProgressRing value={assignment.progressPct} label={`${assignment.bundleTitle} progress`} />
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-semibold text-fg">{assignment.bundleTitle}</h2>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <Pill tone="dept">{humanize(assignment.reason)}</Pill>
            <Pill tone={overdue ? 'review' : statusTone(assignment.status)}>{overdue ? 'Overdue' : humanize(assignment.status)}</Pill>
          </div>
          <p className="mt-2 flex items-center gap-1.5 text-sm text-fg-secondary">
            <CalendarClock size={14} aria-hidden="true" />
            {due ? `Due ${formatLongDate(due)}` : 'No due date'}
          </p>
        </div>
      </div>

      <ul className="mt-4 flex-1 divide-y divide-border-subtle rounded-md border border-border-subtle" aria-label="Courses">
        {assignment.courses.map((c) => (
          <li key={c.courseId} className="flex items-center gap-3 px-3 py-2">
            <ModuleTypeIcon moduleType={c.moduleType} />
            <Link to={c.enrollmentId} className="min-w-0 flex-1 truncate text-sm text-fg hover:text-brand hover:underline">
              {c.title}
            </Link>
            <span className="text-xs text-fg-secondary">{Math.round(c.progressPct)}%</span>
            <Pill tone={statusTone(c.status)}>{humanize(c.status)}</Pill>
          </li>
        ))}
        {assignment.courses.length === 0 && <li className="px-3 py-2 text-sm text-fg-muted">No courses in this bundle yet.</li>}
      </ul>

      {next && (
        <Link
          to={next.enrollmentId}
          className="mt-4 inline-flex h-9 items-center gap-2 self-start rounded-md border border-transparent bg-brand px-4 text-base font-medium text-brand-on hover:bg-brand-hover"
        >
          <Play size={14} aria-hidden="true" /> {next.status.toUpperCase() === 'NOT_STARTED' ? 'Start' : 'Continue'}: {next.title}
        </Link>
      )}
    </Card>
  );
}

export function MyLearningPage() {
  const today = todayIso();
  const query = useQuery({ queryKey: learningKeys.assignments, queryFn: ({ signal }) => fetchMyAssignments(signal) });

  if (query.isPending) {
    return (
      <div role="status" aria-label="Loading your assignments" className="space-y-4">
        <div className="skeleton h-14" />
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="skeleton h-64" />
          <div className="skeleton h-64" />
        </div>
      </div>
    );
  }

  if (query.isError) {
    return (
      <Card>
        <StateMessage
          role="alert"
          icon={TriangleAlert}
          title="Couldn’t load your learning"
          body={query.error.message}
          action={<Button onClick={() => void query.refetch()}>Try again</Button>}
        />
      </Card>
    );
  }

  const assignments = query.data;
  return (
    <div className="space-y-4">
      <DueSoonBanner dueSoon={countDueSoon(assignments, today)} total={assignments.length} />
      {assignments.length === 0 ? (
        <Card>
          <StateMessage icon={GraduationCap} title="No assignments yet" body="When your manager assigns a learning bundle, it will show up here." />
        </Card>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {assignments.map((a) => (
            <AssignmentCard key={a.id} assignment={a} today={today} />
          ))}
        </div>
      )}
      <Card className="flex flex-wrap items-center gap-3 p-5">
        <div className="min-w-48 flex-1">
          <h2 className="text-lg font-semibold text-fg">My training transcript</h2>
          <p className="text-sm text-fg-secondary">Your courses with status, dates, scores, hours and certificate numbers, as a PDF.</p>
        </div>
        <PdfButton path="/my/transcript/pdf" fallbackName="training-transcript.pdf">
          Download transcript
        </PdfButton>
      </Card>
      <MyCertificates />
    </div>
  );
}

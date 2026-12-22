import { REVIEW_ACTION_LABELS, type ReviewFilter, type ReviewQueueItem } from '@skillforge/shared';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ClipboardCheck, TriangleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { cx } from '@/components/ui/cx';
import { Pill } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { useCan } from '@/lib/permissions';
import { ATTEMPT_STATUS_LABELS, reviewApi, reviewKeys, VERDICT_LABELS } from './reviewApi';

const headCell = 'px-3 py-3 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary';
const dateTime = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

const FILTER_LABELS: Record<ReviewFilter, string> = {
  waiting: 'Waiting for me',
  grade: 'To grade',
  overdue: 'Waiting 3+ days',
  decided: 'Decided',
  all: 'All',
};

export function StatusPill({ status }: { status: string }) {
  const tone = status === 'PASSED' ? 'dedicated' : status === 'NEEDS_REVIEW' || status === 'GRADING' ? 'floating' : status === 'IN_PROGRESS' ? 'brand' : 'review';
  return <Pill tone={tone}>{ATTEMPT_STATUS_LABELS[status] ?? status}</Pill>;
}

export function IntegrityText({ score, verdict, reason = null }: { score: number | null; verdict: string | null; reason?: string | null }) {
  // Held for another reason, e.g. a SCORM pass under the company minimum time (ADR-029).
  if (score == null && reason) return <span className="text-fg">{reason}</span>;
  if (score == null) return <span className="text-fg-secondary">Not scored</span>;
  return (
    <span className="text-fg">
      {score} <span className="text-fg-secondary">· {verdict ? (VERDICT_LABELS[verdict] ?? verdict) : 'No verdict'}</span>
    </span>
  );
}

function Markers({ item }: { item: ReviewQueueItem }) {
  return (
    <span className="flex flex-wrap gap-1">
      {item.toGrade && <Pill tone="brand">To grade</Pill>}
      {item.overdue && <Pill tone="review">Waiting 3+ days</Pill>}
      {item.noManager && <Pill tone="neutral">No manager</Pill>}
      {item.decision && <Pill tone="neutral">{REVIEW_ACTION_LABELS[item.decision.action]}</Pill>}
    </span>
  );
}

/**
 * The review queue (spec 5): flagged and voided proctored attempts, and written work to grade (Part 4b). Managers see their team; L&D sees
 * items waiting 3+ working days and people without a manager, and everything under All; Auditors see
 * decided items, read only.
 */
export function ReviewQueuePage() {
  const canDecide = useCan('review:decide');
  const filters: ReviewFilter[] = canDecide ? ['waiting', 'grade', 'overdue', 'decided', 'all'] : ['decided', 'all'];
  const [filter, setFilter] = useState<ReviewFilter>(filters[0]!);
  const [page, setPage] = useState(1);
  const query = useQuery({
    queryKey: reviewKeys.queue(filter, page),
    queryFn: ({ signal }) => reviewApi.queue(filter, page, signal),
    placeholderData: keepPreviousData,
  });
  const summary = useQuery({ queryKey: reviewKeys.summary, queryFn: ({ signal }) => reviewApi.summary(signal), enabled: canDecide });
  const count = (f: ReviewFilter) => (f === 'waiting' ? summary.data?.waiting : f === 'overdue' ? summary.data?.overdue : undefined);
  const data = query.data;
  // The server pages the queue (TD-50) and says how many pages there are.
  const pages = data?.pageCount ?? 1;
  // Items decided meanwhile can leave this page past the end: go back to the last page.
  useEffect(() => {
    if (data && !query.isPlaceholderData && page > data.pageCount) setPage(data.pageCount);
  }, [data, page, query.isPlaceholderData]);

  return (
    <div className="space-y-4">
      <div role="group" aria-label="Show" className="flex flex-wrap gap-2">
        {filters.map((f) => {
          const n = count(f);
          return (
            <Button
              key={f}
              size="sm"
              variant={f === filter ? 'primary' : 'secondary'}
              aria-pressed={f === filter}
              onClick={() => {
                setFilter(f);
                setPage(1);
              }}
            >
              {FILTER_LABELS[f]}{' '}
              {n != null && (
                <span className={cx('rounded-pill px-1.5 text-xs font-semibold', f === filter ? 'bg-surface text-fg' : 'bg-surface-subtle text-fg')}>{n}</span>
              )}
            </Button>
          );
        })}
      </div>
      {!canDecide && <p className="text-sm text-fg-secondary">You can read decided reviews. Only managers and L&amp;D Admins decide.</p>}
      <Card className="overflow-x-auto" aria-busy={query.isFetching}>
        {query.isPending ? (
          <div role="status" aria-label="Loading the review queue" className="skeleton m-4 h-40" />
        ) : query.isError ? (
          <StateMessage role="alert" icon={TriangleAlert} title="Could not load the review queue" body={query.error.message} />
        ) : data!.items.length === 0 ? (
          <StateMessage
            icon={ClipboardCheck}
            title="Nothing here"
            body={filter === 'waiting'
                ? 'No attempts are waiting for your decision.'
                : filter === 'grade'
                  ? 'No written work is waiting to be graded.'
                  : 'No attempts match this filter.'}
          />
        ) : (
          <table className="w-full text-sm">
            <caption className="sr-only">Review queue: {FILTER_LABELS[filter]}</caption>
            <thead className="border-b border-border-subtle">
              <tr>
                <th scope="col" className={headCell}>
                  Person
                </th>
                <th scope="col" className={headCell}>
                  Course
                </th>
                <th scope="col" className={headCell}>
                  Submitted
                </th>
                <th scope="col" className={headCell}>
                  Integrity score or reason
                </th>
                <th scope="col" className={headCell}>
                  Score / pass mark
                </th>
                <th scope="col" className={headCell}>
                  Status
                </th>
                <th scope="col" className={headCell}>
                  Notes
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {data!.items.map((i) => (
                <tr key={i.attemptId} className="hover:bg-surface-hover">
                  <th scope="row" className="px-3 py-2 text-left font-medium">
                    <Link to={`/reviews/${i.attemptId}`} className="text-brand hover:underline">
                      {i.person.fullName}
                    </Link>
                  </th>
                  <td className="px-3 py-2 text-fg">
                    {i.course.title}
                    <span className="block text-xs text-fg-secondary">
                      Version {i.versionNumber} · attempt {i.attemptNumber}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-fg">
                    {dateTime.format(new Date(i.submittedAt))}
                    {!i.decision && (
                      <span className="block text-xs text-fg-secondary">
                        {i.workingDaysWaiting} working day{i.workingDaysWaiting === 1 ? '' : 's'} waiting
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <IntegrityText score={i.integrityScore} verdict={i.integrityVerdict} reason={i.reviewReason} />
                  </td>
                  <td className="px-3 py-2 text-fg">
                    {i.score == null ? '–' : `${i.score}%`} / {i.passingScore == null ? '–' : `${i.passingScore}%`}
                  </td>
                  <td className="px-3 py-2">
                    <StatusPill status={i.status} />
                  </td>
                  <td className="px-3 py-2">
                    <Markers item={i} />
                  </td>
                </tr>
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
            Page {page} of {pages} · {data.total} items
          </span>
          <Button size="sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>
            Next
          </Button>
        </nav>
      )}
    </div>
  );
}

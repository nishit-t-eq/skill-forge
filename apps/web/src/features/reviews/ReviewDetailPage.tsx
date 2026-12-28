import {
  INTEGRITY_EVENT_LABELS,
  REVIEW_ACTION_LABELS,
  REVIEW_NOTE_MAX,
  REVIEW_NOTE_MIN,
  type ReviewAction,
  type ReviewDetail,
  type ReviewEventView,
} from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, CircleCheck, Info, Link2, Link2Off, TriangleAlert } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { PdfButton } from '@/components/PdfButton';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { cx } from '@/components/ui/cx';
import { Pill } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { GradingPanel } from './GradingPanel';
import { INTEGRITY_DISCLAIMER, reviewApi, reviewKeys } from './reviewApi';
import { IntegrityText, StatusPill } from './ReviewQueuePage';

const dateTime = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });
const when = (iso: string) => dateTime.format(new Date(iso));
const headCell = 'px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary';

const OTHER_EVENT_LABELS: Record<string, string> = {
  'attempt.started': 'Attempt started',
  'attempt.submitted': 'Submitted',
  'attempt.auto_submitted': 'Submitted when the time ran out',
  'answer.saved': 'Answer saved',
  'scorm.started': 'SCORM attempt started',
  'scorm.commit': 'Progress saved by the package',
  'scorm.terminated': 'Package closed',
  'scorm.held_for_review': 'Held: passed under the minimum time',
};

const ACTION_TEXT: Record<ReviewAction, { label: string; help: string }> = {
  APPROVE_PASS: { label: 'Approve pass', help: 'The attempt passes. A certificate is issued if the course gives one.' },
  CONFIRM_FAIL: { label: 'Confirm fail', help: 'The attempt fails and counts as used.' },
  VOID: { label: 'Void and allow retake', help: 'The attempt is voided. It counts as used unless you give it back.' },
  NOTE: { label: 'Add a note only', help: 'Nothing changes; the note is kept with the attempt.' },
};

const seconds = (ms: unknown) => (typeof ms === 'number' ? `${Math.round(ms / 1000)} seconds` : null);

/** One line of detail for a recorded event, in plain words. */
function eventDetail(e: ReviewEventView): string | null {
  const p = e.payload;
  switch (e.type) {
    case 'FOCUS_LOST':
    case 'VISIBILITY_HIDDEN':
    case 'FULLSCREEN_EXIT':
      return seconds(p.durationMs) ? `Away for ${seconds(p.durationMs)}` : null;
    case 'PASTE_DETECTED':
      return typeof p.chars === 'number' ? `${p.chars} characters` : null;
    case 'COPY_DETECTED':
      return p.kind === 'CUT' ? 'Cut' : 'Copy';
    case 'BLOCKED_ACTION':
      return p.action === 'CONTEXT_MENU' ? 'Right-click menu' : p.action === 'DRAG' ? 'Drag' : typeof p.key === 'string' ? `Shortcut ${p.key}` : 'Shortcut';
    case 'SESSION_ENVIRONMENT_CHANGE':
      return p.change === 'RESIZE' ? `Window resized to ${String(p.width)} × ${String(p.height)}` : p.change === 'OFFLINE' ? 'Went offline' : 'Back online';
    case 'IMPOSSIBLE_LATENCY':
      return typeof p.seconds === 'number' ? `${p.seconds} seconds (limit ${String(p.thresholdSeconds)})` : null;
    case 'IP_UA_CHANGE':
      return [p.ipChanged ? 'network address changed' : null, p.userAgentChanged ? 'browser changed' : null].filter(Boolean).join(', ') || null;
    case 'attempt.submitted':
    case 'attempt.auto_submitted':
      return typeof p.score === 'number' ? `Score ${p.score}%` : null;
    case 'scorm.held_for_review':
      return typeof p.reason === 'string' ? p.reason : null;
    default:
      return null;
  }
}

function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-fg-secondary">{term}</dt>
      <dd className="text-sm font-medium text-fg">{children}</dd>
    </div>
  );
}

/**
 * The review screen (spec 5.2): facts, integrity, the timeline, answers, earlier decisions and the actions.
 * Written work (Descriptive Exam, Homework) is graded here too, in the grading panel (ADR-025).
 */
export function ReviewDetailPage() {
  const { attemptId = '' } = useParams();
  const query = useQuery({ queryKey: reviewKeys.detail(attemptId), queryFn: ({ signal }) => reviewApi.detail(attemptId, signal) });
  const back = (
    <Link to="/reviews" className="inline-flex items-center gap-1 text-sm text-brand hover:underline">
      <ArrowLeft size={14} aria-hidden="true" /> Review queue
    </Link>
  );
  if (query.isPending) return <div role="status" aria-label="Loading the review" className="skeleton h-96" />;
  if (query.isError) {
    return (
      <Card>
        <StateMessage role="alert" icon={TriangleAlert} title="Could not open this review" body={query.error.message} action={back} />
      </Card>
    );
  }
  const d = query.data;
  return (
    <div className="space-y-4">
      {back}
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-semibold text-fg">
          {d.person.fullName}: {d.course.title}
        </h1>
        <StatusPill status={d.status} />
        {d.overdue && <Pill tone="review">Waiting 3+ days</Pill>}
        {d.noManager && <Pill tone="neutral">No manager</Pill>}
        <PdfButton size="sm" className="ml-auto" path={`/reviews/${d.attemptId}/pdf`} fallbackName="attempt-summary.pdf">
          Download summary
        </PdfButton>
      </header>

      <div className="grid gap-4 xl:grid-cols-[1fr_24rem]">
        <div className="min-w-0 space-y-4">
          <Card className="p-4">
            <h2 className="pb-3 text-lg font-semibold text-fg">Attempt</h2>
            <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <Fact term="Course and version">
                {d.course.title}, version {d.versionNumber}
              </Fact>
              <Fact term="Attempt">Number {d.attemptNumber}</Fact>
              <Fact term="Attempts used">
                {d.attemptsUsed} of {d.allowedAttempts ?? 'no limit'}
                {d.givenBack && ' (this one given back)'}
              </Fact>
              <Fact term="Started">{when(d.startedAt)}</Fact>
              <Fact term="Submitted">{when(d.submittedAt)}</Fact>
              <Fact term="Device">{d.clientDevice === 'DESKTOP' ? 'Desktop or laptop' : (d.clientDevice ?? 'Not recorded')}</Fact>
              <Fact term="Score and pass mark">
                {d.score == null ? '–' : `${d.score}%`} (pass mark {d.passingScore == null ? '–' : `${d.passingScore}%`})
                {!d.passMarkReached && <span className="block text-xs text-fg-secondary">Below the pass mark</span>}
              </Fact>
              <Fact term={d.reviewReason && d.integrityScore == null ? 'Why it is here' : 'Integrity score'}>
                <IntegrityText score={d.integrityScore} verdict={d.integrityVerdict} reason={d.reviewReason} />
              </Fact>
              <Fact term="Rules used">{d.policy ? `Exam integrity rules, version ${d.policy.version}` : 'None'}</Fact>
              <Fact term="Certificate">{d.certificate ? (d.certificate.status === 'VALID' ? 'Issued' : d.certificate.status === 'REVOKED' ? 'Revoked' : 'Expired') : 'None'}</Fact>
              <Fact term="Waiting">{d.decision ? 'Decided' : `${d.workingDaysWaiting} working day${d.workingDaysWaiting === 1 ? '' : 's'}`}</Fact>
            </dl>
          </Card>

          <Card className="space-y-3 p-4">
            <h2 className="text-lg font-semibold text-fg">Integrity</h2>
            {d.reviewReason && (
              <p className="rounded-md bg-surface-subtle p-3 text-sm text-fg">
                {d.reviewReason}. The course reported a pass, but it was finished faster than the company minimum time
                for SCORM courses. Approve the pass if the time looks right for this person (for example, they knew the
                material already), or confirm a fail so they take it again.
              </p>
            )}
            {d.integrity && d.integrity.breakdown.length > 0 ? (
              <table className="w-full text-sm">
                <caption className="sr-only">Points lost per rule</caption>
                <thead className="border-b border-border-subtle">
                  <tr>
                    <th scope="col" className={headCell}>
                      What was recorded
                    </th>
                    <th scope="col" className={headCell}>
                      Count
                    </th>
                    <th scope="col" className={headCell}>
                      Points lost
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle">
                  {d.integrity.breakdown.map((r) => (
                    <tr key={r.rule}>
                      <th scope="row" className="px-3 py-2 text-left font-normal text-fg">
                        {r.label}
                      </th>
                      <td className="px-3 py-2 text-fg">{r.rule === 'TAB_AWAY_TOTAL_SECONDS' ? `${r.count} seconds` : r.count}</td>
                      <td className="px-3 py-2 text-fg">{r.pointsLost}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="border-t border-border-strong">
                  <tr>
                    <th scope="row" className="px-3 py-2 text-left text-fg">
                      Integrity score
                    </th>
                    <td className="px-3 py-2" />
                    <td className="px-3 py-2 font-semibold text-fg">
                      {d.integrity.score}
                      {d.integrity.fatal && ' (a fatal event was recorded)'}
                    </td>
                  </tr>
                </tfoot>
              </table>
            ) : (
              <p className="text-sm text-fg-secondary">Nothing that lowers the score was recorded.</p>
            )}
            <p className={cx('flex items-start gap-2 text-sm', d.chain.intact ? 'text-fg' : 'font-semibold text-pill-review-fg')}>
              {d.chain.intact ? <Link2 size={16} className="mt-0.5 shrink-0 text-brand" aria-hidden="true" /> : <Link2Off size={16} className="mt-0.5 shrink-0" aria-hidden="true" />}
              {d.chain.intact
                ? 'The recorded history is complete and unchanged.'
                : `The recorded history was changed after it was written (first changed entry: ${d.chain.brokenAt}). Treat the events with care.`}
            </p>
            <p className="flex items-start gap-2 rounded-md bg-surface-subtle p-3 text-xs text-fg-secondary">
              <Info size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
              {INTEGRITY_DISCLAIMER}
            </p>
          </Card>

          <Card className="p-4">
            <h2 className="pb-3 text-lg font-semibold text-fg">Timeline</h2>
            <ol aria-label="Recorded events" className="space-y-1 text-sm">
              {d.events.map((e) => {
                const label = INTEGRITY_EVENT_LABELS[e.type as keyof typeof INTEGRITY_EVENT_LABELS] ?? OTHER_EVENT_LABELS[e.type] ?? e.type;
                const detail = eventDetail(e);
                const integrity = e.type in INTEGRITY_EVENT_LABELS;
                return (
                  <li key={e.seq} className="flex flex-wrap gap-x-3 border-b border-border-subtle py-1 last:border-0">
                    <span className="w-40 shrink-0 tabular-nums text-fg-secondary">{when(e.clientAt ?? e.at)}</span>
                    <span className={cx('text-fg', integrity && 'font-semibold')}>{label}</span>
                    {detail && <span className="text-fg-secondary">{detail}</span>}
                  </li>
                );
              })}
            </ol>
          </Card>

          {d.grading ? (
            <GradingPanel key={`${d.attemptId}-${d.decision?.id ?? 'none'}`} d={d} g={d.grading} />
          ) : (
          <Card className="p-4">
            <h2 className="pb-3 text-lg font-semibold text-fg">Answers</h2>
            <ol className="space-y-4">
              {d.answers.map((q, i) => (
                <li key={q.key} className="space-y-1 border-t border-border-subtle pt-3 first:border-0 first:pt-0">
                  <p className="text-sm text-fg">
                    {i + 1}. {q.prompt}{' '}
                    <span className="text-fg-secondary">
                      ({q.earned} of {q.points} point{q.points === 1 ? '' : 's'})
                    </span>
                  </p>
                  <ul className="space-y-0.5 text-sm">
                    {q.options.map((o) => (
                      <li key={o.id} className={cx('flex items-center gap-2', o.isCorrect ? 'font-semibold text-fg' : 'text-fg-secondary')}>
                        {o.isCorrect ? <CircleCheck size={14} className="text-brand" aria-label="Correct answer" /> : <span className="w-3.5" />}
                        {o.text}
                        {o.chosen && <Pill>Chosen</Pill>}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ol>
          </Card>
          )}
        </div>

        <div className="space-y-4">
          <DecisionPanel d={d} />
          <Card className="p-4">
            <h2 className="pb-3 text-lg font-semibold text-fg">Decisions and notes</h2>
            {d.history.length === 0 ? (
              <p className="text-sm text-fg-secondary">No decision yet.</p>
            ) : (
              <ol aria-label="Decisions and notes" className="space-y-3">
                {d.history.map((h) => (
                  <li key={h.id} className="space-y-1 border-b border-border-subtle pb-3 last:border-0 last:pb-0">
                    <p className="text-sm font-semibold text-fg">
                      {REVIEW_ACTION_LABELS[h.action]}
                      {h.previousDecisionId && ' (changed an earlier decision)'}
                      {h.giveBack && ', attempt given back'}
                    </p>
                    <p className="text-xs text-fg-secondary">
                      {h.decidedBy.fullName} as {h.decidedAs === 'LND' ? 'L&D' : 'manager'} · {when(h.at)}
                    </p>
                    <p className="whitespace-pre-wrap text-sm text-fg">{h.note}</p>
                  </li>
                ))}
              </ol>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}

function DecisionPanel({ d }: { d: ReviewDetail }) {
  const queryClient = useQueryClient();
  const ids = { note: useId(), noteHelp: useId(), giveBack: useId() };
  const [action, setAction] = useState<ReviewAction | null>(null);
  const [note, setNote] = useState('');
  const [giveBack, setGiveBack] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decide = useMutation({
    mutationFn: () => reviewApi.decide(d.attemptId, { action: action!, note: note.trim(), ...(action === 'VOID' ? { giveBack } : {}) }),
    onSuccess: (next) => {
      queryClient.setQueryData(reviewKeys.detail(d.attemptId), next);
      void queryClient.invalidateQueries({ queryKey: ['reviews', 'queue'] });
      void queryClient.invalidateQueries({ queryKey: reviewKeys.summary });
      setAction(null);
      setNote('');
      setGiveBack(false);
      setError(null);
      toast.success(action === 'NOTE' ? 'Note added.' : 'Decision saved.');
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Could not save the decision. Please try again.'),
  });

  if (d.allowedActions.length === 0) {
    return (
      <Card className="space-y-2 p-4">
        <h2 className="text-lg font-semibold text-fg">Decision</h2>
        <p className="text-sm text-fg-secondary">
          {d.blockedReason ?? (d.decision ? 'This attempt has been decided. You can read it here.' : 'You can read this review. Only managers and L&D Admins decide.')}
        </p>
      </Card>
    );
  }
  const overriding = !!d.decision;
  const length = note.trim().length;
  const noteOk = length >= REVIEW_NOTE_MIN && length <= REVIEW_NOTE_MAX;
  return (
    <Card className="p-4">
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (action && noteOk) decide.mutate();
        }}
      >
        <h2 className="text-lg font-semibold text-fg">{d.grading ? 'Add a note' : overriding ? 'Change the decision' : 'Decision'}</h2>
        {overriding && !d.grading && (
          <p className="text-sm text-fg-secondary">
            As an L&amp;D Admin you can change the decision. The earlier decision stays in the history, and the manager is told by email. Changing an approved pass revokes the
            certificate.
          </p>
        )}
        <fieldset className="space-y-2">
          <legend className="text-sm font-semibold text-fg">Action</legend>
          {d.allowedActions.map((a) => (
            <label key={a} className={cx('flex items-start gap-2 rounded-md border px-3 py-2 text-sm', action === a ? 'border-brand bg-brand-soft' : 'border-border-strong')}>
              <input type="radio" name="review-action" className="mt-1" checked={action === a} onChange={() => setAction(a)} />
              <span>
                <span className="block font-medium text-fg">{ACTION_TEXT[a].label}</span>
                <span className="block text-xs text-fg-secondary">{ACTION_TEXT[a].help}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {action === 'VOID' && (
          <label htmlFor={ids.giveBack} className="flex items-start gap-2 text-sm text-fg">
            <input id={ids.giveBack} type="checkbox" className="mt-1" checked={giveBack} onChange={(e) => setGiveBack(e.target.checked)} />
            <span>
              Give this attempt back
              <span className="block text-xs text-fg-secondary">It will not count against the attempts allowed.</span>
            </span>
          </label>
        )}
        <div className="space-y-1">
          <label htmlFor={ids.note} className="block text-sm font-semibold text-fg">
            Note (required)
          </label>
          <textarea
            id={ids.note}
            aria-describedby={ids.noteHelp}
            rows={4}
            maxLength={REVIEW_NOTE_MAX}
            className="w-full rounded-md border border-border-strong bg-surface p-2 text-base text-fg"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <p id={ids.noteHelp} className="text-xs text-fg-secondary">
            At least {REVIEW_NOTE_MIN} characters: what you checked and why you decided this. {length} written.
          </p>
        </div>
        {error && (
          <p role="alert" className="rounded-md bg-pill-review-bg p-3 text-sm text-pill-review-fg">
            {error}
          </p>
        )}
        <Button type="submit" variant="primary" disabled={!action || !noteOk || decide.isPending}>
          {action === 'NOTE' ? 'Add note' : 'Save decision'}
        </Button>
      </form>
    </Card>
  );
}

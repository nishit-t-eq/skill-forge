import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AttemptHistory, AttemptHistoryEntry, LearningRecord } from '@skillforge/shared';
import { GUIDED_STEP_LABELS } from '@skillforge/shared';
import { setAttemptLimitSchema } from '@skillforge/shared';
import { TriangleAlert } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { DangerConfirmModal } from '@/components/DangerConfirmModal';
import { Button } from '@/components/ui/Button';
import { Drawer } from '@/components/ui/Drawer';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { useCan } from '@/lib/permissions';
import { CertificateActions, certificateDate, CertificateStatusPill, validityText } from '../certificates/CertificateParts';
import { attemptsText } from '../my-learning/CoursePlayerPage';
import { CellActions, type CellAction } from './CellActions';
import { courseDetailsApi, courseDetailsKeys } from './courseDetailsApi';
import { matrixKeys } from './matrixApi';

const dateTime = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

/** "IN_PROGRESS" → "In progress". */
export const statusText = (status: string) => {
  const words = status.toLowerCase().replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const limitText = (limit: number | null) => (limit == null ? 'no limit' : String(limit));

function EntryRow({ entry }: { entry: AttemptHistoryEntry }) {
  const when = (
    <time dateTime={entry.at} className="text-xs text-fg-muted">
      {dateTime.format(new Date(entry.at))}
    </time>
  );
  if (entry.kind === 'ATTEMPT' && entry.attempt) {
    const a = entry.attempt;
    const result =
      a.status === 'IN_PROGRESS'
        ? 'In progress'
        : `${a.score ?? 0}% · ${a.passed ? 'Passed' : 'Not passed'}${a.autoSubmitted ? ' · submitted when time ran out' : ''}`;
    return (
      <li className="flex flex-col gap-0.5 border-b border-border py-2 last:border-b-0">
        <span className="text-sm font-medium text-fg">Attempt {a.attemptNumber}</span>
        <span className="text-sm text-fg">{result}</span>
        {when}
      </li>
    );
  }
  const c = entry.limitChange;
  if (!c) return null;
  return (
    <li className="flex flex-col gap-0.5 border-b border-border py-2 last:border-b-0">
      <span className="text-sm font-medium text-fg">
        Limit changed from {limitText(c.oldLimit)} to {limitText(c.newLimit)}
      </span>
      <span className="text-sm text-fg">“{c.reason}”</span>
      <span className="text-xs text-fg-muted">
        By {c.changedBy}, with {c.attemptsUsed} attempt{c.attemptsUsed === 1 ? '' : 's'} used ·{' '}
        <time dateTime={entry.at}>{dateTime.format(new Date(entry.at))}</time>
      </span>
    </li>
  );
}

function LimitForm({
  history,
  onSaved,
}: {
  history: AttemptHistory;
  onSaved: (next: AttemptHistory) => void;
}) {
  const [unlimited, setUnlimited] = useState(history.allowedAttempts == null);
  const [count, setCount] = useState(
    String(history.allowedAttempts ?? Math.max(history.attemptsUsed + 1, 1)),
  );
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  // The checked change, waiting for the shared confirmation dialog (spec 11.3).
  const [toConfirm, setToConfirm] = useState<{ allowedAttempts: number | null; reason: string } | null>(null);

  const save = useMutation({
    mutationFn: (input: { allowedAttempts: number | null; reason: string }) =>
      courseDetailsApi.setLimit(history.enrollmentId, input),
    onSuccess: (next) => {
      setReason('');
      setError(null);
      setToConfirm(null);
      toast.success('Attempt limit saved.');
      onSaved(next);
    },
    onError: (err) => {
      setToConfirm(null);
      setError(err.message || 'Could not save the attempt limit.');
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const parsed = setAttemptLimitSchema.safeParse({
      allowedAttempts: unlimited ? null : Number(count),
      reason,
    });
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0];
      setError(
        field === 'reason'
          ? 'Give a reason of at least 5 characters.'
          : 'Enter a whole number of attempts from 1 to 100.',
      );
      return;
    }
    if (
      parsed.data.allowedAttempts !== null &&
      parsed.data.allowedAttempts < history.attemptsUsed
    ) {
      setError(`The limit cannot be below the ${history.attemptsUsed} attempts already used.`);
      return;
    }
    setError(null);
    setToConfirm(parsed.data);
  };

  const raises =
    toConfirm !== null &&
    (toConfirm.allowedAttempts === null || (history.allowedAttempts !== null && toConfirm.allowedAttempts > history.allowedAttempts));

  return (
    <>
    <form
      onSubmit={submit}
      noValidate
      className="flex flex-col gap-3 rounded-md border border-border p-3"
      aria-label="Change attempt limit"
    >
      <h3 className="text-sm font-semibold text-fg">Change attempt limit</h3>
      <div className="flex items-end gap-3">
        <label className="flex flex-col gap-1 text-sm text-fg">
          Allowed attempts
          <input
            type="number"
            min={1}
            max={100}
            value={count}
            disabled={unlimited}
            onChange={(e) => setCount(e.target.value)}
            className="w-24 rounded-md border border-border bg-surface px-2 py-1.5 text-sm disabled:opacity-50"
          />
        </label>
        <label className="flex items-center gap-2 pb-2 text-sm text-fg">
          <input
            type="checkbox"
            checked={unlimited}
            onChange={(e) => setUnlimited(e.target.checked)}
          />
          No limit
        </label>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="attempt-limit-reason" className="text-sm text-fg">
          Reason
        </label>
        <textarea
          id="attempt-limit-reason"
          aria-describedby="attempt-limit-reason-hint"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          rows={2}
          maxLength={500}
          className="rounded-md border border-border bg-surface px-2 py-1.5 text-sm"
        />
        <span id="attempt-limit-reason-hint" className="text-xs text-fg-muted">
          Saved in the audit log with the attempts used.
        </span>
      </div>
      {error && (
        <p
          role="alert"
          className="rounded-md bg-pill-review-bg px-2 py-1.5 text-sm text-pill-review-fg"
        >
          {error}
        </p>
      )}
      <div>
        <Button type="submit" size="sm" disabled={save.isPending}>
          {save.isPending ? 'Saving…' : 'Save limit'}
        </Button>
      </div>
    </form>
    <DangerConfirmModal
      open={toConfirm !== null}
      title="Change the attempt limit?"
      impact={
        toConfirm && (
          <ul className="space-y-1">
            <li>
              {history.employee.fullName} · {history.course.title}
            </li>
            <li>
              Allowed attempts: {limitText(history.allowedAttempts)} → {limitText(toConfirm.allowedAttempts)}
            </li>
            <li>
              Attempts used: {history.attemptsUsed}
            </li>
            <li>Reason: “{toConfirm.reason}”</li>
          </ul>
        )
      }
      warning={
        raises
          ? 'The person can start new attempts at once. The change and your reason are saved in the audit log.'
          : 'The person will have fewer attempts left. The change and your reason are saved in the audit log.'
      }
      confirmLabel="Change limit"
      pending={save.isPending}
      onCancel={() => setToConfirm(null)}
      onConfirm={() => toConfirm && save.mutate(toConfirm)}
    />
    </>
  );
}

/** The certificate a passed course earned (ADR-018): status, dates, Download and the verification page. */
function CertificateRecord({ c }: { c: NonNullable<LearningRecord['certificate']> }) {
  return (
    <section aria-label="Certificate" className="flex flex-col gap-2 rounded-md border border-border p-3">
      <h3 className="flex items-center gap-2 text-sm font-semibold text-fg">
        Certificate <CertificateStatusPill status={c.status} />
      </h3>
      <p className="text-sm text-fg-secondary">
        Issued on {certificateDate(c.issuedAt)} · {validityText(c)}
      </p>
      <CertificateActions certificate={c} />
    </section>
  );
}

const STEP_STATUS: Record<string, string> = {
  DONE: 'Done',
  OPEN: 'Current step',
  LOCKED: 'Not reached',
};

/** Flashcards: cards learned, sessions, answers and last activity (spec Part 3 section 5.3). */
function FlashcardRecord({ r }: { r: NonNullable<LearningRecord['flashcards']> }) {
  return (
    <section aria-label="Flashcards">
      <h3 className="mb-1 text-sm font-semibold text-fg">Flashcards</h3>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-fg-muted">Cards learned</dt>
        <dd className="text-fg">
          {r.learned} of {r.total} ({r.needed} needed)
        </dd>
        <dt className="text-fg-muted">Sessions</dt>
        <dd className="text-fg">{r.sessions}</dd>
        <dt className="text-fg-muted">Answers</dt>
        <dd className="text-fg">{r.totalAnswers}</dd>
        <dt className="text-fg-muted">Last activity</dt>
        <dd className="text-fg">
          {r.lastActivityAt ? dateTime.format(new Date(r.lastActivityAt)) : 'None yet'}
        </dd>
      </dl>
    </section>
  );
}

/** Guided Learning: each step, every checkpoint try and the reflections in full (spec Part 3 section 5.3). */
function GuidedRecord({ r }: { r: NonNullable<LearningRecord['guided']> }) {
  return (
    <section aria-label="Steps">
      <h3 className="mb-1 text-sm font-semibold text-fg">Steps</h3>
      <ol className="flex flex-col">
        {r.steps.map((s, i) => (
          <li
            key={s.key}
            className="flex flex-col gap-0.5 border-b border-border py-2 last:border-b-0"
          >
            <span className="text-sm font-medium text-fg">
              {i + 1}. {s.title}
            </span>
            <span className="text-xs text-fg-muted">
              {GUIDED_STEP_LABELS[s.type]} · {STEP_STATUS[s.status]}
              {s.completedAt && ` · ${dateTime.format(new Date(s.completedAt))}`}
            </span>
            {s.tries.length > 0 && (
              <ul aria-label={`Tries for step ${i + 1}`} className="mt-1 text-sm text-fg">
                {s.tries.map((t, j) => (
                  <li key={j}>
                    Try {j + 1}: {t.score}% · {t.passed ? 'Passed' : 'Not passed'} ·{' '}
                    <time dateTime={t.at} className="text-fg-muted">
                      {dateTime.format(new Date(t.at))}
                    </time>
                  </li>
                ))}
              </ul>
            )}
            {s.reflection != null && (
              <p className="mt-1 whitespace-pre-wrap rounded-md bg-surface-subtle p-2 text-sm text-fg">
                {s.reflection}
              </p>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

export interface CourseDetailsDrawerProps {
  enrollmentId: string | null;
  onClose: () => void;
  /** Shows the assignment's actions (Weekly Matrix); the page opens the dialog for the one chosen. */
  onAction?: (action: CellAction) => void;
}

/** Course details from a Weekly Matrix learning block: attempts, limit changes, and the limit form (ADR-013). */
export function CourseDetailsDrawer({ enrollmentId, onClose, onAction }: CourseDetailsDrawerProps) {
  const canChangeLimit = useCan('attempt:limit');
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: courseDetailsKeys.history(enrollmentId ?? ''),
    queryFn: ({ signal }) => courseDetailsApi.history(enrollmentId as string, signal),
    enabled: !!enrollmentId,
  });
  const data = query.data;
  const recordQuery = useQuery({
    queryKey: courseDetailsKeys.record(enrollmentId ?? ''),
    queryFn: ({ signal }) => courseDetailsApi.record(enrollmentId as string, signal),
    enabled: !!enrollmentId,
  });
  const record = recordQuery.data;
  // Flashcards and Guided Learning have no test, so no attempts or attempt limit.
  const noTest = !!record && (!!record.flashcards || !!record.guided);

  const onSaved = (next: AttemptHistory) => {
    queryClient.setQueryData(courseDetailsKeys.history(next.enrollmentId), next);
    void queryClient.invalidateQueries({ queryKey: matrixKeys.all });
  };

  return (
    <Drawer
      open={!!enrollmentId}
      onClose={onClose}
      title={data ? data.course.title : 'Course details'}
      description={data ? data.employee.fullName : undefined}
    >
      {query.isPending ? (
        <p className="text-sm text-fg-muted">Loading course details…</p>
      ) : query.isError ? (
        <StateMessage
          role="alert"
          icon={TriangleAlert}
          title="Couldn’t load the course details"
          body={query.error.message}
          action={<Button onClick={() => void query.refetch()}>Try again</Button>}
        />
      ) : data ? (
        <div className="flex flex-col gap-4">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-fg-muted">Status</dt>
            <dd className="text-fg">{statusText(data.status)}</dd>
            {!noTest && (
              <>
                <dt className="text-fg-muted">Attempts</dt>
                <dd className="text-fg">{attemptsText(data.attemptsUsed, data.allowedAttempts)}</dd>
              </>
            )}
          </dl>
          {onAction && <CellActions enrollmentId={data.enrollmentId} employeeId={data.employee.id} onAction={onAction} />}
          {record?.certificate && <CertificateRecord c={record.certificate} />}
          {record?.flashcards && <FlashcardRecord r={record.flashcards} />}
          {record?.guided && <GuidedRecord r={record.guided} />}
          {!noTest && (
            <section aria-label="History">
              <h3 className="mb-1 text-sm font-semibold text-fg">History</h3>
              {data.entries.length === 0 ? (
                <p className="text-sm text-fg-muted">No attempts yet.</p>
              ) : (
                <ol>
                  {data.entries.map((entry, i) => (
                    <EntryRow key={`${entry.kind}-${entry.at}-${i}`} entry={entry} />
                  ))}
                </ol>
              )}
            </section>
          )}
          {canChangeLimit && !noTest && (
            <LimitForm key={data.enrollmentId} history={data} onSaved={onSaved} />
          )}
        </div>
      ) : null}
    </Drawer>
  );
}

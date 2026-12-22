import {
  GRADE_INTEGRITY_ACTIONS,
  GRADE_INTEGRITY_LABELS,
  SUBMISSION_KIND_LABELS,
  type GradeIntegrityAction,
  type GradingView,
  type ReviewDetail,
  type SubmissionFileView,
} from '@skillforge/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Download, FileText } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { cx } from '@/components/ui/cx';
import { Pill } from '@/components/ui/Pill';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { formatBytes } from '@/lib/formatters';
import { reviewApi, reviewKeys } from './reviewApi';

const FEEDBACK_MIN = 10;
const FEEDBACK_MAX = 5000;
const inputClass =
  'h-9 w-24 rounded-md border border-border-strong bg-surface px-2 text-base text-fg';

const INTEGRITY_HELP: Record<GradeIntegrityAction, string> = {
  ACCEPT: 'The integrity flag is cleared. The points decide pass or fail.',
  CONFIRM_FAIL: 'The attempt fails whatever the points, and counts as used.',
  VOID: 'The attempt is voided. It counts as used unless you give it back.',
};

const pointsKey = (questionKey: string, itemKey: string) => `${questionKey}/${itemKey}`;

/** Final points start from what was saved, else the draft, else empty. */
function initialPoints(g: GradingView): Record<string, string> {
  const out: Record<string, string> = {};
  for (const q of g.questions) {
    for (const i of q.items)
      out[pointsKey(q.questionKey, i.itemKey)] = String(i.finalPoints ?? i.draftPoints ?? '');
  }
  return out;
}

/**
 * Unsaved points and feedback, kept in this tab's sessionStorage per attempt so a reload does not lose
 * them (TD-WR4). `basis` is the decision they were typed against: a draft from before another grade is
 * not restored. Cleared on save or return; storage errors are ignored (the draft is only a convenience).
 */
interface GradingDraft {
  basis: string | null;
  points: Record<string, string>;
  feedback: string;
}
const draftKey = (attemptId: string) => `sf-grading-draft:${attemptId}`;

export function readGradingDraft(attemptId: string, basis: string | null, g: GradingView): GradingDraft | null {
  try {
    const raw = sessionStorage.getItem(draftKey(attemptId));
    if (!raw) return null;
    const draft = JSON.parse(raw) as Partial<GradingDraft>;
    if (draft.basis !== basis || typeof draft.feedback !== 'string' || !draft.points || typeof draft.points !== 'object') return null;
    // Only items that are still in the rubric, as text.
    const known = new Set(Object.keys(initialPoints(g)));
    const points = Object.fromEntries(Object.entries(draft.points).filter(([k, v]) => known.has(k) && typeof v === 'string'));
    return { basis, points, feedback: draft.feedback };
  } catch {
    return null;
  }
}

function writeGradingDraft(attemptId: string, draft: GradingDraft | null) {
  try {
    if (draft) sessionStorage.setItem(draftKey(attemptId), JSON.stringify(draft));
    else sessionStorage.removeItem(draftKey(attemptId));
  } catch {
    // Storage full or turned off: nothing is kept, as before.
  }
}

export function SubmissionFiles({
  files,
  onDownload,
}: {
  files: SubmissionFileView[];
  onDownload: (f: SubmissionFileView) => Promise<void>;
}) {
  if (files.length === 0) return <p className="text-sm text-fg-secondary">No files handed in.</p>;
  return (
    <ul
      aria-label="Handed-in files"
      className="divide-y divide-border-subtle rounded-md border border-border-subtle"
    >
      {files.map((f) => (
        <li key={f.id} className="flex items-center gap-3 px-3 py-2 text-sm">
          <FileText size={16} className="shrink-0 text-fg-secondary" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-fg">{f.name}</span>
            <span className="block text-xs text-fg-secondary">
              {SUBMISSION_KIND_LABELS[f.kind]} · {formatBytes(f.sizeBytes)}
            </span>
          </span>
          <Button
            size="sm"
            aria-label={`Download ${f.name}`}
            onClick={() =>
              void onDownload(f).catch((err: unknown) =>
                toast.error(err instanceof ApiError ? err.message : 'Could not download the file.'),
              )
            }
          >
            <Download size={14} aria-hidden="true" /> Download
          </Button>
        </li>
      ))}
    </ul>
  );
}

/**
 * Grading written work on the review screen (ADR-025): the answers with the model answer and keywords,
 * the draft points per rubric item, the final points, feedback and, when the attempt is also flagged,
 * how the integrity flag is settled. Homework can be returned for changes instead.
 */
export function GradingPanel({ d, g }: { d: ReviewDetail; g: GradingView }) {
  const queryClient = useQueryClient();
  const ids = { feedback: useId(), feedbackHelp: useId(), giveBack: useId() };
  const editable = g.canGrade;
  const basis = d.decision?.id ?? null;
  // Read once, when the panel opens.
  const [draft] = useState(() => (editable ? readGradingDraft(d.attemptId, basis, g) : null));
  const [restored, setRestored] = useState(draft !== null);
  const [points, setPoints] = useState(() => ({ ...initialPoints(g), ...draft?.points }));
  const [feedback, setFeedback] = useState(draft?.feedback ?? g.feedback ?? '');
  /** Set once saved or returned: the panel is about to be replaced and must not write the draft again. */
  const settled = useRef(false);
  const [integrity, setIntegrity] = useState<GradeIntegrityAction | null>(null);
  const [giveBack, setGiveBack] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Keep what differs from the saved grade; drop the draft once nothing differs.
  useEffect(() => {
    if (!editable || settled.current) return;
    const saved = initialPoints(g);
    const changed = feedback !== (g.feedback ?? '') || Object.keys(points).some((k) => points[k] !== saved[k]);
    writeGradingDraft(d.attemptId, changed ? { basis, points, feedback } : null);
  }, [editable, g, d.attemptId, basis, points, feedback]);

  const discardDraft = () => {
    writeGradingDraft(d.attemptId, null);
    setPoints(initialPoints(g));
    setFeedback(g.feedback ?? '');
    setRestored(false);
  };

  const done = (next: ReviewDetail, message: string) => {
    settled.current = true;
    writeGradingDraft(d.attemptId, null);
    queryClient.setQueryData(reviewKeys.detail(d.attemptId), next);
    void queryClient.invalidateQueries({ queryKey: ['reviews', 'queue'] });
    void queryClient.invalidateQueries({ queryKey: reviewKeys.summary });
    setError(null);
    toast.success(message);
  };
  const failed = (err: unknown) =>
    setError(err instanceof ApiError ? err.message : 'Could not save. Please try again.');

  const items = g.questions.flatMap((q) =>
    q.items.map((i) => ({ q, i, value: points[pointsKey(q.questionKey, i.itemKey)] ?? '' })),
  );
  const total = items.reduce((s, x) => s + (Number(x.value) || 0), 0);
  const percent = g.pointsPossible > 0 ? Math.round((total / g.pointsPossible) * 10000) / 100 : 0;
  const problem = items.find(
    (x) =>
      x.value === '' ||
      Number.isNaN(Number(x.value)) ||
      Number(x.value) < 0 ||
      Number(x.value) > x.i.maxPoints ||
      !Number.isInteger(Number(x.value) * 2),
  );
  const feedbackLength = feedback.trim().length;
  const feedbackOk = feedbackLength >= FEEDBACK_MIN && feedbackLength <= FEEDBACK_MAX;

  const grade = useMutation({
    mutationFn: () =>
      reviewApi.grade(d.attemptId, {
        items: items.map((x) => ({
          questionKey: x.q.questionKey,
          itemKey: x.i.itemKey,
          points: Number(x.value),
        })),
        feedback: feedback.trim(),
        ...(g.integrityDecisionNeeded && integrity ? { integrity } : {}),
        ...(integrity === 'VOID' && giveBack ? { giveBack: true } : {}),
      }),
    onSuccess: (next) => done(next, d.decision ? 'Grade changed.' : 'Grade saved.'),
    onError: failed,
  });
  const giveBackWork = useMutation({
    mutationFn: () => reviewApi.returnForChanges(d.attemptId, { feedback: feedback.trim() }),
    onSuccess: (next) => done(next, 'Returned for changes.'),
    onError: failed,
  });
  const busy = grade.isPending || giveBackWork.isPending;

  return (
    <Card className="space-y-4 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold text-fg">
          {g.kind === 'HOMEWORK_HELPER' ? 'Homework' : 'Written answers'}
        </h2>
        {g.resultNote && (
          <Pill tone="review">
            {g.resultNote === 'Returned' ? 'Returned for changes' : g.resultNote}
          </Pill>
        )}
      </div>
      {editable && restored && (
        <div role="status" className="flex flex-wrap items-center gap-3 rounded-md border border-border-strong bg-surface-subtle p-3 text-sm text-fg">
          <span className="flex-1">Your unsaved points and feedback were restored. They are not saved yet.</span>
          <Button size="sm" variant="ghost" onClick={discardDraft}>
            Discard them
          </Button>
        </div>
      )}
      <p className="text-sm text-fg-secondary">
        Draft points come from the keywords and the minimum length. They are a suggestion only: read
        the answer and set the final points.
      </p>
      <ol className="space-y-6">
        {g.questions.map((q, n) => (
          <li
            key={q.questionKey}
            className="space-y-3 border-t border-border-subtle pt-4 first:border-0 first:pt-0"
          >
            <h3 className="whitespace-pre-wrap text-base font-semibold text-fg">
              {g.questions.length > 1 && `${n + 1}. `}
              {q.prompt}
            </h3>
            <div className="space-y-1">
              <p className="text-xs font-semibold uppercase tracking-wide text-fg-secondary">
                Answer · {q.wordCount} word{q.wordCount === 1 ? '' : 's'}
                {q.minWords > 0 && ` (at least ${q.minWords} expected)`}
              </p>
              <p className="whitespace-pre-wrap rounded-md border border-border-subtle bg-surface-subtle p-3 text-sm text-fg">
                {q.answer || 'No answer written.'}
              </p>
            </div>
            {q.modelAnswer && (
              <details className="rounded-md border border-border-subtle p-3 text-sm">
                <summary className="cursor-pointer font-medium text-fg">Model answer</summary>
                <p className="mt-2 whitespace-pre-wrap text-fg">{q.modelAnswer}</p>
              </details>
            )}
            <table className="w-full text-sm">
              <caption className="sr-only">Rubric for this answer</caption>
              <thead className="border-b border-border-subtle">
                <tr>
                  <th
                    scope="col"
                    className="px-2 py-2 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary"
                  >
                    Rubric item
                  </th>
                  <th
                    scope="col"
                    className="px-2 py-2 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary"
                  >
                    Draft
                  </th>
                  <th
                    scope="col"
                    className="px-2 py-2 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary"
                  >
                    Final points
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {q.items.map((i) => {
                  const k = pointsKey(q.questionKey, i.itemKey);
                  return (
                    <tr key={i.itemKey}>
                      <th scope="row" className="px-2 py-2 text-left font-normal text-fg">
                        {i.label}
                        {i.keywords.length > 0 && (
                          <span className="block text-xs text-fg-secondary">
                            Keywords: {i.keywords.join(', ')}
                          </span>
                        )}
                      </th>
                      <td className="px-2 py-2 text-fg">{i.draftPoints ?? '–'}</td>
                      <td className="px-2 py-2 text-fg">
                        {editable ? (
                          <span className="flex items-center gap-1">
                            <input
                              type="number"
                              min={0}
                              max={i.maxPoints}
                              step={0.5}
                              aria-label={`Final points for ${i.label}, out of ${i.maxPoints}`}
                              className={inputClass}
                              value={points[k] ?? ''}
                              onChange={(e) => setPoints((p) => ({ ...p, [k]: e.target.value }))}
                            />
                            <span className="text-fg-secondary">of {i.maxPoints}</span>
                          </span>
                        ) : (
                          `${i.finalPoints ?? '–'} of ${i.maxPoints}`
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </li>
        ))}
      </ol>
      {g.kind === 'HOMEWORK_HELPER' && (
        <section className="space-y-2">
          <h3 className="text-base font-semibold text-fg">Files</h3>
          <SubmissionFiles
            files={g.files}
            onDownload={(f) => reviewApi.downloadFile(d.attemptId, f)}
          />
        </section>
      )}
      <p
        className={cx(
          'text-sm font-semibold',
          problem && editable ? 'text-fg-secondary' : 'text-fg',
        )}
      >
        Total: {Math.round(total * 100) / 100} of {g.pointsPossible} points ({percent}%) · pass mark{' '}
        {d.passingScore ?? '–'}%
      </p>

      {editable ? (
        <form
          className="space-y-3 border-t border-border-subtle pt-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (problem)
              return setError(
                `Set the final points for "${problem.i.label}": 0 to ${problem.i.maxPoints}, in steps of 0.5.`,
              );
            if (!feedbackOk)
              return setError(`Write feedback of at least ${FEEDBACK_MIN} characters.`);
            if (g.integrityDecisionNeeded && !integrity)
              return setError('Choose how to settle the integrity flag.');
            grade.mutate();
          }}
        >
          {d.decision && (
            <p className="text-sm text-fg-secondary">
              As an L&amp;D Admin you can change the grade. The earlier grade stays in the history,
              and the manager is told by email.
            </p>
          )}
          {g.integrityDecisionNeeded && (
            <fieldset className="space-y-2">
              <legend className="text-sm font-semibold text-fg">
                This attempt is also flagged for integrity
              </legend>
              {GRADE_INTEGRITY_ACTIONS.map((a) => (
                <label
                  key={a}
                  className={cx(
                    'flex items-start gap-2 rounded-md border px-3 py-2 text-sm',
                    integrity === a ? 'border-brand bg-brand-soft' : 'border-border-strong',
                  )}
                >
                  <input
                    type="radio"
                    name="grade-integrity"
                    className="mt-1"
                    checked={integrity === a}
                    onChange={() => setIntegrity(a)}
                  />
                  <span>
                    <span className="block font-medium text-fg">{GRADE_INTEGRITY_LABELS[a]}</span>
                    <span className="block text-xs text-fg-secondary">{INTEGRITY_HELP[a]}</span>
                  </span>
                </label>
              ))}
              {integrity === 'VOID' && (
                <label htmlFor={ids.giveBack} className="flex items-start gap-2 text-sm text-fg">
                  <input
                    id={ids.giveBack}
                    type="checkbox"
                    className="mt-1"
                    checked={giveBack}
                    onChange={(e) => setGiveBack(e.target.checked)}
                  />
                  <span>
                    Give this attempt back
                    <span className="block text-xs text-fg-secondary">
                      It will not count against the attempts allowed.
                    </span>
                  </span>
                </label>
              )}
            </fieldset>
          )}
          <div className="space-y-1">
            <label htmlFor={ids.feedback} className="block text-sm font-semibold text-fg">
              Feedback for {d.person.fullName} (required)
            </label>
            <textarea
              id={ids.feedback}
              aria-describedby={ids.feedbackHelp}
              rows={5}
              maxLength={FEEDBACK_MAX}
              className="w-full rounded-md border border-border-strong bg-surface p-2 text-base text-fg"
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
            />
            <p id={ids.feedbackHelp} className="text-xs text-fg-secondary">
              They see this with the points per rubric item. At least {FEEDBACK_MIN} characters;{' '}
              {feedbackLength} written.
            </p>
          </div>
          {error && (
            <p
              role="alert"
              className="rounded-md bg-pill-review-bg p-3 text-sm text-pill-review-fg"
            >
              {error}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" disabled={busy}>
              {d.decision ? 'Change the grade' : 'Save grade'}
            </Button>
            {g.canReturn && (
              <Button
                disabled={busy}
                onClick={() => {
                  if (!feedbackOk)
                    return setError(
                      `Write feedback of at least ${FEEDBACK_MIN} characters: say what to change.`,
                    );
                  giveBackWork.mutate();
                }}
              >
                Return for changes
              </Button>
            )}
          </div>
          {g.canReturn && (
            <p className="text-xs text-fg-secondary">
              Return for changes: the attempt counts as used, and the next attempt starts from this
              hand-in so the person can improve it.
            </p>
          )}
        </form>
      ) : (
        g.feedback && (
          <section className="space-y-1 border-t border-border-subtle pt-4">
            <h3 className="text-sm font-semibold text-fg">Feedback</h3>
            <p className="whitespace-pre-wrap text-sm text-fg">{g.feedback}</p>
          </section>
        )
      )}
    </Card>
  );
}

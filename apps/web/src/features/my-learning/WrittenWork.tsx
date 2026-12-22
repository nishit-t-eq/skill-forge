import {
  countWords,
  SUBMISSION_ACCEPT,
  SUBMISSION_MAX_BYTES,
  SUBMISSION_MAX_FILES,
  SUBMISSION_TYPES_TEXT,
  WRITTEN_ANSWER_MAX_CHARS,
  type LearnerAttempt,
  type LearnerGrading,
  type LearnerQuestion,
  type SubmissionFileView,
} from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, FileText, Trash2, Upload } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { formatBytes } from '@/lib/formatters';
import type { UploadHandle } from '@/lib/upload';
import { SubmissionFiles } from '@/features/reviews/GradingPanel';
import { learningApi, learningKeys } from './learningApi';

export type TextSaveState = 'saved' | 'unsaved' | 'saving' | 'error';

const SAVE_DELAY_MS = 800;

/**
 * Saves written answers as the person types: a short pause after the last key, or at once on `flush`
 * (before moving on or handing in). A failed save keeps the text and tries again on the next change.
 */
export function useTextSaver(
  save: (key: string, text: string) => Promise<unknown>,
  onError: (err: unknown) => void,
) {
  const pending = useRef(new Map<string, string>());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chain = useRef<Promise<boolean>>(Promise.resolve(true));
  const fns = useRef({ save, onError });
  fns.current = { save, onError };
  const [state, setState] = useState<TextSaveState>('saved');

  const flush = useCallback((): Promise<boolean> => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const entries = [...pending.current];
    pending.current.clear();
    if (entries.length === 0) return chain.current;
    setState('saving');
    chain.current = chain.current.then(async () => {
      try {
        for (const [key, text] of entries) await fns.current.save(key, text);
        setState(pending.current.size > 0 ? 'unsaved' : 'saved');
        return true;
      } catch (err) {
        for (const [key, text] of entries)
          if (!pending.current.has(key)) pending.current.set(key, text);
        setState('error');
        fns.current.onError(err);
        return false;
      }
    });
    return chain.current;
  }, []);

  const change = useCallback(
    (key: string, text: string) => {
      pending.current.set(key, text);
      setState('unsaved');
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void flush(), SAVE_DELAY_MS);
    },
    [flush],
  );

  // Leaving the page saves what was typed last.
  useEffect(() => () => void flush(), [flush]);
  return { change, flush, state };
}

const SAVE_TEXT: Record<TextSaveState, string> = {
  saved: 'Saved',
  unsaved: 'Not saved yet',
  saving: 'Saving…',
  error: 'Not saved. Keep this page open; it will try again when you type.',
};

/** A written answer box with a word count and the save state. */
export function WrittenAnswer({
  q,
  value,
  onChange,
  saveState,
  label,
}: {
  q: Pick<LearnerQuestion, 'answerSize' | 'minWords'>;
  value: string;
  onChange: (text: string) => void;
  saveState: TextSaveState;
  label: string;
}) {
  const ids = { box: useId(), help: useId() };
  const words = countWords(value);
  const min = q.minWords ?? 0;
  return (
    <div className="space-y-1">
      <label htmlFor={ids.box} className="block text-sm font-semibold text-fg">
        {label}
      </label>
      <textarea
        id={ids.box}
        aria-describedby={ids.help}
        rows={q.answerSize === 'SHORT' ? 4 : 12}
        maxLength={WRITTEN_ANSWER_MAX_CHARS}
        className="w-full select-text rounded-md border border-border-strong bg-surface p-3 text-base text-fg"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      <p id={ids.help} className="flex flex-wrap justify-between gap-2 text-xs text-fg-secondary">
        <span>
          {words} word{words === 1 ? '' : 's'}
          {min > 0 && ` · at least ${min} expected`}
        </span>
        <span
          role="status"
          aria-live="polite"
          className={saveState === 'error' ? 'font-semibold text-pill-review-fg' : undefined}
        >
          {SAVE_TEXT[saveState]}
        </span>
      </p>
    </div>
  );
}

function StarterFiles({ files }: { files: { assetId: string; name: string }[] }) {
  if (files.length === 0) return null;
  return (
    <section className="space-y-2">
      <h2 className="text-base font-semibold text-fg">Starter files</h2>
      <ul
        aria-label="Starter files"
        className="divide-y divide-border-subtle rounded-md border border-border-subtle"
      >
        {files.map((f) => (
          <li key={f.assetId} className="flex items-center gap-3 px-3 py-2 text-sm">
            <FileText size={16} className="shrink-0 text-fg-secondary" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-fg">{f.name}</span>
            <Button
              size="sm"
              aria-label={`Download ${f.name}`}
              onClick={() =>
                void learningApi
                  .downloadStarter(f.assetId, f.name)
                  .catch(() => toast.error('Could not download the file. Please try again.'))
              }
            >
              <Download size={14} aria-hidden="true" /> Download
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Hand-in files on an open Homework attempt: add (up to 5, 25 MB each), remove, download. */
function HandInFiles({ a }: { a: LearnerAttempt }) {
  const queryClient = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const ids = { help: useId() };
  const setFiles = (files: SubmissionFileView[]) =>
    queryClient.setQueryData<LearnerAttempt>(learningKeys.attempt(a.id), (old) =>
      old ? { ...old, files } : old,
    );
  // The file being sent and how much of it has gone (TD-WR5).
  const [sending, setSending] = useState<{ name: string; percent: number } | null>(null);
  const upload = useRef<UploadHandle<SubmissionFileView> | null>(null);
  useEffect(() => () => upload.current?.cancel(), []);
  const add = useMutation({
    mutationFn: (file: File) => {
      setSending({ name: file.name, percent: 0 });
      upload.current = learningApi.addFile(a.id, file, (fraction) =>
        setSending({ name: file.name, percent: Math.min(100, Math.round(fraction * 100)) }),
      );
      return upload.current.promise;
    },
    onSuccess: (f) => {
      setFiles([...a.files, f]);
      toast.success(`${f.name} added.`);
    },
    onError: (err) => {
      // Cancelled by the person: nothing to report.
      if (err instanceof ApiError && err.code === 'CANCELLED') return;
      toast.error(
        err instanceof ApiError ? err.message : 'Could not add the file. Please try again.',
      );
    },
    onSettled: () => {
      upload.current = null;
      setSending(null);
    },
  });
  const remove = useMutation({
    mutationFn: (f: SubmissionFileView) => learningApi.removeFile(a.id, f.id),
    onSuccess: (_r, f) => {
      setFiles(a.files.filter((x) => x.id !== f.id));
      toast.success(`${f.name} removed.`);
    },
    onError: (err) =>
      toast.error(
        err instanceof ApiError ? err.message : 'Could not remove the file. Please try again.',
      ),
  });
  const full = a.files.length >= SUBMISSION_MAX_FILES;
  const pick = (file: File | undefined) => {
    if (!file) return;
    if (file.size > SUBMISSION_MAX_BYTES)
      return toast.error(`${file.name} is larger than ${formatBytes(SUBMISSION_MAX_BYTES)}.`);
    add.mutate(file);
  };
  return (
    <section className="space-y-2">
      <h2 className="text-base font-semibold text-fg">Files (optional)</h2>
      <p id={ids.help} className="text-xs text-fg-secondary">
        Up to {SUBMISSION_MAX_FILES} files, {formatBytes(SUBMISSION_MAX_BYTES)} each:{' '}
        {SUBMISSION_TYPES_TEXT}.
      </p>
      {a.files.length > 0 && (
        <ul
          aria-label="Your files"
          className="divide-y divide-border-subtle rounded-md border border-border-subtle"
        >
          {a.files.map((f) => (
            <li key={f.id} className="flex items-center gap-3 px-3 py-2 text-sm">
              <FileText size={16} className="shrink-0 text-fg-secondary" aria-hidden="true" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-fg">{f.name}</span>
                <span className="block text-xs text-fg-secondary">{formatBytes(f.sizeBytes)}</span>
              </span>
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Download ${f.name}`}
                onClick={() =>
                  void learningApi
                    .downloadFile(a.id, f)
                    .catch(() => toast.error('Could not download the file. Please try again.'))
                }
              >
                <Download size={14} aria-hidden="true" />
              </Button>
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Remove ${f.name}`}
                disabled={remove.isPending}
                onClick={() => remove.mutate(f)}
              >
                <Trash2 size={14} aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <input
        ref={input}
        type="file"
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        accept={SUBMISSION_ACCEPT}
        onChange={(e) => {
          pick(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      {sending && (
        <div className="flex items-center gap-3 rounded-md border border-border-subtle px-3 py-2 text-sm">
          <span className="min-w-0 max-w-[40%] truncate text-fg">{sending.name}</span>
          <div
            role="progressbar"
            aria-label={`Uploading ${sending.name}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={sending.percent}
            aria-valuetext={`${sending.percent}%`}
            className="h-2 flex-1 overflow-hidden rounded-pill bg-surface-subtle"
          >
            <div className="h-full bg-brand transition-[width]" style={{ width: `${sending.percent}%` }} />
          </div>
          <span className="w-10 text-right tabular-nums text-fg-secondary" aria-hidden="true">
            {sending.percent}%
          </span>
          <Button size="sm" variant="ghost" onClick={() => upload.current?.cancel()}>
            Cancel
          </Button>
        </div>
      )}
      <Button
        aria-describedby={ids.help}
        disabled={full || add.isPending}
        onClick={() => input.current?.click()}
      >
        <Upload size={14} aria-hidden="true" />{' '}
        {add.isPending ? 'Adding…' : full ? 'File limit reached' : 'Add a file'}
      </Button>
    </section>
  );
}

/**
 * The Homework hand-in page (spec 7.2): instructions, starter files and the rubric, then a text answer
 * saved as a draft and up to 5 files. Hand in sends it for grading. No time limit, never proctored.
 */
export function HomeworkHandIn({
  a,
  enrollmentId,
  text,
  onText,
  saveState,
  onHandIn,
  handingIn,
}: {
  a: LearnerAttempt;
  enrollmentId: string;
  text: string;
  onText: (t: string) => void;
  saveState: TextSaveState;
  onHandIn: () => void;
  handingIn: boolean;
}) {
  const enrollment = useQuery({
    queryKey: learningKeys.enrollment(enrollmentId),
    queryFn: ({ signal }) => learningApi.enrollment(enrollmentId, signal),
  });
  const hw = enrollment.data?.homework;
  const q = a.questions[0]!;
  const empty = text.trim().length === 0 && a.files.length === 0;
  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_20rem]">
      <Card className="space-y-6 p-6">
        <section className="space-y-2">
          <h2 className="text-lg font-semibold text-fg">Instructions</h2>
          <p className="whitespace-pre-wrap text-base text-fg">{hw?.instructions ?? q.prompt}</p>
        </section>
        {hw && <StarterFiles files={hw.starterFiles} />}
        <WrittenAnswer
          q={q}
          value={text}
          onChange={onText}
          saveState={saveState}
          label="Your answer"
        />
        <HandInFiles a={a} />
        <div className="space-y-2 border-t border-border-subtle pt-4">
          <p className="text-sm text-fg-secondary">
            Your work is saved as a draft until you hand it in. After that it goes to your manager
            to grade.
          </p>
          <Button
            variant="primary"
            disabled={empty || handingIn || saveState === 'saving'}
            onClick={onHandIn}
          >
            Hand in
          </Button>
          {empty && (
            <p className="text-xs text-fg-secondary">Write an answer or add a file first.</p>
          )}
        </div>
      </Card>
      {hw && hw.rubric.length > 0 && (
        <Card className="h-fit space-y-2 p-4">
          <h2 className="text-base font-semibold text-fg">How it is graded</h2>
          <ul className="space-y-1 text-sm">
            {hw.rubric.map((r) => (
              <li key={r.label} className="flex justify-between gap-2">
                <span className="text-fg">{r.label}</span>
                <span className="shrink-0 text-fg-secondary">
                  {r.maxPoints} point{r.maxPoints === 1 ? '' : 's'}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

/** What the learner sees after a person graded written work: points per rubric item and the feedback. */
export function GradedWork({ a, grading }: { a: LearnerAttempt; grading: LearnerGrading }) {
  return (
    <Card className="space-y-4 p-4">
      <h2 className="text-lg font-semibold text-fg">
        {grading.resultNote === 'Returned' ? 'Returned for changes' : 'Grade'}
      </h2>
      {grading.feedback && (
        <section className="space-y-1">
          <h3 className="text-sm font-semibold text-fg">Feedback</h3>
          <p className="whitespace-pre-wrap rounded-md bg-surface-subtle p-3 text-sm text-fg">
            {grading.feedback}
          </p>
        </section>
      )}
      {grading.items.length > 0 && (
        <table className="w-full text-sm">
          <caption className="sr-only">Points per rubric item</caption>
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
                className="px-2 py-2 text-right text-xs font-semibold uppercase tracking-wide text-fg-secondary"
              >
                Points
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border-subtle">
            {grading.items.map((i) => (
              <tr key={`${i.questionKey}/${i.itemKey}`}>
                <th scope="row" className="px-2 py-2 text-left font-normal text-fg">
                  {a.questions.length === 1
                    ? ''
                    : `Question ${a.questions.findIndex((q) => q.key === i.questionKey) + 1}: `}
                  {i.label}
                </th>
                <td className="px-2 py-2 text-right text-fg">
                  {i.points} of {i.maxPoints}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot className="border-t border-border-strong">
            <tr>
              <th scope="row" className="px-2 py-2 text-left text-fg">
                Total
              </th>
              <td className="px-2 py-2 text-right font-semibold text-fg">
                {grading.pointsEarned} of {grading.pointsPossible}
              </td>
            </tr>
          </tfoot>
        </table>
      )}
      {a.files.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold text-fg">Your files</h3>
          <SubmissionFiles files={a.files} onDownload={(f) => learningApi.downloadFile(a.id, f)} />
        </section>
      )}
    </Card>
  );
}

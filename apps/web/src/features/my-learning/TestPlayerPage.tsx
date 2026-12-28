import { HOMEWORK_QUESTION_KEY, type AttemptAnswers, type LearnerAttempt, type LearnerQuestion } from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ArrowRight, Ban, CircleCheck, CircleX, Clock, Hourglass, Lightbulb, Maximize, ShieldCheck, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { DangerConfirmModal } from '@/components/DangerConfirmModal';
import { PdfButton } from '@/components/PdfButton';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { cx } from '@/components/ui/cx';
import { Pill } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { attemptsText } from './CoursePlayerPage';
import { learningApi, learningKeys } from './learningApi';
import { ContinueHere, ExamMovedScreen } from './proctoring/ContinueHere';
import { forgetSessionId, leaveFullscreen, sessionIdFor } from './proctoring/examSession';
import { useProctoring, type Proctoring } from './proctoring/useProctoring';
import { GradedWork, HomeworkHandIn, useTextSaver, WrittenAnswer, type TextSaveState } from './WrittenWork';

const pad = (n: number) => String(n).padStart(2, '0');
const clock = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${pad(s % 60)}`;
};

/** Counts down from the server's deadline, corrected for the gap between this clock and the server's. */
function useRemaining(attempt: LearnerAttempt | undefined): number | null {
  const offset = useRef(0);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (attempt) offset.current = Date.parse(attempt.serverNow) - Date.now();
  }, [attempt]);
  useEffect(() => {
    if (!attempt?.deadlineAt || attempt.status !== 'IN_PROGRESS') return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [attempt?.deadlineAt, attempt?.status]);
  if (!attempt?.deadlineAt) return null;
  return Date.parse(attempt.deadlineAt) - (now + offset.current);
}

function QuestionView({
  q,
  index,
  total,
  chosen,
  onChoose,
  text,
  onText,
  saveState,
}: {
  q: LearnerQuestion;
  index: number;
  total: number;
  chosen: string[];
  onChoose: (ids: string[]) => void;
  text: string;
  onText: (text: string) => void;
  saveState: TextSaveState;
}) {
  const [showHint, setShowHint] = useState(false);
  const multi = q.type === 'MCQ_MULTI';
  if (q.type === 'WRITTEN') {
    return (
      <div className="space-y-4" data-question-key={q.key}>
        <div className="space-y-1">
          <p className="text-xs font-semibold uppercase tracking-wide text-fg-secondary">
            Question {index + 1} of {total} · {q.points} point{q.points === 1 ? '' : 's'}
          </p>
          <p className="whitespace-pre-wrap text-lg text-fg">{q.prompt}</p>
        </div>
        <WrittenAnswer q={q} value={text} onChange={onText} saveState={saveState} label={`Your answer to question ${index + 1}`} />
      </div>
    );
  }
  return (
    <fieldset className="space-y-4" data-question-key={q.key}>
      <legend className="space-y-1">
        <span className="block text-xs font-semibold uppercase tracking-wide text-fg-secondary">
          Question {index + 1} of {total} · {q.points} point{q.points === 1 ? '' : 's'}
        </span>
        <span className="block whitespace-pre-wrap text-lg text-fg">{q.prompt}</span>
        {multi && <span className="block text-sm text-fg-secondary">Select every correct answer.</span>}
      </legend>
      <div className="space-y-2">
        {q.options.map((o) => {
          const checked = chosen.includes(o.id);
          return (
            <label
              key={o.id}
              className={cx('flex cursor-pointer items-center gap-3 rounded-md border px-3 py-2 text-base', checked ? 'border-brand bg-brand-soft' : 'border-border-strong hover:bg-surface-hover')}
            >
              <input
                type={multi ? 'checkbox' : 'radio'}
                name={`q-${q.key}`}
                checked={checked}
                onChange={(e) => onChoose(multi ? (e.target.checked ? [...chosen, o.id] : chosen.filter((x) => x !== o.id)) : [o.id])}
              />
              <span className="text-fg">{o.text}</span>
            </label>
          );
        })}
      </div>
      {q.hint &&
        (showHint ? (
          <p className="flex items-start gap-2 rounded-md bg-surface-subtle p-3 text-sm text-fg">
            <Lightbulb size={16} className="mt-0.5 shrink-0 text-brand" aria-hidden="true" />
            {q.hint}
          </p>
        ) : (
          <Button size="sm" onClick={() => setShowHint(true)}>
            <Lightbulb size={14} aria-hidden="true" /> Show hint
          </Button>
        ))}
    </fieldset>
  );
}

const backLink = (enrollmentId: string) => (
  <Link to={`/my-learning/${enrollmentId}`} className="inline-flex items-center gap-1 text-sm text-brand hover:underline">
    <ArrowLeft size={14} aria-hidden="true" /> Back to the course
  </Link>
);

/** Under review or voided: the status only, never the integrity score or the events (Q7.5). */
function HeldResult({ a, enrollmentId }: { a: LearnerAttempt; enrollmentId: string }) {
  const review = a.status === 'NEEDS_REVIEW' || a.status === 'GRADING';
  return (
    <Card className="space-y-3 p-6 text-center">
      {review ? <Hourglass size={40} className="mx-auto text-brand" aria-hidden="true" /> : <Ban size={40} className="mx-auto text-pill-review-fg" aria-hidden="true" />}
      <h1 className="text-2xl font-semibold text-fg">{a.status === 'GRADING' ? 'Handed in' : review ? 'Under review' : 'Voided'}</h1>
      <p className="mx-auto max-w-md text-sm text-fg">
        {a.status === 'GRADING'
          ? 'Your work is waiting to be graded. You will see your points and feedback once it has been graded.'
          : review
            ? 'Your manager will review this attempt. You will see your result once they have decided.'
          : a.givenBack
            ? 'This attempt was voided and given back to you: it does not count against your attempts.'
            : 'This attempt was voided. It counts as one of your attempts.'}
      </p>
      <p className="text-sm text-fg-secondary">{attemptsText(a.attemptsUsed, a.allowedAttempts)}</p>
      {a.autoSubmitted && <p className="text-sm text-fg-secondary">The time ran out, so your saved answers were submitted.</p>}
      <PdfButton size="sm" path={`/my/attempts/${a.id}/pdf`} fallbackName="attempt-summary.pdf">
        Download summary
      </PdfButton>
      {backLink(enrollmentId)}
    </Card>
  );
}

function Result({ a, enrollmentId }: { a: LearnerAttempt; enrollmentId: string }) {
  const reviewOf = new Map((a.review ?? []).map((r) => [r.key, r]));
  if (a.status === 'NEEDS_REVIEW' || a.status === 'VOIDED' || a.status === 'GRADING') return <HeldResult a={a} enrollmentId={enrollmentId} />;
  const returned = a.resultNote === 'Returned';
  return (
    <div className="space-y-4">
      <Card className="space-y-3 p-6 text-center">
        {a.passed ? (
          <CircleCheck size={40} className="mx-auto text-brand" aria-hidden="true" />
        ) : (
          <CircleX size={40} className="mx-auto text-pill-review-fg" aria-hidden="true" />
        )}
        <h1 className="text-2xl font-semibold text-fg">{a.passed ? 'You passed' : returned ? 'Returned for changes' : 'Not passed this time'}</h1>
        {returned && <p className="mx-auto max-w-md text-sm text-fg">Read the feedback below, then try again from the course page. Your next attempt starts from this hand-in.</p>}
        <p className="text-4xl font-semibold text-fg">{a.score}%</p>
        {a.result && (
          <p className="text-sm text-fg-secondary">
            {a.result.pointsEarned} of {a.result.pointsPossible} points · {attemptsText(a.attemptsUsed, a.allowedAttempts)}
          </p>
        )}
        {a.autoSubmitted && <p className="text-sm text-fg-secondary">The time ran out, so your saved answers were submitted.</p>}
        <PdfButton size="sm" path={`/my/attempts/${a.id}/pdf`} fallbackName="attempt-summary.pdf">
          Download summary
        </PdfButton>
        {backLink(enrollmentId)}
      </Card>
      {a.grading && <GradedWork a={a} grading={a.grading} />}
      {a.grading ? null : a.review ? (
        <Card className="space-y-4 p-4">
          <h2 className="text-lg font-semibold text-fg">Answers</h2>
          <ol className="space-y-4">
            {a.questions.map((q, i) => {
              const r = reviewOf.get(q.key);
              const given = a.answers[q.key];
              const mine = Array.isArray(given) ? given : [];
              return (
                <li key={q.key} className="space-y-2 border-t border-border-subtle pt-3 first:border-0 first:pt-0">
                  <p className="text-base text-fg">
                    {i + 1}. {q.prompt}
                  </p>
                  <ul className="space-y-1 text-sm">
                    {q.options.map((o) => {
                      const correct = r?.correctOptionIds.includes(o.id);
                      return (
                        <li key={o.id} className={cx('flex items-center gap-2', correct ? 'font-semibold text-fg' : 'text-fg-secondary')}>
                          {correct ? <CircleCheck size={14} className="text-brand" aria-label="Correct answer" /> : <span className="w-3.5" />}
                          {o.text}
                          {mine.includes(o.id) && <Pill>Your answer</Pill>}
                        </li>
                      );
                    })}
                  </ul>
                  {r?.explanation && <p className="rounded-md bg-surface-subtle p-2 text-sm text-fg-secondary">{r.explanation}</p>}
                </li>
              );
            })}
          </ol>
        </Card>
      ) : (
        <p className="text-center text-sm text-fg-secondary">The correct answers are not shown for this attempt.</p>
      )}
    </div>
  );
}

/** The second-tab block (spec 4.2): this page stops; the exam continues in the tab that holds it. */
/** The exam is open in another tab or browser: this one is refused, and can take the exam over (ADR-029). */
function BlockedScreen({ enrollmentId, attemptId, sessionId, onMoved }: { enrollmentId: string; attemptId: string; sessionId: string | null; onMoved: () => Promise<void> }) {
  return (
    <Card className="mx-auto max-w-xl space-y-3 p-6 text-center">
      <div role="alert" className="space-y-3">
        <Ban size={40} className="mx-auto text-pill-review-fg" aria-hidden="true" />
        <h1 className="text-2xl font-semibold text-fg">This exam is open in another tab or browser</h1>
        <p className="text-sm text-fg">The exam can be open in one tab or window only. This has been recorded.</p>
      </div>
      {sessionId && <ContinueHere attemptId={attemptId} sessionId={sessionId} onMoved={onMoved} />}
      {backLink(enrollmentId)}
    </Card>
  );
}

/** Full screen messages and the latest recorded-event notice for a proctored exam. */
function ProctoredBar({ p }: { p: Proctoring }) {
  return (
    <div className="space-y-2">
      {p.fullscreenLost ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-md border border-pill-review-fg bg-pill-review-bg p-3 text-sm text-pill-review-fg">
          <TriangleAlert size={16} aria-hidden="true" />
          <span className="flex-1 font-semibold">Return to full screen to continue. This event has been recorded.</span>
          <Button size="sm" onClick={() => void p.returnToFullscreen()}>
            <Maximize size={14} aria-hidden="true" /> Return to full screen
          </Button>
        </div>
      ) : p.fullscreenNeeded ? (
        <div className="flex flex-wrap items-center gap-3 rounded-md border border-border-strong bg-surface-subtle p-3 text-sm text-fg">
          <Maximize size={16} aria-hidden="true" />
          <span className="flex-1">This exam runs in full screen.</span>
          <Button size="sm" variant="primary" onClick={() => void p.returnToFullscreen()}>
            Enter full screen
          </Button>
        </div>
      ) : null}
      <p role="status" aria-live="polite" className={cx('flex items-center gap-2 text-sm', p.notice ? 'text-fg-secondary' : 'sr-only')}>
        <ShieldCheck size={14} className="shrink-0 text-brand" aria-hidden="true" />
        {p.notice || 'Proctored exam: some actions are recorded.'}
      </p>
    </div>
  );
}

/**
 * Test player (spec 5.4): one question per screen, answers saved as they are chosen, then a submit page.
 * A proctored exam (ADR-024) also runs the proctoring hook: lockdown, recorded events, heartbeats and
 * the second-tab block; its answers and submit carry the tab's session id.
 */
export function TestPlayerPage() {
  const { enrollmentId = '', attemptId = '' } = useParams();
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: learningKeys.attempt(attemptId), queryFn: ({ signal }) => learningApi.attempt(attemptId, signal) });
  const [index, setIndex] = useState(0);
  const [reviewing, setReviewing] = useState(false);
  const [answers, setAnswers] = useState<AttemptAnswers>({});
  const [sessionId, setSessionId] = useState<string | null>(null);
  const remaining = useRemaining(query.data);
  const submittedOnTimeout = useRef(false);
  const proctoredOpen = !!query.data?.proctored && query.data.status === 'IN_PROGRESS';

  // Answers load once per attempt: later cache updates (a saved answer, an added file) must not
  // overwrite what the person typed since.
  const loadedFor = useRef<string | null>(null);
  useEffect(() => {
    if (query.data && loadedFor.current !== query.data.id) {
      loadedFor.current = query.data.id;
      setAnswers(query.data.answers);
    }
  }, [query.data]);

  useEffect(() => {
    if (!proctoredOpen) return;
    let live = true;
    void sessionIdFor(attemptId).then((id) => live && setSessionId(id));
    return () => {
      live = false;
    };
  }, [proctoredOpen, attemptId]);

  const refresh = useCallback(() => void queryClient.invalidateQueries({ queryKey: learningKeys.attempt(attemptId) }), [queryClient, attemptId]);
  const proctoring = useProctoring({ attemptId, sessionId, active: proctoredOpen, onClosed: refresh });
  const examSession = proctoredOpen ? (sessionId ?? undefined) : undefined;
  const duplicate = (err: unknown) => err instanceof ApiError && err.code === 'DUPLICATE_SESSION';
  const movedAway = (err: unknown) => err instanceof ApiError && err.code === 'EXAM_MOVED';

  const finished = (a: LearnerAttempt) => {
    queryClient.setQueryData(learningKeys.attempt(a.id), a);
    void queryClient.invalidateQueries({ queryKey: learningKeys.enrollment(enrollmentId) });
    void queryClient.invalidateQueries({ queryKey: learningKeys.assignments });
    if (a.proctored) {
      proctoring.stop();
      forgetSessionId(a.id);
      void leaveFullscreen();
    }
  };
  const submit = useMutation({
    mutationFn: async () => {
      // Written answers typed last, and every recorded event, reach the server before it scores the attempt.
      if (!(await text.flush())) throw new Error('Your last changes were not saved. Please try again.');
      if (examSession) await proctoring.flush();
      return learningApi.submit(attemptId, examSession);
    },
    onSuccess: finished,
    onError: async (err) => {
      if (duplicate(err)) return proctoring.block();
      if (movedAway(err)) return proctoring.markMoved();
      if (err instanceof ApiError && err.code === 'ATTEMPT_CLOSED') {
        finished(await learningApi.attempt(attemptId));
        return;
      }
      toast.error(err instanceof ApiError ? err.message : 'Could not submit. Please try again.');
    },
  });

  const saveError = (err: unknown) => {
    if (duplicate(err)) return proctoring.block();
    if (movedAway(err)) return proctoring.markMoved();
    if (err instanceof ApiError && err.code === 'ATTEMPT_TIME_UP') {
      submit.mutate();
      return;
    }
    toast.error(err instanceof ApiError ? err.message : 'Your answer was not saved. Keep this page open and try again.');
  };
  // Written answers save as the person types (ADR-025).
  const text = useTextSaver(async (key, value) => {
    await learningApi.saveText(attemptId, key, value, examSession);
    queryClient.setQueryData<LearnerAttempt>(learningKeys.attempt(attemptId), (old) => (old ? { ...old, answers: { ...old.answers, [key]: value } } : old));
  }, saveError);

  const save = useMutation({
    mutationFn: ({ key, ids }: { key: string; ids: string[] }) => learningApi.saveAnswer(attemptId, key, ids, examSession),
    onError: (err, { key }) => {
      if (duplicate(err)) return proctoring.block();
      if (movedAway(err)) return proctoring.markMoved();
      if (err instanceof ApiError && err.code === 'ATTEMPT_TIME_UP') {
        submit.mutate();
        return;
      }
      setAnswers((a) => ({ ...a, [key]: query.data?.answers[key] ?? [] }));
      toast.error(err instanceof ApiError ? err.message : 'Your answer was not saved. Please choose it again.');
    },
    onSuccess: (_r, { key, ids }) => {
      queryClient.setQueryData<LearnerAttempt>(learningKeys.attempt(attemptId), (old) => (old ? { ...old, answers: { ...old.answers, [key]: ids } } : old));
    },
  });

  useEffect(() => {
    if (remaining != null && remaining <= 0 && query.data?.status === 'IN_PROGRESS' && !submittedOnTimeout.current) {
      submittedOnTimeout.current = true;
      submit.mutate();
    }
  }, [remaining, query.data?.status, submit]);

  if (query.isPending) return <div role="status" aria-label="Loading the test" className="skeleton h-96" />;
  if (query.isError) {
    return (
      <Card>
        <StateMessage role="alert" icon={TriangleAlert} title="Could not open this test" body={query.error.message} />
      </Card>
    );
  }
  const a = query.data;
  if (a.status !== 'IN_PROGRESS') return <Result a={a} enrollmentId={enrollmentId} />;
  if (proctoring.moved) return <ExamMovedScreen />;
  if (proctoring.blocked) {
    return (
      <BlockedScreen
        enrollmentId={enrollmentId}
        attemptId={attemptId}
        sessionId={sessionId}
        onMoved={async () => {
          // The other browser may have saved more answers: load them again before the exam runs here.
          loadedFor.current = null;
          await queryClient.invalidateQueries({ queryKey: learningKeys.attempt(attemptId) });
          proctoring.unblock();
        }}
      />
    );
  }
  if (a.proctored && !sessionId) return <div role="status" aria-label="Loading the exam" className="skeleton h-96" />;

  const q = a.questions[index]!;
  const answered = (key: string) => {
    const v = answers[key];
    return typeof v === 'string' ? v.trim().length > 0 : (v?.length ?? 0) > 0;
  };
  const textOf = (key: string) => {
    const v = answers[key];
    return typeof v === 'string' ? v : '';
  };
  const write = (value: string) => {
    setAnswers((prev) => ({ ...prev, [q.key]: value }));
    text.change(q.key, value);
  };
  const unanswered = a.questions.map((x, i) => ({ x, i })).filter(({ x }) => !answered(x.key));
  const choose = (ids: string[]) => {
    if (a.proctored && answered(q.key)) proctoring.record({ type: 'ANSWER_CHANGED', at: new Date().toISOString(), questionKey: q.key });
    setAnswers((prev) => ({ ...prev, [q.key]: ids }));
    save.mutate({ key: q.key, ids });
  };

  if (a.questions.length === 1 && q.key === HOMEWORK_QUESTION_KEY) {
    return (
      <div className="space-y-4">
        <header className="flex flex-wrap items-center gap-3">
          {backLink(enrollmentId)}
          <span className="text-sm text-fg-secondary">
            Attempt {a.attemptNumber} · {attemptsText(a.attemptsUsed, a.allowedAttempts)}
          </span>
        </header>
        <HomeworkHandIn a={a} enrollmentId={enrollmentId} text={textOf(q.key)} onText={write} saveState={text.state} handingIn={submit.isPending} onHandIn={() => submit.mutate()} />
      </div>
    );
  }

  return (
    <>
      <form
        data-exam-root
        aria-label={a.proctored ? 'Proctored exam' : 'Test'}
        autoComplete="off"
        spellCheck={false}
        onSubmit={(e) => e.preventDefault()}
        className={cx('space-y-4', a.proctored && 'select-none')}
      >
        <header className="flex flex-wrap items-center gap-3">
          {!a.proctored && backLink(enrollmentId)}
          {a.proctored && (
            <Pill tone="brand">
              <ShieldCheck size={12} aria-hidden="true" /> Proctored exam
            </Pill>
          )}
          <span className="text-sm text-fg-secondary">
            Attempt {a.attemptNumber} · {attemptsText(a.attemptsUsed, a.allowedAttempts)}
          </span>
          {remaining != null && (
            <span
              role="timer"
              aria-label="Time left"
              className={cx('ml-auto inline-flex items-center gap-1 rounded-md px-2 py-1 text-sm font-semibold', remaining < 60_000 ? 'bg-pill-review-bg text-pill-review-fg' : 'bg-surface-subtle text-fg')}
            >
              <Clock size={14} aria-hidden="true" /> {clock(remaining)}
            </span>
          )}
        </header>
        {a.proctored && <ProctoredBar p={proctoring} />}
        <div className="grid gap-4 lg:grid-cols-[1fr_14rem]">
          <Card className="p-6">
            {reviewing ? (
              <div className="space-y-4">
                <h2 className="text-lg font-semibold text-fg">Ready to submit?</h2>
                {unanswered.length > 0 ? (
                  <div className="space-y-2">
                    <p className="text-sm text-fg">
                      {unanswered.length} question{unanswered.length === 1 ? ' is' : 's are'} not answered. Unanswered questions score zero.
                    </p>
                    <ul className="flex flex-wrap gap-2">
                      {unanswered.map(({ i }) => (
                        <li key={i}>
                          <Button
                            size="sm"
                            onClick={() => {
                              setIndex(i);
                              setReviewing(false);
                            }}
                          >
                            Question {i + 1}
                          </Button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <p className="text-sm text-fg">Every question has an answer.</p>
                )}
                <div className="flex gap-2">
                  <Button onClick={() => setReviewing(false)}>Keep working</Button>
                  <Button variant="primary" disabled={submit.isPending || save.isPending || text.state === 'saving'} onClick={() => submit.mutate()}>
                    Submit answers
                  </Button>
                </div>
              </div>
            ) : (
              <div className="space-y-6">
                <QuestionView
                  key={q.key}
                  q={q}
                  index={index}
                  total={a.questions.length}
                  chosen={Array.isArray(answers[q.key]) ? (answers[q.key] as string[]) : []}
                  onChoose={choose}
                  text={textOf(q.key)}
                  onText={write}
                  saveState={text.state}
                />
                <div className="flex items-center justify-between">
                  <Button disabled={index === 0} onClick={() => setIndex(index - 1)}>
                    <ArrowLeft size={14} aria-hidden="true" /> Previous
                  </Button>
                  {index < a.questions.length - 1 ? (
                    <Button variant="primary" onClick={() => setIndex(index + 1)}>
                      Next <ArrowRight size={14} aria-hidden="true" />
                    </Button>
                  ) : (
                    <Button variant="primary" onClick={() => setReviewing(true)}>
                      Review and submit
                    </Button>
                  )}
                </div>
              </div>
            )}
          </Card>
          <Card className="p-3">
            <h2 className="px-1 pb-2 text-sm font-semibold text-fg">Questions</h2>
            <ol aria-label="Question list" className="grid grid-cols-5 gap-1.5">
              {a.questions.map((x, i) => (
                <li key={x.key}>
                  <button
                    type="button"
                    aria-label={`Question ${i + 1}${answered(x.key) ? ', answered' : ''}`}
                    aria-current={!reviewing && i === index ? 'true' : undefined}
                    onClick={() => {
                      setIndex(i);
                      setReviewing(false);
                    }}
                    className={cx(
                      'h-9 w-full rounded-md border text-sm',
                      !reviewing && i === index ? 'border-brand font-semibold text-fg' : 'border-border-strong text-fg-secondary',
                      answered(x.key) && 'bg-brand-soft',
                    )}
                  >
                    {i + 1}
                  </button>
                </li>
              ))}
            </ol>
            <Button className="mt-3 w-full" onClick={() => setReviewing(true)}>
              Review and submit
            </Button>
          </Card>
        </div>
      </form>
      <DangerConfirmModal
        open={proctoring.leaveAsked}
        title="Leave the exam?"
        impact="The time keeps running while you are away from the exam."
        warning="Leaving the exam page is recorded."
        confirmLabel="Leave the exam"
        onConfirm={proctoring.confirmLeave}
        onCancel={proctoring.cancelLeave}
      />
    </>
  );
}

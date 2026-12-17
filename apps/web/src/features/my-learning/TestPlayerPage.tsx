import type { AttemptAnswers, LearnerAttempt, LearnerQuestion } from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ArrowRight, CircleCheck, CircleX, Clock, Lightbulb, TriangleAlert } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { cx } from '@/components/ui/cx';
import { Pill } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { attemptsText } from './CoursePlayerPage';
import { learningApi, learningKeys } from './learningApi';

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
}: {
  q: LearnerQuestion;
  index: number;
  total: number;
  chosen: string[];
  onChoose: (ids: string[]) => void;
}) {
  const [showHint, setShowHint] = useState(false);
  const multi = q.type === 'MCQ_MULTI';
  return (
    <fieldset className="space-y-4">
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

function Result({ a, enrollmentId }: { a: LearnerAttempt; enrollmentId: string }) {
  const reviewOf = new Map((a.review ?? []).map((r) => [r.key, r]));
  return (
    <div className="space-y-4">
      <Card className="space-y-3 p-6 text-center">
        {a.passed ? (
          <CircleCheck size={40} className="mx-auto text-brand" aria-hidden="true" />
        ) : (
          <CircleX size={40} className="mx-auto text-pill-review-fg" aria-hidden="true" />
        )}
        <h1 className="text-2xl font-semibold text-fg">{a.passed ? 'You passed' : 'Not passed this time'}</h1>
        <p className="text-4xl font-semibold text-fg">{a.score}%</p>
        {a.result && (
          <p className="text-sm text-fg-secondary">
            {a.result.pointsEarned} of {a.result.pointsPossible} points · {attemptsText(a.attemptsUsed, a.allowedAttempts)}
          </p>
        )}
        {a.autoSubmitted && <p className="text-sm text-fg-secondary">The time ran out, so your saved answers were submitted.</p>}
        <Link to={`/my-learning/${enrollmentId}`} className="inline-flex items-center gap-1 text-sm text-brand hover:underline">
          <ArrowLeft size={14} aria-hidden="true" /> Back to the course
        </Link>
      </Card>
      {a.review ? (
        <Card className="space-y-4 p-4">
          <h2 className="text-lg font-semibold text-fg">Answers</h2>
          <ol className="space-y-4">
            {a.questions.map((q, i) => {
              const r = reviewOf.get(q.key);
              const mine = a.answers[q.key] ?? [];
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

/** Test player (spec 5.4): one question per screen, answers saved as they are chosen, then a submit page. */
export function TestPlayerPage() {
  const { enrollmentId = '', attemptId = '' } = useParams();
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: learningKeys.attempt(attemptId), queryFn: ({ signal }) => learningApi.attempt(attemptId, signal) });
  const [index, setIndex] = useState(0);
  const [reviewing, setReviewing] = useState(false);
  const [answers, setAnswers] = useState<AttemptAnswers>({});
  const remaining = useRemaining(query.data);
  const submittedOnTimeout = useRef(false);

  useEffect(() => {
    if (query.data) setAnswers(query.data.answers);
  }, [query.data]);

  const finished = (a: LearnerAttempt) => {
    queryClient.setQueryData(learningKeys.attempt(a.id), a);
    void queryClient.invalidateQueries({ queryKey: learningKeys.enrollment(enrollmentId) });
    void queryClient.invalidateQueries({ queryKey: learningKeys.assignments });
  };
  const submit = useMutation({
    mutationFn: () => learningApi.submit(attemptId),
    onSuccess: finished,
    onError: async (err) => {
      if (err instanceof ApiError && err.code === 'ATTEMPT_CLOSED') {
        finished(await learningApi.attempt(attemptId));
        return;
      }
      toast.error(err instanceof ApiError ? err.message : 'Could not submit. Please try again.');
    },
  });

  const save = useMutation({
    mutationFn: ({ key, ids }: { key: string; ids: string[] }) => learningApi.saveAnswer(attemptId, key, ids),
    onError: (err, { key }) => {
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

  const q = a.questions[index]!;
  const answered = (key: string) => (answers[key]?.length ?? 0) > 0;
  const unanswered = a.questions.map((x, i) => ({ x, i })).filter(({ x }) => !answered(x.key));
  const choose = (ids: string[]) => {
    setAnswers((prev) => ({ ...prev, [q.key]: ids }));
    save.mutate({ key: q.key, ids });
  };

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center gap-3">
        <Link to={`/my-learning/${enrollmentId}`} className="inline-flex items-center gap-1 text-sm text-brand hover:underline">
          <ArrowLeft size={14} aria-hidden="true" /> Back to the course
        </Link>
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
                <Button variant="primary" disabled={submit.isPending || save.isPending} onClick={() => submit.mutate()}>
                  Submit answers
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-6">
              <QuestionView key={q.key} q={q} index={index} total={a.questions.length} chosen={answers[q.key] ?? []} onChoose={choose} />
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
    </div>
  );
}

import { DESKTOP_ONLY_MESSAGE, type LearnerEnrollment } from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, CircleCheck, CircleX, Lock, MonitorSmartphone, Play, ShieldCheck, TriangleAlert } from 'lucide-react';
import { useId, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { StateMessage } from '@/components/ui/StateMessage';
import { ApiError } from '@/lib/apiClient';
import { attemptsText } from '../CoursePlayerPage';
import { learningApi, learningKeys } from '../learningApi';
import { ContinueHere } from './ContinueHere';
import { enterFullscreen, fullscreenSupported, isMobileDevice, leaveFullscreen, markFullscreenUnavailable, newSessionId, rememberSessionId, sessionIdFor } from './examSession';

type CheckState = 'ok' | 'warn' | 'fail';

function Check({ state, title, children }: { state: CheckState; title: string; children: ReactNode }) {
  const Icon = state === 'ok' ? CircleCheck : state === 'warn' ? TriangleAlert : CircleX;
  const word = state === 'ok' ? 'Ready' : state === 'warn' ? 'Warning' : 'Not ready';
  return (
    <li className="flex items-start gap-3">
      <Icon size={18} className={state === 'ok' ? 'mt-0.5 shrink-0 text-brand' : 'mt-0.5 shrink-0 text-pill-review-fg'} aria-hidden="true" />
      <span>
        <span className="block text-sm font-semibold text-fg">
          {title} <span className="sr-only">: {word}</span>
        </span>
        <span className="block text-sm text-fg-secondary">{children}</span>
      </span>
    </li>
  );
}

/** What a proctored exam records, in plain words (spec 4.1). */
export const PROCTORED_RULES = [
  'The exam runs in full screen. Leaving full screen is recorded.',
  'Leaving the exam tab or window is recorded, with how long you were away.',
  'Copy, cut, paste, right-click and some keyboard shortcuts are turned off. Trying them is recorded.',
  'The exam can be open in one tab only. A second tab or window is blocked and recorded.',
  'The time you take on each question is recorded.',
  'If something is recorded, your manager may review the attempt before you see the result.',
];

/**
 * The check screen before a proctored exam (spec 4.1): the rules, the facts, the device and connection
 * checks and the agreement. Start enters full screen and starts (or continues) the attempt on the server.
 */
export function ExamCheckPage() {
  const { enrollmentId = '' } = useParams();
  const query = useQuery({ queryKey: learningKeys.enrollment(enrollmentId), queryFn: ({ signal }) => learningApi.enrollment(enrollmentId, signal) });
  if (query.isPending) return <div role="status" aria-label="Loading the exam checks" className="skeleton h-96" />;
  if (query.isError) {
    return (
      <Card>
        <StateMessage role="alert" icon={TriangleAlert} title="Could not open this exam" body={query.error.message} action={<Link to="/my-learning">Back to My Learning</Link>} />
      </Card>
    );
  }
  return <CheckView e={query.data} />;
}

function CheckView({ e }: { e: LearnerEnrollment }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const agreeId = useId();
  const [agreed, setAgreed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The open attempt is held by another tab or browser: this tab may take it over (ADR-029). */
  const [heldElsewhere, setHeldElsewhere] = useState<{ attemptId: string; sessionId: string } | null>(null);
  const mobile = useMemo(() => isMobileDevice(), []);
  const canFullscreen = useMemo(() => fullscreenSupported(), []);
  const online = typeof navigator === 'undefined' || navigator.onLine !== false;
  const test = e.test;

  const start = useMutation({
    mutationFn: async () => {
      setHeldElsewhere(null);
      // Full screen first: the browser only allows it straight after the click.
      const full = await enterFullscreen();
      const sessionId = test?.openAttemptId ? await sessionIdFor(test.openAttemptId) : newSessionId();
      try {
        const attempt = await learningApi.start(e.id, { sessionId, mobile: false });
        if (!test?.openAttemptId) rememberSessionId(attempt.id, sessionId);
        if (!full) markFullscreenUnavailable(attempt.id);
        return attempt;
      } catch (err) {
        await leaveFullscreen();
        if (err instanceof ApiError && err.code === 'DUPLICATE_SESSION' && test?.openAttemptId) setHeldElsewhere({ attemptId: test.openAttemptId, sessionId });
        throw err;
      }
    },
    onSuccess: (attempt) => {
      queryClient.setQueryData(learningKeys.attempt(attempt.id), attempt);
      void queryClient.invalidateQueries({ queryKey: learningKeys.enrollment(e.id) });
      navigate(`/my-learning/${e.id}/attempts/${attempt.id}`);
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Could not start the exam. Please try again.'),
  });

  const back = (
    <Link to={`/my-learning/${e.id}`} className="inline-flex items-center gap-1 text-sm text-brand hover:underline">
      <ArrowLeft size={14} aria-hidden="true" /> Back to the course
    </Link>
  );
  if (!test || !test.proctored) {
    return (
      <Card>
        <StateMessage icon={ShieldCheck} title="This course has no proctored exam" action={back} />
      </Card>
    );
  }
  const continuing = !!test.openAttemptId;
  const left = test.allowedAttempts == null ? 'No limit' : `${Math.max(0, test.allowedAttempts - test.attemptsUsed)} of ${test.allowedAttempts}`;
  const blockedReason = !continuing ? test.lockedReason : null;

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      {back}
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold text-fg">Before you start: {e.course.title}</h1>
        <p className="text-sm text-fg-secondary">This is a proctored exam. Please read how it works.</p>
      </header>

      <Card className="space-y-3 p-5">
        <h2 className="text-lg font-semibold text-fg">The rules</h2>
        <ul className="list-disc space-y-1 pl-5 text-sm text-fg">
          {PROCTORED_RULES.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-1 pt-2 text-sm sm:grid-cols-4">
          <div>
            <dt className="text-fg-secondary">Pass mark</dt>
            <dd className="font-semibold text-fg">{test.passingScore}%</dd>
          </div>
          <div>
            <dt className="text-fg-secondary">Time limit</dt>
            <dd className="font-semibold text-fg">{test.timeLimitMinutes ? `${test.timeLimitMinutes} minutes` : 'None'}</dd>
          </div>
          <div>
            <dt className="text-fg-secondary">Questions</dt>
            <dd className="font-semibold text-fg">{test.questionCount}</dd>
          </div>
          <div>
            <dt className="text-fg-secondary">Attempts left</dt>
            <dd className="font-semibold text-fg">{left}</dd>
          </div>
        </dl>
        <p className="text-xs text-fg-secondary">{attemptsText(test.attemptsUsed, test.allowedAttempts)}. The time starts when you press Start.</p>
      </Card>

      <Card className="space-y-3 p-5">
        <h2 className="text-lg font-semibold text-fg">Checks</h2>
        <ul aria-label="Checks" className="space-y-3">
          <Check state={mobile ? 'fail' : 'ok'} title="Desktop or laptop computer">
            {mobile ? DESKTOP_ONLY_MESSAGE : 'This device can be used for the exam.'}
          </Check>
          <Check state={canFullscreen ? 'ok' : 'warn'} title="Full screen">
            {canFullscreen ? 'Your browser supports full screen.' : 'Your browser cannot use full screen. You can still take the exam; stay on the exam page.'}
          </Check>
          <Check state={online ? 'ok' : 'fail'} title="Connection to the server">
            {online ? 'Connected.' : 'You are offline. Connect to the network, then reload this page.'}
          </Check>
        </ul>
      </Card>

      {mobile ? (
        <Card className="flex items-start gap-3 p-5" role="alert">
          <MonitorSmartphone size={20} className="mt-0.5 shrink-0 text-pill-review-fg" aria-hidden="true" />
          <p className="text-sm text-fg">{DESKTOP_ONLY_MESSAGE}</p>
        </Card>
      ) : blockedReason ? (
        <Card className="flex items-start gap-3 p-5">
          <Lock size={18} className="mt-0.5 shrink-0 text-fg-secondary" aria-hidden="true" />
          <p className="text-sm text-fg">{blockedReason}</p>
        </Card>
      ) : (
        <Card className="space-y-4 p-5">
          <label htmlFor={agreeId} className="flex items-start gap-2 text-sm text-fg">
            <input id={agreeId} type="checkbox" className="mt-1" checked={agreed} onChange={(ev) => setAgreed(ev.target.checked)} />
            <span>I understand and agree to the assessment rules</span>
          </label>
          {error && (
            <p role="alert" className="rounded-md bg-pill-review-bg p-3 text-sm text-pill-review-fg">
              {error}
            </p>
          )}
          {heldElsewhere && !start.isPending && <ContinueHere attemptId={heldElsewhere.attemptId} sessionId={heldElsewhere.sessionId} onMoved={() => start.mutate()} />}
          <Button variant="primary" disabled={!agreed || !online || start.isPending} onClick={() => start.mutate()}>
            <Play size={14} aria-hidden="true" /> {continuing ? 'Continue the exam' : 'Start the exam'}
          </Button>
        </Card>
      )}
    </div>
  );
}

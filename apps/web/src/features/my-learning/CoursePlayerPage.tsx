import type { AssetKind, LearnerAttemptSummary, LearnerContentItem, LearnerEnrollment } from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, CircleCheck, ClipboardCheck, Lock, Play, ShieldCheck, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { cx } from '@/components/ui/cx';
import { Pill } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { AssetViewer } from '@/features/content-studio/viewer/AssetViewer';
import { ApiError } from '@/lib/apiClient';
import { humanize } from '@/lib/formatters';
import { attemptsText } from './attemptsText';
import { FlashcardSession, FlashcardsCard, useFlashcardSession } from './FlashcardPlayer';
import { GuidedPlayer } from './GuidedPlayer';
import { learningApi, learningKeys } from './learningApi';
import { ScormPlayer } from './ScormPlayer';
import { useProgressReporter } from './useProgressReporter';

export { attemptsText };

const dateTime = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

function ItemRow({
  item,
  active,
  onOpen,
}: {
  item: LearnerContentItem;
  active: boolean;
  onOpen: () => void;
}) {
  const main = item.role === 'PRIMARY';
  const done = main ? item.percent >= item.requiredPct : item.percent > 0;
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-current={active ? 'true' : undefined}
        className={cx(
          'flex w-full items-center gap-3 rounded-md px-3 py-2 text-left',
          active ? 'bg-brand-soft' : 'hover:bg-surface-hover',
        )}
      >
        {done ? (
          <CircleCheck size={16} className="text-brand" aria-label="Done" />
        ) : (
          <Play size={16} className="text-fg-secondary" aria-hidden="true" />
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-fg">{item.name}</span>
          <span className="block text-xs text-fg-secondary">
            {main ? `Main, ${item.requiredPct}% needed` : 'Extra reading'}
          </span>
        </span>
        <span className="text-xs text-fg-secondary">{item.percent}%</span>
      </button>
    </li>
  );
}

function Viewer({ enrollmentId, item }: { enrollmentId: string; item: LearnerContentItem }) {
  const progress = useProgressReporter(enrollmentId, item, (r) => {
    if (r.testUnlocked) toast.success('The test is open now.');
    else if (r.status === 'PASSED') toast.success('Course complete. Well done!');
  });
  return (
    <AssetViewer
      key={item.assetId}
      asset={{ id: item.assetId, name: item.name, kind: item.kind as AssetKind }}
      progress={progress}
    />
  );
}

function TestCard({ e }: { e: LearnerEnrollment }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const test = e.test!;
  const start = useMutation({
    mutationFn: () => learningApi.start(e.id),
    onSuccess: (attempt) => {
      queryClient.setQueryData(learningKeys.attempt(attempt.id), attempt);
      void queryClient.invalidateQueries({ queryKey: learningKeys.enrollment(e.id) });
      navigate(`attempts/${attempt.id}`);
    },
    onError: (err) =>
      toast.error(
        err instanceof ApiError ? err.message : 'Could not start the test. Please try again.',
      ),
  });
  const practice = e.course.moduleType === 'PRACTICE_TEST';
  const homework = !!e.homework;
  const written = homework || e.course.moduleType === 'DESCRIPTIVE_EXAM';
  const proctored = test.proctored;
  const noun = homework ? 'homework' : proctored ? 'exam' : 'test';
  return (
    <Card className="space-y-3 p-4">
      <div className="flex items-center gap-2">
        <ClipboardCheck size={18} className="text-brand" aria-hidden="true" />
        <h2 className="text-lg font-semibold text-fg">
          {homework ? 'Homework' : practice ? 'Practice test' : proctored ? 'Proctored exam' : written ? 'Written exam' : 'Test'}
        </h2>
      </div>
      {proctored && (
        <p className="flex items-start gap-2 text-sm text-fg-secondary">
          <ShieldCheck size={16} className="mt-0.5 shrink-0 text-brand" aria-hidden="true" />
          Runs in full screen on a desktop or laptop. Some actions are recorded.
        </p>
      )}
      {homework && <p className="line-clamp-4 whitespace-pre-wrap text-sm text-fg">{e.homework!.instructions}</p>}
      {written && <p className="text-sm text-fg-secondary">Your answers are graded by a person, so your result appears once they have graded it.</p>}
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
        {!homework && (
          <>
            <dt className="text-fg-secondary">Questions</dt>
            <dd className="text-fg">{test.questionCount}</dd>
          </>
        )}
        <dt className="text-fg-secondary">Pass mark</dt>
        <dd className="text-fg">{test.passingScore}%</dd>
        <dt className="text-fg-secondary">Time limit</dt>
        <dd className="text-fg">
          {test.timeLimitMinutes ? `${test.timeLimitMinutes} minutes` : 'None'}
        </dd>
        <dt className="text-fg-secondary">Attempts</dt>
        <dd className="text-fg">{attemptsText(test.attemptsUsed, test.allowedAttempts)}</dd>
      </dl>
      {test.openAttemptId ? (
        <Button variant="primary" onClick={() => navigate(proctored ? 'check' : `attempts/${test.openAttemptId}`)}>
          <Play size={14} aria-hidden="true" /> Continue the {noun}
        </Button>
      ) : test.lockedReason ? (
        <p className="flex items-start gap-2 rounded-md bg-surface-subtle p-3 text-sm text-fg-secondary">
          <Lock size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
          {test.lockedReason}
        </p>
      ) : (
        <Button variant="primary" disabled={start.isPending} onClick={() => (proctored ? navigate('check') : start.mutate())}>
          <Play size={14} aria-hidden="true" />{' '}
          {test.attemptsUsed > 0 ? 'Try again' : `Start the ${noun}`}
        </Button>
      )}
      {e.attempts.length > 0 && (
        <ul
          aria-label="Your attempts"
          className="divide-y divide-border-subtle rounded-md border border-border-subtle text-sm"
        >
          {e.attempts.map((a) => (
            <li key={a.id}>
              <Link
                to={`attempts/${a.id}`}
                className="flex items-center gap-3 px-3 py-2 hover:bg-surface-hover"
              >
                <span className="flex-1 text-fg">
                  Attempt {a.attemptNumber}
                  <span className="block text-xs text-fg-secondary">
                    {dateTime.format(new Date(a.startedAt))}
                  </span>
                </span>
                <AttemptStatus a={a} />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** An attempt's status in the list: learners see the status only for held attempts (Q7.5). */
export function AttemptStatus({ a }: { a: LearnerAttemptSummary }) {
  switch (a.status) {
    case 'IN_PROGRESS':
      return <Pill tone="brand">In progress</Pill>;
    case 'NEEDS_REVIEW':
      return <Pill tone="floating">Under review</Pill>;
    case 'GRADING':
      return <Pill tone="floating">Waiting to be graded</Pill>;
    case 'VOIDED':
      return <Pill tone="review">{a.givenBack ? 'Voided, given back' : 'Voided'}</Pill>;
    default:
      return (
        <>
          {a.score != null && <span className="text-fg">{a.score}%</span>}
          <Pill tone={a.passed ? 'dedicated' : 'review'}>{a.passed ? 'Passed' : a.resultNote === 'Returned' ? 'Returned for changes' : 'Not passed'}</Pill>
        </>
      );
  }
}

/**
 * Course player (spec 5.4): the files with their progress, then the test once the main files are done.
 * Flashcards courses show the deck after the files; Guided Learning courses show their steps (Part 3);
 * SCORM courses show the package player (ADR-026).
 */
export function CoursePlayerPage() {
  const { enrollmentId = '' } = useParams();
  const query = useQuery({
    queryKey: learningKeys.enrollment(enrollmentId),
    queryFn: ({ signal }) => learningApi.enrollment(enrollmentId, signal),
  });
  const [openId, setOpenId] = useState<string | null>(null);

  if (query.isPending)
    return <div role="status" aria-label="Loading the course" className="skeleton h-96" />;
  if (query.isError) {
    return (
      <Card>
        <StateMessage
          role="alert"
          icon={TriangleAlert}
          title="Could not open this course"
          body={query.error.message}
          action={<Link to="/my-learning">Back to My Learning</Link>}
        />
      </Card>
    );
  }
  return <CourseView e={query.data} openId={openId} setOpenId={setOpenId} />;
}

function CourseView({
  e,
  openId,
  setOpenId,
}: {
  e: LearnerEnrollment;
  openId: string | null;
  setOpenId: (id: string) => void;
}) {
  const session = useFlashcardSession(e);
  const firstOpen =
    e.contentItems.find((i) => i.role === 'PRIMARY' && i.percent < i.requiredPct) ??
    e.contentItems[0] ??
    null;
  const active = e.contentItems.find((i) => i.assetId === openId) ?? firstOpen;

  return (
    <div className="space-y-4">
      <Link
        to="/my-learning"
        className="inline-flex items-center gap-1 text-sm text-brand hover:underline"
      >
        <ArrowLeft size={14} aria-hidden="true" /> My Learning
      </Link>
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-semibold text-fg">{e.course.title}</h1>
        <Pill
          tone={e.status === 'PASSED' ? 'dedicated' : e.status === 'FAILED' ? 'review' : 'brand'}
        >
          {humanize(e.status)}
        </Pill>
        <span className="text-sm text-fg-secondary">{e.progressPct}% done</span>
      </header>
      {e.course.description && (
        <p className="max-w-3xl text-sm text-fg-secondary">{e.course.description}</p>
      )}
      {e.steps ? (
        <GuidedPlayer e={e} />
      ) : e.scorm ? (
        <ScormPlayer e={e} />
      ) : (
        <div className="grid gap-4 lg:grid-cols-[18rem_1fr]">
          <div className="space-y-4">
            {e.contentItems.length > 0 && (
              <Card className="p-2">
                <h2 className="px-3 py-2 text-sm font-semibold text-fg">Content</h2>
                <ul aria-label="Course files" className="space-y-1">
                  {e.contentItems.map((i) => (
                    <ItemRow
                      key={i.assetId}
                      item={i}
                      active={i.assetId === active?.assetId}
                      onOpen={() => setOpenId(i.assetId)}
                    />
                  ))}
                </ul>
              </Card>
            )}
            {e.test && <TestCard e={e} />}
            {e.flashcards && (
              <FlashcardsCard e={e} onStart={session.start} starting={session.starting} />
            )}
          </div>
          <Card className="min-h-72 p-4">
            {session.cards ? (
              <FlashcardSession
                key={session.cards.map((c) => c.key).join()}
                e={e}
                cards={session.cards}
                onClose={session.close}
              />
            ) : active ? (
              <Viewer enrollmentId={e.id} item={active} />
            ) : (
              <StateMessage
                icon={ClipboardCheck}
                title="No files to read"
                body={
                  e.flashcards
                    ? 'Start a flashcard session when you are ready.'
                    : 'This course is only a test. Start it when you are ready.'
                }
              />
            )}
          </Card>
        </div>
      )}
    </div>
  );
}

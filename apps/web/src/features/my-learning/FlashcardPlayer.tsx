import type {
  FlashcardAnswer,
  LearnerEnrollment,
  LearnerFlashcard,
  LearnerFlashcardSummary,
} from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleCheck, Layers, Lightbulb, Lock, Play, RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { toast } from '@/components/ui/Toast';
import { assetFileUrl, ensureFileSession } from '@/features/content-studio/viewer/fileSession';
import { ApiError } from '@/lib/apiClient';
import { learningApi, learningKeys } from './learningApi';

const errorText = (err: unknown) =>
  err instanceof ApiError ? err.message : 'Something went wrong. Please try again.';

/** "12 of 20 cards learned (16 needed)" (spec Part 3 section 4.2). */
export const learnedText = (s: Pick<LearnerFlashcardSummary, 'learned' | 'total' | 'needed'>) =>
  `${s.learned} of ${s.total} cards learned (${s.needed} needed)`;

/** The deck's progress and the button that starts a session. */
export function FlashcardsCard({
  e,
  onStart,
  starting,
}: {
  e: LearnerEnrollment;
  onStart: () => void;
  starting: boolean;
}) {
  const s = e.flashcards!;
  return (
    <Card className="space-y-3 p-4">
      <div className="flex items-center gap-2">
        <Layers size={18} className="text-brand" aria-hidden="true" />
        <h2 className="text-lg font-semibold text-fg">Flashcards</h2>
      </div>
      <p className="text-sm text-fg">{learnedText(s)}</p>
      <div
        role="progressbar"
        aria-label="Cards learned"
        aria-valuemin={0}
        aria-valuemax={s.needed}
        aria-valuenow={Math.min(s.learned, s.needed)}
        className="h-2 overflow-hidden rounded-full bg-surface-subtle"
      >
        <div
          className="h-full bg-brand"
          style={{ width: `${s.needed ? Math.min(100, (s.learned / s.needed) * 100) : 0}%` }}
        />
      </div>
      {s.lockedReason ? (
        <p className="flex items-start gap-2 rounded-md bg-surface-subtle p-3 text-sm text-fg-secondary">
          <Lock size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
          {s.lockedReason}
        </p>
      ) : e.status === 'PASSED' ? (
        // The course is done, so there is nothing to continue; the deck stays open for practice.
        <div className="space-y-2">
          <p className="flex items-center gap-2 text-sm font-medium text-fg">
            <CircleCheck size={16} className="text-brand" aria-hidden="true" /> Course passed. All the cards needed are learned.
          </p>
          <Button variant="secondary" disabled={starting} onClick={onStart}>
            <RotateCcw size={14} aria-hidden="true" /> Practice again
          </Button>
        </div>
      ) : (
        <Button variant="primary" disabled={starting} onClick={onStart}>
          <Play size={14} aria-hidden="true" />{' '}
          {s.learned > 0 || e.status !== 'NOT_STARTED' ? 'Continue' : 'Start session'}
        </Button>
      )}
      <p className="text-xs text-fg-secondary">
        Up to {s.cardsPerSession} cards a session. Two “Knew it” in a row and a card is learned.
      </p>
    </Card>
  );
}

function CardImage({ assetId }: { assetId: string }) {
  const cookie = useQuery({
    queryKey: ['file-session'],
    queryFn: async () => {
      await ensureFileSession();
      return true;
    },
    staleTime: 30 * 60 * 1000,
  });
  if (!cookie.data) return null;
  return (
    <img
      src={assetFileUrl(assetId)}
      alt=""
      className="mx-auto max-h-48 rounded-md object-contain"
    />
  );
}

/**
 * One flashcard session: the front first, Show answer (Space) flips it, then Knew it (1) or Not yet (2).
 * A "Not yet" card comes back once more at the end of the session. Each answer is saved at once.
 */
export function FlashcardSession({
  e,
  cards,
  onClose,
}: {
  e: LearnerEnrollment;
  cards: LearnerFlashcard[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [queue, setQueue] = useState(cards);
  const [index, setIndex] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const [hint, setHint] = useState(false);
  const [tally, setTally] = useState({ knew: 0, notYet: 0 });
  const [summary, setSummary] = useState<LearnerFlashcardSummary>(e.flashcards!);
  const repeated = useRef(new Set<string>());
  const box = useRef<HTMLDivElement>(null);
  const card = queue[index];

  useEffect(() => box.current?.focus(), [index]);

  const answer = useMutation({
    mutationFn: (a: FlashcardAnswer) => learningApi.flashcardAnswer(e.id, card!.key, a),
    onSuccess: (result, a) => {
      setSummary(result.summary);
      setTally((t) => (a === 'KNEW' ? { ...t, knew: t.knew + 1 } : { ...t, notYet: t.notYet + 1 }));
      if (a === 'NOT_YET' && !repeated.current.has(card!.key)) {
        repeated.current.add(card!.key);
        setQueue((q) => [...q, card!]);
      }
      setIndex((i) => i + 1);
      setFlipped(false);
      setHint(false);
      if (result.completed) toast.success('Course complete. Well done!');
      queryClient.setQueryData<LearnerEnrollment>(learningKeys.enrollment(e.id), (old) =>
        old
          ? {
              ...old,
              status: result.status,
              progressPct: result.progressPct,
              flashcards: result.summary,
            }
          : old,
      );
      if (result.completed)
        void queryClient.invalidateQueries({ queryKey: learningKeys.assignments });
    },
    onError: (err) => toast.error(errorText(err)),
  });

  const onKey = (ev: KeyboardEvent<HTMLDivElement>) => {
    if (!card || answer.isPending || ev.target !== ev.currentTarget) return;
    if (!flipped && (ev.key === ' ' || ev.key === 'Enter')) {
      ev.preventDefault();
      setFlipped(true);
    } else if (flipped && ev.key === '1') answer.mutate('KNEW');
    else if (flipped && ev.key === '2') answer.mutate('NOT_YET');
  };

  if (!card) {
    return (
      <div className="space-y-3 text-center" role="status">
        <h2 className="text-lg font-semibold text-fg">Session done</h2>
        <p className="text-sm text-fg">
          Knew it: {tally.knew} · Not yet: {tally.notYet}
        </p>
        <p className="text-sm text-fg-secondary">{learnedText(summary)}</p>
        <Button variant="primary" onClick={onClose}>
          Close
        </Button>
      </div>
    );
  }

  return (
    <div
      ref={box}
      tabIndex={0}
      onKeyDown={onKey}
      aria-label={`Card ${index + 1} of ${queue.length}. Press Space to show the answer, then 1 for Knew it or 2 for Not yet.`}
      className="space-y-4 rounded-md p-2 outline-none focus-visible:ring-2 focus-visible:ring-brand"
    >
      <div className="flex items-center justify-between text-sm text-fg-secondary">
        <span>
          Card {index + 1} of {queue.length}
        </span>
        <span>{learnedText(summary)}</span>
      </div>
      <div className="min-h-48 space-y-3 rounded-lg border border-border-subtle bg-surface p-6 text-center">
        {card.imageAssetId && <CardImage assetId={card.imageAssetId} />}
        <p className="whitespace-pre-wrap text-xl font-semibold text-fg">{card.front}</p>
        {flipped ? (
          <p
            className="whitespace-pre-wrap border-t border-border-subtle pt-3 text-base text-fg"
            aria-live="polite"
          >
            {card.back}
          </p>
        ) : (
          hint &&
          card.hint && (
            <p className="text-sm text-fg-secondary" aria-live="polite">
              Hint: {card.hint}
            </p>
          )
        )}
      </div>
      <div className="flex flex-wrap justify-center gap-2">
        {!flipped ? (
          <>
            {card.hint && !hint && (
              <Button onClick={() => setHint(true)}>
                <Lightbulb size={14} aria-hidden="true" /> Show hint
              </Button>
            )}
            <Button variant="primary" onClick={() => setFlipped(true)}>
              Show answer
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="primary"
              disabled={answer.isPending}
              onClick={() => answer.mutate('KNEW')}
            >
              Knew it (1)
            </Button>
            <Button disabled={answer.isPending} onClick={() => answer.mutate('NOT_YET')}>
              Not yet (2)
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

/** Starts a session and shows it; the caller decides where. */
export function useFlashcardSession(e: LearnerEnrollment) {
  const [cards, setCards] = useState<LearnerFlashcard[] | null>(null);
  const start = useMutation({
    mutationFn: () => learningApi.flashcardSession(e.id),
    onSuccess: (r) => setCards(r.cards),
    onError: (err) => toast.error(errorText(err)),
  });
  return {
    cards,
    start: () => start.mutate(),
    starting: start.isPending,
    close: () => setCards(null),
  };
}

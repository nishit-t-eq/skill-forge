import {
  SCORM_VERSION_LABELS,
  type LearnerEnrollment,
  type ScormCommitInput,
  type ScormFrameMessage,
  type ScormLaunch,
} from '@skillforge/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CircleCheck, Lock, MonitorPlay, Play, RotateCcw, TriangleAlert, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Pill } from '@/components/ui/Pill';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { formatDuration } from '@/lib/formatters';
import { attemptsText } from './attemptsText';
import { learningApi, learningKeys } from './learningApi';

/** True when `source` is the package frame or a frame inside it (packages often nest their pages). */
function fromFrame(source: MessageEventSource | null, frame: Window | null | undefined): boolean {
  if (!frame || !source) return false;
  let w = source as Window;
  for (let i = 0; i < 10; i++) {
    if (w === frame) return true;
    // Reading `parent` is allowed across origins.
    const up = w.parent;
    if (!up || up === w) return false;
    w = up;
  }
  return false;
}

/**
 * The sandboxed package frame (ADR-026). The frame has an opaque origin, no cookies and no access to
 * this page; its SCORM API object posts what the package reports here, and only messages from this
 * frame (origin "null") with this launch's session id are accepted.
 */
export function ScormFrame({
  launch,
  title,
  onMessage,
}: {
  launch: ScormLaunch;
  title: string;
  onMessage: (message: ScormFrameMessage) => void;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  const handler = useRef(onMessage);
  handler.current = onMessage;

  useEffect(() => {
    const listen = (ev: MessageEvent) => {
      if (ev.origin !== 'null' || !fromFrame(ev.source, ref.current?.contentWindow)) return;
      const d = ev.data as Partial<ScormFrameMessage> | null;
      if (!d || d.sf !== 'scorm' || d.sessionId !== launch.sessionId) return;
      if (typeof d.values !== 'object' || d.values === null) return;
      if (!['initialize', 'commit', 'terminate', 'unload'].includes(d.kind ?? '')) return;
      handler.current(d as ScormFrameMessage);
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, [launch.sessionId]);

  return (
    <iframe
      ref={ref}
      title={title}
      src={launch.launchUrl}
      // No allow-same-origin: package scripts get an opaque origin and cannot read this page or its cookies.
      sandbox="allow-scripts allow-forms"
      referrerPolicy="no-referrer"
      className="h-[70vh] min-h-96 w-full rounded-md border border-border-subtle bg-white"
    />
  );
}

type SaveState = 'idle' | 'saving' | 'saved' | 'error' | 'closed' | 'held';

/**
 * Keeps the server in step with the package: one request at a time, always the newest values
 * (each message carries every value), and a last save when the page or player closes.
 */
function useScormSaver(e: LearnerEnrollment, launch: ScormLaunch | null) {
  const queryClient = useQueryClient();
  const [state, setState] = useState<SaveState>('idle');
  const busy = useRef(false);
  const next = useRef<ScormCommitInput | null>(null);
  const last = useRef<ScormCommitInput | null>(null);
  const finished = useRef(false);

  const saving = launch?.mode === 'normal' && launch.attemptId ? launch : null;

  const pump = async () => {
    if (!saving || busy.current || !next.current) return;
    // Nothing more to send once the attempt is closed (passed, failed or held for review).
    if (finished.current) {
      next.current = null;
      return;
    }
    const input = next.current;
    next.current = null;
    busy.current = true;
    setState('saving');
    try {
      const r = await learningApi.scormCommit(saving.attemptId!, input);
      // A pass faster than the company minimum time waits for a reviewer (ADR-029).
      // Once held, later messages (the package's own finish) must not replace the "being checked" message.
      setState((prev) => (r.held || prev === 'held' ? 'held' : r.attemptClosed ? 'closed' : 'saved'));
      if (r.attemptClosed) finished.current = true;
      if (r.completed) toast.success('Course complete. Well done!');
      if (input.kind !== 'commit' || r.completed || r.attemptClosed)
        void queryClient.invalidateQueries({ queryKey: learningKeys.enrollment(e.id) });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'ATTEMPT_CLOSED') {
        finished.current = true;
        setState((prev) => (prev === 'held' ? 'held' : 'closed'));
      } else setState('error');
    } finally {
      busy.current = false;
      if (next.current) void pump();
    }
  };

  const onMessage = (m: ScormFrameMessage) => {
    if (!saving || finished.current || m.kind === 'initialize') return;
    const input: ScormCommitInput = { sessionId: m.sessionId, kind: m.kind, values: m.values };
    last.current = input;
    next.current = input;
    void pump();
  };

  // Last save when the browser page closes or the player is left: the frame's own unload message
  // may not arrive once this page is going away.
  useEffect(() => {
    if (!saving) return;
    const flush = () => {
      const l = last.current;
      if (!l || finished.current || l.kind === 'terminate') return;
      finished.current = true;
      void learningApi.scormCommit(saving.attemptId!, { ...l, kind: 'unload' }, true).catch(() => undefined);
    };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
      void queryClient.invalidateQueries({ queryKey: learningKeys.enrollment(e.id) });
    };
  }, [saving, e.id, queryClient]);

  return { state, onMessage };
}

const ACTION_LABEL = { start: 'Start', resume: 'Resume', review: 'Review' } as const;

const SAVE_TEXT: Record<SaveState, string> = {
  idle: '',
  saving: 'Saving…',
  saved: 'Progress saved',
  error: 'Could not save your progress. It will be tried again with your next step.',
  closed: 'This attempt is finished.',
  held: 'Your result is being checked. You will see it on this page once your manager has confirmed it.',
};

/** SCORM course on the learner's course page (ADR-026): launch card, then the package. */
export function ScormPlayer({ e }: { e: LearnerEnrollment }) {
  const info = e.scorm!;
  const [launch, setLaunch] = useState<ScormLaunch | null>(null);
  const saver = useScormSaver(e, launch);
  const open = useMutation({
    mutationFn: () => learningApi.scormLaunch(e.id),
    onSuccess: setLaunch,
    onError: (err) =>
      toast.error(err instanceof ApiError ? err.message : 'Could not open the course. Please try again.'),
  });

  if (launch) {
    return (
      <Card className="space-y-3 p-4">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="flex-1 text-lg font-semibold text-fg">{info.title}</h2>
          {launch.mode === 'review' && <Pill tone="neutral">Review: nothing is saved</Pill>}
          <span role="status" className="text-sm text-fg-secondary">
            {SAVE_TEXT[saver.state]}
          </span>
          <Button onClick={() => setLaunch(null)}>
            <X size={14} aria-hidden="true" /> Close
          </Button>
        </div>
        <ScormFrame launch={launch} title={info.title} onMessage={saver.onMessage} />
      </Card>
    );
  }

  const last = info.last;
  return (
    <Card className="space-y-3 p-4">
      <div className="flex items-center gap-2">
        <MonitorPlay size={18} className="text-brand" aria-hidden="true" />
        <h2 className="text-lg font-semibold text-fg">{info.title}</h2>
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
        <dt className="text-fg-secondary">Format</dt>
        <dd className="text-fg">{SCORM_VERSION_LABELS[info.version]}</dd>
        {info.passingScore != null && (
          <>
            <dt className="text-fg-secondary">Pass mark</dt>
            <dd className="text-fg">{info.passingScore}%</dd>
          </>
        )}
        <dt className="text-fg-secondary">Attempts</dt>
        <dd className="text-fg">{attemptsText(info.attemptsUsed, info.allowedAttempts)}</dd>
        {last && (
          <>
            <dt className="text-fg-secondary">Last result</dt>
            <dd className="text-fg">
              {info.underReview
                ? 'Being checked'
                : last.success === 'passed'
                ? 'Passed'
                : last.success === 'failed'
                  ? 'Not passed'
                  : last.completion === 'completed'
                    ? 'Completed'
                    : 'In progress'}
              {last.scorePct != null && `, ${last.scorePct}%`}
            </dd>
            <dt className="text-fg-secondary">Time spent</dt>
            <dd className="text-fg">{formatDuration(last.totalSeconds)}</dd>
          </>
        )}
      </dl>
      {info.action ? (
        <Button variant="primary" disabled={open.isPending} onClick={() => open.mutate()}>
          {info.action === 'review' ? (
            <RotateCcw size={14} aria-hidden="true" />
          ) : (
            <Play size={14} aria-hidden="true" />
          )}{' '}
          {ACTION_LABEL[info.action]}
        </Button>
      ) : null}
      {info.lockedReason && (
        <p className="flex items-start gap-2 rounded-md bg-surface-subtle p-3 text-sm text-fg-secondary">
          {e.status === 'PASSED' ? (
            <CircleCheck size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
          ) : info.action ? (
            <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
          ) : (
            <Lock size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
          )}
          {info.lockedReason}
        </p>
      )}
      <p className="text-xs text-fg-secondary">
        The course opens in a protected frame on this page. Your progress is saved as you go; use a
        desktop or laptop browser for the best results.
      </p>
    </Card>
  );
}

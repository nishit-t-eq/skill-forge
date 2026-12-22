import { EXAM_MOVED_MESSAGE } from '@skillforge/shared';
import { useMutation } from '@tanstack/react-query';
import { ArrowRightLeft, MonitorCheck } from 'lucide-react';
import { useState } from 'react';
import { DangerConfirmModal } from '@/components/DangerConfirmModal';
import { Button } from '@/components/ui/Button';
import { ApiError } from '@/lib/apiClient';
import { learningApi } from '../learningApi';
import { enterFullscreen, rememberSessionId } from './examSession';

/**
 * "Continue here" (ADR-029, TD-53): the exam is open in another browser or tab, so this one was refused.
 * The button asks once, then moves the exam to this tab at once instead of a 45-second wait. The other
 * window stops, and the move is recorded on the attempt.
 */
export function ContinueHere({ attemptId, sessionId, onMoved }: { attemptId: string; sessionId: string; onMoved: () => void | Promise<void> }) {
  const [asking, setAsking] = useState(false);
  const takeOver = useMutation({
    mutationFn: async () => {
      await learningApi.takeOver(attemptId, sessionId);
      rememberSessionId(attemptId, sessionId);
      await onMoved();
    },
    onSuccess: () => setAsking(false),
  });
  const error = takeOver.error ? (takeOver.error instanceof ApiError ? takeOver.error.message : 'Could not move the exam. Please try again.') : null;

  return (
    <div className="space-y-3">
      <p className="text-sm text-fg">
        If you closed the other window or want to switch to this one, continue here. The other window stops at once. Otherwise, close this one and go back to the other.
      </p>
      <Button
        variant="primary"
        onClick={() => {
          takeOver.reset();
          setAsking(true);
        }}
      >
        <ArrowRightLeft size={14} aria-hidden="true" /> Continue here
      </Button>
      <DangerConfirmModal
        open={asking}
        title="Continue the exam in this browser?"
        impact="The other window will close."
        warning="This is recorded."
        confirmLabel="Continue here"
        pending={takeOver.isPending}
        error={error}
        onConfirm={() => {
          // Full screen must be asked for straight after the click.
          void enterFullscreen();
          takeOver.mutate();
        }}
        onCancel={() => setAsking(false)}
      />
    </div>
  );
}

/** Shown in the window that lost the exam to "Continue here": calm, full screen, and nothing more is sent. */
export function ExamMovedScreen() {
  return (
    <div role="alert" className="fixed inset-0 z-[60] flex items-center justify-center bg-surface p-6">
      <div className="max-w-md space-y-3 text-center">
        <MonitorCheck size={40} className="mx-auto text-brand" aria-hidden="true" />
        <h1 className="text-2xl font-semibold text-fg">The exam moved</h1>
        <p className="text-base text-fg">{EXAM_MOVED_MESSAGE}</p>
      </div>
    </div>
  );
}

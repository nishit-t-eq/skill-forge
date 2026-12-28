import type { WeeklyMatrixResponse, WorkMissing } from '@skillforge/shared';
import { CircleHelp } from 'lucide-react';

export const WORK_MISSING_TEXT: Record<WorkMissing, string> = {
  NOT_SYNCED: 'Work not loaded for this week',
  NOT_IN_TRACKER: 'Not in the resource tracker',
};

/** Shown with a person-week whose project work is unknown, so its free hours do not read as bench time. */
export function WorkMissingNote({ reason }: { reason?: WorkMissing }) {
  if (!reason) return null;
  return (
    <span
      data-variant="work-missing"
      title="Project work is not known here, so the bench hours are an upper limit."
      className="mt-1 flex items-start gap-1 rounded-sm bg-pill-review-bg px-1.5 py-0.5 text-xs font-medium text-pill-review-fg"
    >
      <CircleHelp size={12} aria-hidden="true" className="mt-0.5 shrink-0" />
      <span>
        {WORK_MISSING_TEXT[reason]}
        <span className="sr-only">. The bench hours are an upper limit.</span>
      </span>
    </span>
  );
}

/** Says when project work and leave are not coming from the resource tracker, or are old. */
export function WorkDataBanner({ trackerSyncOn, trackerData }: Pick<WeeklyMatrixResponse, 'trackerSyncOn' | 'trackerData'>) {
  if (trackerSyncOn && !trackerData?.stale) return null;
  return (
    <p role="status" className="rounded-md bg-pill-review-bg px-3 py-2 text-sm text-pill-review-fg">
      {trackerSyncOn ? (
        <>
          Project bookings and leave were last read from the resource tracker{' '}
          {trackerData?.asOf ? `on ${new Date(trackerData.asOf).toLocaleString()}` : 'a while ago'}. The tracker may be unreachable, so recent changes may be missing.
        </>
      ) : (
        <>
          Project work may be incomplete: the resource tracker is not connected, so only project hours already saved in SkillForge are shown. People may have less bench
          time than it looks.
        </>
      )}
    </p>
  );
}

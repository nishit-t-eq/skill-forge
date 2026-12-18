import { progressKindFor, type LearnerContentItem, type LearnerEnrollment, type ProgressReport, type ProgressResult } from '@skillforge/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { ViewerProgress } from '@/features/content-studio/viewer/AssetViewer';
import { learningApi, learningKeys } from './learningApi';

/** How often the player reports what is on screen (spec 5.5 point 7). */
export const REPORT_EVERY_MS = 15_000;

/**
 * Reports viewing of one file to the server, which decides the credit. The first report only
 * starts the server's clock, so it is sent as soon as the file opens. Nothing is sent while the tab
 * is hidden, and a video reports only the span it actually played.
 */
export function useProgressReporter(
  enrollmentId: string,
  item: LearnerContentItem | null,
  onResult?: (r: ProgressResult) => void,
  /** Set for the file of a Guided Learning step. */
  stepKey?: string,
): ViewerProgress {
  const queryClient = useQueryClient();
  const page = useRef(1);
  const video = useRef<HTMLVideoElement | null>(null);
  const videoFrom = useRef(0);
  const reachedEnd = useRef(false);
  const resultRef = useRef(onResult);
  resultRef.current = onResult;

  const kind = item ? progressKindFor(item.kind) : null;
  const assetId = item?.assetId ?? null;

  const send = useCallback(
    async (opening = false) => {
      if (!assetId || !kind) return;
      let report: ProgressReport;
      if (kind === 'PDF') report = { kind, assetId, stepKey, page: page.current };
      else if (kind === 'VIDEO') {
        const now = video.current?.currentTime ?? 0;
        const from = opening || !video.current || video.current.paused ? now : videoFrom.current;
        report = { kind, assetId, stepKey, from, to: now };
        videoFrom.current = now;
      } else report = { kind, assetId, stepKey, reachedEnd: reachedEnd.current };
      try {
        const result = await learningApi.report(enrollmentId, report);
        queryClient.setQueryData<LearnerEnrollment>(learningKeys.enrollment(enrollmentId), (old) =>
          old
            ? {
                ...old,
                status: result.status,
                progressPct: result.progressPct,
                contentItems: old.contentItems.map((i) => (i.assetId === result.item.assetId ? result.item : i)),
              }
            : old,
        );
        if (result.testUnlocked || result.status !== 'IN_PROGRESS') {
          void queryClient.invalidateQueries({ queryKey: learningKeys.enrollment(enrollmentId) });
        }
        resultRef.current?.(result);
      } catch {
        // A missed report only delays credit; the next one carries on.
      }
    },
    [assetId, kind, enrollmentId, queryClient, stepKey],
  );

  useEffect(() => {
    if (!assetId) return;
    page.current = 1;
    reachedEnd.current = false;
    void send(true);
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void send();
    }, REPORT_EVERY_MS);
    return () => {
      clearInterval(timer);
      void send();
    };
  }, [assetId, send]);

  return useMemo<ViewerProgress>(
    () => ({
      onPage: (p) => {
        page.current = p;
      },
      onVideo: (el) => {
        video.current = el;
        if (el) {
          // Moving the playhead starts a new span: a jump is never reported as watched.
          el.onseeked = () => {
            videoFrom.current = el.currentTime;
          };
          el.onplay = () => {
            videoFrom.current = el.currentTime;
          };
        }
      },
      onReachedEnd: () => {
        if (reachedEnd.current) return;
        reachedEnd.current = true;
        void send();
      },
    }),
    [send],
  );
}

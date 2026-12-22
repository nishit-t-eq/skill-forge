import { HEARTBEAT_SECONDS, type ClientIntegrityEventInput } from '@skillforge/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '@/lib/apiClient';
import { learningApi } from '../learningApi';
import { EventQueue } from './eventQueue';
import { answerSessionQuestions, enterFullscreen, forgetMovedSessionId, leaveFullscreen, fullscreenSupported, fullscreenWasUnavailable, isFullscreen } from './examSession';

/** Seconds between event batches. */
const FLUSH_SECONDS = 10;
/** A resize this soon after entering or leaving full screen is that change, not a new one. */
const FULLSCREEN_SETTLE_MS = 1500;
/** Growth of the gap between the window and the page that suggests docked developer tools. */
const DEVTOOLS_GAP_PX = 200;

/** Shortcuts blocked during a proctored exam (spec 4.2), besides copy, cut and paste themselves. */
export function blockedShortcut(e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>): string | null {
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (key === 'F12') return 'F12';
  const mod = e.ctrlKey || e.metaKey;
  if (!mod) return null;
  const name = e.metaKey && !e.ctrlKey ? 'Cmd' : 'Ctrl';
  if ((e.shiftKey || e.altKey) && ['i', 'j', 'c'].includes(key)) return `${name}+${e.shiftKey ? 'Shift' : 'Alt'}+${key.toUpperCase()}`;
  if (!e.shiftKey && ['a', 'p', 's', 'u'].includes(key)) return `${name}+${key.toUpperCase()}`;
  return null;
}

const nowIso = () => new Date().toISOString();
const inAnswerBox = (t: EventTarget | null) => t instanceof HTMLElement && !!t.closest('input[type="text"], textarea, [contenteditable="true"]');
const questionKeyOf = (t: EventTarget | null) => (t instanceof HTMLElement ? (t.closest<HTMLElement>('[data-question-key]')?.dataset.questionKey ?? undefined) : undefined);

export interface Proctoring {
  /** The exam is open in another tab or window: this page must stop. */
  blocked: boolean;
  block: () => void;
  /** "Continue here" moved the exam to this tab: it runs again (ADR-029). */
  unblock: () => void;
  /** The exam was moved to another browser with "Continue here" (ADR-029): this page stops for good. */
  moved: boolean;
  markMoved: () => void;
  /** Full screen was left during the exam (recorded). */
  fullscreenLost: boolean;
  /** The page is not in full screen yet (after a reload), so it asks to enter it. */
  fullscreenNeeded: boolean;
  /** Full screen cannot be used in this browser; the exam continues without it. */
  fullscreenUnavailable: boolean;
  returnToFullscreen: () => Promise<void>;
  /** The latest message for screen readers and the notice line. */
  notice: string;
  record: (e: ClientIntegrityEventInput) => void;
  /** Sends what is recorded; call before submitting so the score sees every event. */
  flush: () => Promise<void>;
  /** Stops recording, e.g. while the page itself leaves full screen at the end. */
  stop: () => void;
  /** A link outside the exam was clicked: the page asks in a dialog before leaving. */
  leaveAsked: boolean;
  /** Follows the link that was clicked. */
  confirmLeave: () => void;
  /** Stays on the exam. */
  cancelLeave: () => void;
}

/**
 * Proctored mode of the exam runner (spec 4.2, ADR-024): blocks and records copy, paste, the context
 * menu, dragging and the listed shortcuts; records leaving the window, hiding the tab, leaving full
 * screen, window changes and going offline; sends events in batches; keeps the tab's hold on the exam
 * with a heartbeat every 15 seconds. The server decides what the events mean.
 */
export function useProctoring({
  attemptId,
  sessionId,
  active,
  onClosed,
}: {
  attemptId: string;
  sessionId: string | null;
  active: boolean;
  onClosed: () => void;
}): Proctoring {
  const [blocked, setBlocked] = useState(false);
  const [moved, setMoved] = useState(false);
  const [fullscreenLost, setFullscreenLost] = useState(false);
  const [fullscreenNeeded, setFullscreenNeeded] = useState(false);
  const [fullscreenUnavailable, setFullscreenUnavailable] = useState(() => fullscreenWasUnavailable(attemptId) || !fullscreenSupported());
  const [notice, setNotice] = useState('');
  const [leaveAsked, setLeaveAsked] = useState(false);
  /** The link the learner clicked, held while the leave dialog is open. */
  const leaveLink = useRef<HTMLElement | null>(null);
  /** Set for the one click that follows a confirmed link, so it goes through. */
  const leaving = useRef(false);
  const queueRef = useRef<EventQueue | null>(null);
  const stopped = useRef(false);
  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;

  const running = active && !!sessionId && !blocked && !moved;

  if (!queueRef.current && sessionId) queueRef.current = new EventQueue((events) => learningApi.events(attemptId, sessionId, events));

  const record = useCallback((e: ClientIntegrityEventInput) => {
    if (stopped.current || !queueRef.current) return;
    queueRef.current.push(e);
    if (queueRef.current.size >= 50) void queueRef.current.flush();
  }, []);

  const flush = useCallback(async () => {
    await queueRef.current?.flush();
  }, []);

  const block = useCallback(() => {
    stopped.current = true;
    setBlocked(true);
  }, []);

  const unblock = useCallback(() => {
    stopped.current = false;
    setBlocked(false);
  }, []);

  const markMoved = useCallback(() => {
    stopped.current = true;
    setMoved(true);
    // A reload of this window must not reuse the moved id; another tab's id stays.
    if (sessionId) forgetMovedSessionId(attemptId, sessionId);
    void leaveFullscreen();
  }, [attemptId, sessionId]);

  const stop = useCallback(() => {
    stopped.current = true;
  }, []);

  const returnToFullscreen = useCallback(async () => {
    const ok = await enterFullscreen();
    if (ok) {
      setFullscreenLost(false);
      setFullscreenNeeded(false);
      setNotice('');
    } else {
      setFullscreenUnavailable(true);
      setFullscreenNeeded(false);
      setFullscreenLost(false);
      setNotice('Full screen is not available in this browser. Stay on this exam page: leaving it is recorded.');
    }
  }, []);

  // Full screen after a reload: ask once, without recording anything.
  useEffect(() => {
    if (running && !fullscreenUnavailable && !isFullscreen()) setFullscreenNeeded(true);
    // Only when the exam starts running on this page, not each time the setting changes.
  }, [running]);

  // Heartbeat: keeps the lock; another live tab means this one is blocked.
  useEffect(() => {
    if (!running) return;
    let cancelled = false;
    const beat = async () => {
      try {
        await learningApi.heartbeat(attemptId, sessionId!, document.visibilityState === 'visible');
      } catch (err) {
        if (cancelled || !(err instanceof ApiError)) return;
        if (err.code === 'DUPLICATE_SESSION') block();
        else if (err.code === 'EXAM_MOVED') markMoved();
        else if (err.code === 'ATTEMPT_CLOSED' || err.status === 404) {
          stopped.current = true;
          onClosedRef.current();
        }
        // 503 and other problems: the exam goes on; the next heartbeat tries again.
      }
    };
    void beat();
    const timer = setInterval(() => void beat(), HEARTBEAT_SECONDS * 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [running, attemptId, sessionId, block, markMoved]);

  // Other tabs of this browser ask whether this session is live.
  useEffect(() => {
    if (!running) return;
    return answerSessionQuestions(attemptId, sessionId!);
  }, [running, attemptId, sessionId]);

  // Batches, and the last events when the page is closed.
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void queueRef.current?.flush(), FLUSH_SECONDS * 1000);
    const onLeave = () => queueRef.current?.flushOnLeave(attemptId, sessionId!);
    window.addEventListener('pagehide', onLeave);
    return () => {
      clearInterval(timer);
      window.removeEventListener('pagehide', onLeave);
      void queueRef.current?.flush();
    };
  }, [running, attemptId, sessionId]);

  // Lockdown and the recorded browser events.
  useEffect(() => {
    if (!running) return;
    const say = (text: string) => setNotice(text);
    let awayFrom: { t: number; at: string } | null = null;
    let hiddenFrom: { t: number; at: string } | null = null;
    let fullscreenChangedAt = 0;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const baseline = { w: window.outerWidth - window.innerWidth, h: window.outerHeight - window.innerHeight, dpr: window.devicePixelRatio };
    let devtoolsFlagged = false;

    const onCopy = (e: ClipboardEvent) => {
      e.preventDefault();
      record({ type: 'COPY_DETECTED', at: nowIso(), kind: e.type === 'cut' ? 'CUT' : 'COPY' });
      say(`${e.type === 'cut' ? 'Cutting' : 'Copying'} is turned off during this exam. This has been recorded.`);
    };
    const onPaste = (e: ClipboardEvent) => {
      e.preventDefault();
      const chars = e.clipboardData?.getData('text')?.length ?? 0;
      const questionKey = questionKeyOf(e.target);
      record({ type: 'PASTE_DETECTED', at: nowIso(), chars, ...(questionKey ? { questionKey } : {}) });
      say('Pasting is turned off during this exam. This has been recorded.');
    };
    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      record({ type: 'BLOCKED_ACTION', at: nowIso(), action: 'CONTEXT_MENU' });
      say('The right-click menu is turned off during this exam. This has been recorded.');
    };
    const onDragStart = (e: DragEvent) => {
      e.preventDefault();
      record({ type: 'BLOCKED_ACTION', at: nowIso(), action: 'DRAG' });
      say('Dragging is turned off during this exam. This has been recorded.');
    };
    const onDrop = (e: DragEvent) => e.preventDefault();
    const onSelectStart = (e: Event) => {
      if (!inAnswerBox(e.target)) e.preventDefault();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const shortcut = blockedShortcut(e);
      if (!shortcut) return;
      e.preventDefault();
      e.stopPropagation();
      record({ type: 'BLOCKED_ACTION', at: nowIso(), action: 'SHORTCUT', key: shortcut });
      say(`${shortcut} is turned off during this exam. This has been recorded.`);
    };
    const onBlur = () => {
      if (!awayFrom) awayFrom = { t: Date.now(), at: nowIso() };
    };
    const onFocus = () => {
      if (!awayFrom) return;
      record({ type: 'FOCUS_LOST', at: awayFrom.at, durationMs: Math.max(0, Date.now() - awayFrom.t) });
      awayFrom = null;
      say('You left the exam window. This has been recorded.');
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        if (!hiddenFrom) hiddenFrom = { t: Date.now(), at: nowIso() };
      } else if (hiddenFrom) {
        record({ type: 'VISIBILITY_HIDDEN', at: hiddenFrom.at, durationMs: Math.max(0, Date.now() - hiddenFrom.t) });
        hiddenFrom = null;
        say('The exam tab was hidden. This has been recorded.');
      }
    };
    const onFullscreenChange = () => {
      fullscreenChangedAt = Date.now();
      if (isFullscreen()) {
        setFullscreenLost(false);
        setFullscreenNeeded(false);
        return;
      }
      if (stopped.current) return;
      record({ type: 'FULLSCREEN_EXIT', at: nowIso() });
      setFullscreenLost(true);
      say('Return to full screen to continue. This event has been recorded.');
    };
    const onResize = () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (Date.now() - fullscreenChangedAt < FULLSCREEN_SETTLE_MS || isFullscreen()) return;
        record({ type: 'SESSION_ENVIRONMENT_CHANGE', at: nowIso(), change: 'RESIZE', width: Math.round(window.innerWidth), height: Math.round(window.innerHeight) });
        // Developer tools docked in the window: the page shrinks while the window does not (a heuristic only).
        const widthDelta = window.outerWidth - window.innerWidth - baseline.w;
        const heightDelta = window.outerHeight - window.innerHeight - baseline.h;
        const suspect = window.outerWidth > 0 && window.devicePixelRatio === baseline.dpr && (widthDelta > DEVTOOLS_GAP_PX || heightDelta > DEVTOOLS_GAP_PX);
        if (suspect && !devtoolsFlagged) {
          devtoolsFlagged = true;
          record({ type: 'DEVTOOLS_SUSPECTED', at: nowIso(), widthDelta: Math.max(0, Math.round(widthDelta)), heightDelta: Math.max(0, Math.round(heightDelta)) });
        } else if (!suspect) devtoolsFlagged = false;
      }, 1000);
    };
    const onOffline = () => record({ type: 'SESSION_ENVIRONMENT_CHANGE', at: nowIso(), change: 'OFFLINE' });
    const onOnline = () => {
      record({ type: 'SESSION_ENVIRONMENT_CHANGE', at: nowIso(), change: 'ONLINE' });
      void queueRef.current?.flush();
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    // Links elsewhere in the app (the menu) ask before leaving the exam.
    const onClick = (e: MouseEvent) => {
      const link = e.target instanceof Element ? e.target.closest('a[href]') : null;
      if (!link || link.closest('[data-exam-root]') || leaving.current) return;
      e.preventDefault();
      e.stopPropagation();
      leaveLink.current = link as HTMLElement;
      setLeaveAsked(true);
    };

    const doc: [string, EventListener][] = [
      ['copy', onCopy as EventListener],
      ['cut', onCopy as EventListener],
      ['paste', onPaste as EventListener],
      ['contextmenu', onContextMenu as EventListener],
      ['dragstart', onDragStart as EventListener],
      ['drop', onDrop as EventListener],
      ['selectstart', onSelectStart],
      ['keydown', onKeyDown as EventListener],
      ['visibilitychange', onVisibility],
      ['fullscreenchange', onFullscreenChange],
      ['click', onClick as EventListener],
    ];
    const win: [string, EventListener][] = [
      ['blur', onBlur],
      ['focus', onFocus],
      ['resize', onResize],
      ['offline', onOffline],
      ['online', onOnline],
      ['beforeunload', onBeforeUnload as EventListener],
    ];
    for (const [type, fn] of doc) document.addEventListener(type, fn, true);
    for (const [type, fn] of win) window.addEventListener(type, fn);
    return () => {
      clearTimeout(resizeTimer);
      for (const [type, fn] of doc) document.removeEventListener(type, fn, true);
      for (const [type, fn] of win) window.removeEventListener(type, fn);
    };
  }, [running, record]);

  const cancelLeave = useCallback(() => {
    leaveLink.current = null;
    setLeaveAsked(false);
  }, []);
  const confirmLeave = useCallback(() => {
    const link = leaveLink.current;
    leaveLink.current = null;
    setLeaveAsked(false);
    if (!link) return;
    // Click the same link again and let it through, so it navigates the way it normally does.
    leaving.current = true;
    try {
      link.click();
    } finally {
      leaving.current = false;
    }
  }, []);

  return { blocked, block, unblock, moved, markMoved, fullscreenLost, fullscreenNeeded, fullscreenUnavailable, returnToFullscreen, notice, record, flush, stop, leaveAsked, confirmLeave, cancelLeave };
}

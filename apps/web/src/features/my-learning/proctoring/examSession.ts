import { isMobileUserAgent } from '@skillforge/shared';

/**
 * A proctored exam tab's session id (ADR-024). The server holds a lock per attempt for one session id at a
 * time, so a second tab or browser with another id is refused and recorded.
 *
 * The id is kept in localStorage per attempt, so closing the exam tab and opening it again continues
 * with the same id (the server lock would otherwise still be held for up to 45 seconds and the reopened
 * tab would count as a second tab). A tab that opens while another tab of the same browser is still
 * running the exam is told apart with a BroadcastChannel question: if a live tab answers, the new tab
 * makes a fresh id, and the server then refuses it.
 */

const STORE_PREFIX = 'sf-exam-session:';
const CHANNEL = 'sf-exam-session';
/** How long a new tab waits for a live tab to answer. */
const ANSWER_WAIT_MS = 300;

type Message = { type: 'who'; attemptId: string; sessionId: string; nonce: string } | { type: 'here'; nonce: string };

const storeKey = (attemptId: string) => `${STORE_PREFIX}${attemptId}`;
/** Ids this tab is using, kept across page changes inside the app (not across a reload). */
const inThisTab = new Map<string, string>();

export function newSessionId(): string {
  return crypto.randomUUID();
}

function readStored(attemptId: string): string | null {
  try {
    return localStorage.getItem(storeKey(attemptId));
  } catch {
    return null;
  }
}

/** Remembers the id this tab uses for the attempt. */
export function rememberSessionId(attemptId: string, sessionId: string): void {
  inThisTab.set(attemptId, sessionId);
  try {
    localStorage.setItem(storeKey(attemptId), sessionId);
  } catch {
    /* private mode: the tab keeps its id in memory only */
  }
}

/** Forgets the id once the attempt is over. */
export function forgetSessionId(attemptId: string): void {
  inThisTab.delete(attemptId);
  try {
    localStorage.removeItem(storeKey(attemptId));
  } catch {
    /* nothing stored */
  }
}

/**
 * Forgets an id the server moved away with "Continue here" (ADR-029): this tab drops it, and the stored
 * id goes only if it is still this one (a tab of this browser that took over has stored its own).
 */
export function forgetMovedSessionId(attemptId: string, sessionId: string): void {
  if (inThisTab.get(attemptId) === sessionId) inThisTab.delete(attemptId);
  if (readStored(attemptId) !== sessionId) return;
  try {
    localStorage.removeItem(storeKey(attemptId));
  } catch {
    /* nothing stored */
  }
}

/** True when another tab of this browser answers that it is running the attempt with this session id. */
function anotherTabHolds(attemptId: string, sessionId: string): Promise<boolean> {
  if (typeof BroadcastChannel === 'undefined') return Promise.resolve(false);
  return new Promise((resolve) => {
    const channel = new BroadcastChannel(CHANNEL);
    const nonce = newSessionId();
    const done = (held: boolean) => {
      clearTimeout(timer);
      channel.close();
      resolve(held);
    };
    const timer = setTimeout(() => done(false), ANSWER_WAIT_MS);
    channel.onmessage = (e: MessageEvent<Message>) => {
      if (e.data?.type === 'here' && e.data.nonce === nonce) done(true);
    };
    channel.postMessage({ type: 'who', attemptId, sessionId, nonce } satisfies Message);
  });
}

/**
 * The session id this tab should use for the attempt: the stored one when no other live tab holds it,
 * otherwise a fresh one (which the server will refuse as a second tab).
 */
export async function sessionIdFor(attemptId: string): Promise<string> {
  const mine = inThisTab.get(attemptId);
  if (mine) return mine;
  const stored = readStored(attemptId);
  if (stored && !(await anotherTabHolds(attemptId, stored))) {
    inThisTab.set(attemptId, stored);
    return stored;
  }
  if (stored) {
    // Another live tab runs this exam: this tab gets its own id, which the server refuses and records.
    const other = newSessionId();
    inThisTab.set(attemptId, other);
    return other;
  }
  const fresh = newSessionId();
  rememberSessionId(attemptId, fresh);
  return fresh;
}

/** While the exam runs, answers other tabs that ask whether this attempt and session id are live. */
export function answerSessionQuestions(attemptId: string, sessionId: string): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = (e: MessageEvent<Message>) => {
    const m = e.data;
    if (m?.type === 'who' && m.attemptId === attemptId && m.sessionId === sessionId) channel.postMessage({ type: 'here', nonce: m.nonce } satisfies Message);
  };
  return () => channel.close();
}

// ---- Device and browser checks (spec 4.5) ----

interface NavigatorWithHints {
  userAgentData?: { mobile?: boolean };
  maxTouchPoints?: number;
  userAgent: string;
}

/**
 * Phone or tablet, from the browser's own hints: the user agent client hint, the user agent, a coarse
 * pointer without a fine one, a small screen, or an iPad that reports itself as a Mac.
 */
export function isMobileDevice(nav: NavigatorWithHints = navigator, win: Pick<Window, 'matchMedia' | 'screen'> = window): boolean {
  if (nav.userAgentData?.mobile) return true;
  if (isMobileUserAgent(nav.userAgent)) return true;
  if (/Macintosh/.test(nav.userAgent) && (nav.maxTouchPoints ?? 0) > 1) return true;
  const media = (q: string) => (typeof win.matchMedia === 'function' ? win.matchMedia(q).matches : false);
  if (media('(pointer: coarse)') && !media('(any-pointer: fine)')) return true;
  const shortSide = Math.min(win.screen?.width ?? 0, win.screen?.height ?? 0);
  return shortSide > 0 && shortSide < 500;
}

export function fullscreenSupported(doc: Document = document): boolean {
  return !!doc.fullscreenEnabled && typeof doc.documentElement.requestFullscreen === 'function';
}

export function isFullscreen(doc: Document = document): boolean {
  return !!doc.fullscreenElement;
}

/** Asks for full screen; false when the browser refuses or cannot (the exam then continues without it). */
export async function enterFullscreen(doc: Document = document): Promise<boolean> {
  if (!fullscreenSupported(doc)) return false;
  if (isFullscreen(doc)) return true;
  try {
    await doc.documentElement.requestFullscreen({ navigationUI: 'hide' });
    return isFullscreen(doc);
  } catch {
    return false;
  }
}

export async function leaveFullscreen(doc: Document = document): Promise<void> {
  if (!isFullscreen(doc)) return;
  try {
    await doc.exitFullscreen();
  } catch {
    /* already left */
  }
}

/** Attempts whose start could not enter full screen in this tab (the browser refused or cannot). */
const noFullscreen = new Set<string>();
export function markFullscreenUnavailable(attemptId: string): void {
  noFullscreen.add(attemptId);
}
export function fullscreenWasUnavailable(attemptId: string): boolean {
  return noFullscreen.has(attemptId);
}

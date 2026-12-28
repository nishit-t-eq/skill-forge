import { z } from 'zod';
import type { GradingView } from './written';
import { addDays, workingDaysBetween } from './matrix';

/**
 * Exam integrity (master spec 6, Content Studio Part 4a, ADR-024). The browser reports what happened;
 * the server stores it in the hash-chained attempt history and scores it with the company's policy.
 * Everything here is pure, so the server, the tests and the review screen use the same rules.
 */

/** Events the exam page sends (spec 6.2). */
export const CLIENT_INTEGRITY_EVENTS = [
  'FOCUS_LOST',
  'VISIBILITY_HIDDEN',
  'FULLSCREEN_EXIT',
  'PASTE_DETECTED',
  'COPY_DETECTED',
  'BLOCKED_ACTION',
  'DEVTOOLS_SUSPECTED',
  'SESSION_ENVIRONMENT_CHANGE',
  'ANSWER_CHANGED',
] as const;
export type ClientIntegrityEvent = (typeof CLIENT_INTEGRITY_EVENTS)[number];

/**
 * Events only the server records (spec 6.3). EXAM_TAKEOVER (ADR-029): the learner moved the exam to this
 * browser with "Continue here"; it replaces the DUPLICATE_SESSION recorded when that browser was refused.
 */
export const SERVER_INTEGRITY_EVENTS = ['DUPLICATE_SESSION', 'IP_UA_CHANGE', 'IMPOSSIBLE_LATENCY', 'EXAM_TAKEOVER'] as const;
export type ServerIntegrityEvent = (typeof SERVER_INTEGRITY_EVENTS)[number];

export const INTEGRITY_EVENTS = [...CLIENT_INTEGRITY_EVENTS, ...SERVER_INTEGRITY_EVENTS] as const;
export type IntegrityEventType = (typeof INTEGRITY_EVENTS)[number];

/** Plain-English names for the review screen. */
export const INTEGRITY_EVENT_LABELS: Record<IntegrityEventType | 'TAB_AWAY_TOTAL_SECONDS', string> = {
  FOCUS_LOST: 'Left the exam window',
  VISIBILITY_HIDDEN: 'Exam tab hidden',
  FULLSCREEN_EXIT: 'Left full screen',
  PASTE_DETECTED: 'Tried to paste',
  COPY_DETECTED: 'Tried to copy or cut',
  BLOCKED_ACTION: 'Blocked right-click or shortcut',
  DEVTOOLS_SUSPECTED: 'Developer tools suspected',
  SESSION_ENVIRONMENT_CHANGE: 'Window size or connection changed',
  ANSWER_CHANGED: 'Answer changed',
  DUPLICATE_SESSION: 'Opened in a second tab or window',
  IP_UA_CHANGE: 'Network address or browser changed',
  IMPOSSIBLE_LATENCY: 'Answered too fast',
  EXAM_TAKEOVER: 'Moved the exam to another browser',
  TAB_AWAY_TOTAL_SECONDS: 'Time away from the exam',
};

// ---- What the exam page sends ----

const clientAt = z.string().datetime({ offset: true });
const durationMs = z.number().int().min(0).max(86_400_000);
const questionKey = z.string().min(1).max(64);

/**
 * One recorded event. `at` is when it started, by the browser's clock; the server also stores its own
 * receive time. Durations are in milliseconds.
 */
export const clientIntegrityEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('FOCUS_LOST'), at: clientAt, durationMs }).strict(),
  z.object({ type: z.literal('VISIBILITY_HIDDEN'), at: clientAt, durationMs }).strict(),
  z.object({ type: z.literal('FULLSCREEN_EXIT'), at: clientAt, durationMs: durationMs.optional() }).strict(),
  z.object({ type: z.literal('PASTE_DETECTED'), at: clientAt, chars: z.number().int().min(0).max(10_000_000), questionKey: questionKey.optional() }).strict(),
  z.object({ type: z.literal('COPY_DETECTED'), at: clientAt, kind: z.enum(['COPY', 'CUT']) }).strict(),
  z.object({ type: z.literal('BLOCKED_ACTION'), at: clientAt, action: z.enum(['CONTEXT_MENU', 'SHORTCUT', 'DRAG']), key: z.string().max(40).optional() }).strict(),
  z.object({ type: z.literal('DEVTOOLS_SUSPECTED'), at: clientAt, widthDelta: z.number().int().min(0).max(100_000).optional(), heightDelta: z.number().int().min(0).max(100_000).optional() }).strict(),
  z
    .object({
      type: z.literal('SESSION_ENVIRONMENT_CHANGE'),
      at: clientAt,
      change: z.enum(['RESIZE', 'OFFLINE', 'ONLINE']),
      width: z.number().int().min(0).max(100_000).optional(),
      height: z.number().int().min(0).max(100_000).optional(),
    })
    .strict(),
  z.object({ type: z.literal('ANSWER_CHANGED'), at: clientAt, questionKey }).strict(),
]);
export type ClientIntegrityEventInput = z.infer<typeof clientIntegrityEventSchema>;

/** Most events in one batch. */
export const MAX_EVENTS_PER_BATCH = 50;

export const integrityEventBatchSchema = z
  .object({
    /** The tab's exam session id (see the heartbeat). */
    sessionId: z.string().uuid(),
    events: z.array(clientIntegrityEventSchema).min(1).max(MAX_EVENTS_PER_BATCH),
  })
  .strict();
export type IntegrityEventBatch = z.infer<typeof integrityEventBatchSchema>;

/** Seconds between heartbeats, and how long a tab keeps the exam lock without one. */
export const HEARTBEAT_SECONDS = 15;
export const EXAM_LOCK_TTL_SECONDS = 45;

export const examHeartbeatSchema = z.object({ sessionId: z.string().uuid(), visible: z.boolean().optional() }).strict();
export type ExamHeartbeatInput = z.infer<typeof examHeartbeatSchema>;

/**
 * "Continue here" (ADR-029, TD-53): moves the exam lock to this tab's session at once. The tab that had
 * it is refused with EXAM_MOVED on its next heartbeat or save.
 */
export const examTakeoverSchema = z.object({ sessionId: z.string().uuid() }).strict();
export type ExamTakeoverInput = z.infer<typeof examTakeoverSchema>;

export interface ExamTakeoverResult {
  /** True when another browser had the exam and lost it; false when the lock was free or already this tab's. */
  movedFromAnother: boolean;
  lockSeconds: number;
  serverNow: string;
}

/** Takeovers allowed per attempt in each window of TAKEOVER_WINDOW_MINUTES. */
export const TAKEOVERS_PER_WINDOW = 5;
export const TAKEOVER_WINDOW_MINUTES = 10;

/** What the browser that lost the exam shows. */
export const EXAM_MOVED_MESSAGE = 'This exam is now open in another browser. You can close this window.';

/** Optional body of "start attempt": the tab's session id and what the page found out about the device. */
export const startAttemptSchema = z
  .object({
    sessionId: z.string().uuid().optional(),
    /** The page's own device check (spec 4.5). True means phone or tablet. */
    mobile: z.boolean().optional(),
  })
  .strict();
export type StartAttemptInput = z.infer<typeof startAttemptSchema>;

export interface ExamHeartbeatResult {
  /** Time the server holds the lock without another heartbeat. */
  lockSeconds: number;
  serverNow: string;
}

export const DESKTOP_ONLY_MESSAGE = 'Please open this exam on a desktop or laptop computer.';

/** A user agent that identifies a phone or tablet. iPads that claim to be a Mac are caught by the page. */
export function isMobileUserAgent(userAgent: string | null | undefined): boolean {
  return !!userAgent && /Mobi|Android|iPhone|iPad|iPod|Tablet|Silk|Kindle|Opera Mini|IEMobile/i.test(userAgent);
}

// ---- Policy (spec 6.3; Q7.6) ----

const weight = z.number().int().min(0).max(100);
const cap = z.number().int().min(0).max(100);

/** The fatal events an author can choose from. */
export const FATAL_CAPABLE_EVENTS = ['DUPLICATE_SESSION', 'DEVTOOLS_SUSPECTED', 'IP_UA_CHANGE'] as const;

export const integrityRulesSchema = z
  .object({
    starting_score: z.literal(100),
    rules: z
      .object({
        FOCUS_LOST: z
          .object({
            first_free: z.number().int().min(0).max(20),
            weight,
            high_weight_after: z.number().int().min(0).max(50),
            high_weight: weight,
            max_events_cap: cap,
          })
          .strict(),
        FULLSCREEN_EXIT: z.object({ weight, cap }).strict(),
        PASTE_DETECTED: z.object({ weight, min_chars_trigger: z.number().int().min(0).max(10_000), cap }).strict(),
        COPY_DETECTED: z.object({ weight, cap }).strict(),
        BLOCKED_ACTION: z.object({ weight, cap }).strict(),
        DEVTOOLS_SUSPECTED: z.object({ weight, severity: z.enum(['INFO', 'WARNING', 'HIGH']).optional() }).strict(),
        DUPLICATE_SESSION: z.object({ weight, fatal: z.boolean() }).strict(),
        IMPOSSIBLE_LATENCY: z
          .object({
            weight,
            ratio_threshold: z.number().min(0.01).max(1),
            /** Seconds per question used until enough finished attempts exist for a median. */
            floor_seconds: z.number().int().min(1).max(600),
            /** Finished attempts needed before the median is used. */
            min_attempts_for_median: z.number().int().min(1).max(1000),
            /** Share of questions answered too fast that doubles the penalty (spec: more than 30%). */
            heavy_share: z.number().min(0.01).max(1),
          })
          .strict(),
        IP_UA_CHANGE: z.object({ weight }).strict(),
        EXAM_TAKEOVER: z.object({ weight, cap }).strict(),
        TAB_AWAY_TOTAL_SECONDS: z.object({ weight_per_30s: weight, cap }).strict(),
      })
      .strict(),
    verdicts: z
      .object({
        CLEAN_MIN_SCORE: z.number().int().min(1).max(100),
        REVIEW_MIN_SCORE: z.number().int().min(0).max(99),
        INVALID_BELOW: z.number().int().min(0).max(99),
      })
      .strict(),
    fatal_events: z.array(z.enum(FATAL_CAPABLE_EVENTS)).max(FATAL_CAPABLE_EVENTS.length),
  })
  .strict()
  .superRefine((r, ctx) => {
    if (r.verdicts.CLEAN_MIN_SCORE <= r.verdicts.REVIEW_MIN_SCORE) {
      ctx.addIssue({ code: 'custom', path: ['verdicts', 'CLEAN_MIN_SCORE'], message: 'The clean minimum must be above the review minimum.' });
    }
    if (r.verdicts.INVALID_BELOW !== r.verdicts.REVIEW_MIN_SCORE) {
      ctx.addIssue({ code: 'custom', path: ['verdicts', 'INVALID_BELOW'], message: 'Invalid below must equal the review minimum.' });
    }
    if (r.rules.FOCUS_LOST.high_weight_after < r.rules.FOCUS_LOST.first_free) {
      ctx.addIssue({ code: 'custom', path: ['rules', 'FOCUS_LOST', 'high_weight_after'], message: 'The higher weight must start after the free events.' });
    }
  });
export type IntegrityRules = z.infer<typeof integrityRulesSchema>;

/**
 * Version 1 of every company's policy: the spec 6.3 rules. COPY_DETECTED and BLOCKED_ACTION are not in
 * spec 6.3; Q7.4 asks for every blocked try to be scored, so they carry small weights (ADR-024 deviations).
 * IMPOSSIBLE_LATENCY's floor, median minimum and heavy share are the spec 6.3 text and the approved
 * 3-second rule written out as numbers. EXAM_TAKEOVER was added later (ADR-029): a stored version without it
 * reads with this default (see parseIntegrityRules).
 */
export const DEFAULT_INTEGRITY_RULES: IntegrityRules = {
  starting_score: 100,
  rules: {
    FOCUS_LOST: { first_free: 2, weight: 10, high_weight_after: 3, high_weight: 25, max_events_cap: 100 },
    FULLSCREEN_EXIT: { weight: 20, cap: 60 },
    PASTE_DETECTED: { weight: 25, min_chars_trigger: 20, cap: 75 },
    COPY_DETECTED: { weight: 5, cap: 15 },
    BLOCKED_ACTION: { weight: 2, cap: 10 },
    DEVTOOLS_SUSPECTED: { weight: 40, severity: 'HIGH' },
    DUPLICATE_SESSION: { weight: 60, fatal: true },
    IMPOSSIBLE_LATENCY: { weight: 30, ratio_threshold: 0.15, floor_seconds: 3, min_attempts_for_median: 20, heavy_share: 0.3 },
    IP_UA_CHANGE: { weight: 35 },
    EXAM_TAKEOVER: { weight: 5, cap: 50 },
    TAB_AWAY_TOTAL_SECONDS: { weight_per_30s: 10, cap: 50 },
  },
  verdicts: { CLEAN_MIN_SCORE: 80, REVIEW_MIN_SCORE: 40, INVALID_BELOW: 40 },
  fatal_events: ['DUPLICATE_SESSION'],
};

/** Saving the policy: the full rules. */
export const updateIntegrityPolicySchema = z.object({ rules: integrityRulesSchema }).strict();
export type UpdateIntegrityPolicyInput = z.infer<typeof updateIntegrityPolicySchema>;

/**
 * Reads stored rules. A stored row is always written through the schema, so this only fails on a
 * hand-edited row or a version saved before a rule existed (EXAM_TAKEOVER, ADR-029); the defaults fill
 * anything missing rather than scoring with nothing. Old attempts have no events for a newer rule, so
 * they score the same.
 */
export function parseIntegrityRules(stored: unknown): IntegrityRules {
  const parsed = integrityRulesSchema.safeParse(stored);
  if (parsed.success) return parsed.data;
  const s = (stored ?? {}) as Partial<IntegrityRules>;
  const merged = {
    ...DEFAULT_INTEGRITY_RULES,
    ...s,
    rules: { ...DEFAULT_INTEGRITY_RULES.rules, ...(s.rules ?? {}) },
    verdicts: { ...DEFAULT_INTEGRITY_RULES.verdicts, ...(s.verdicts ?? {}) },
  };
  const again = integrityRulesSchema.safeParse(merged);
  return again.success ? again.data : DEFAULT_INTEGRITY_RULES;
}

/** Whether two rule sets are the same (key order ignored). */
export function sameIntegrityRules(a: IntegrityRules, b: IntegrityRules): boolean {
  const canon = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([x], [y]) => x.localeCompare(y)).map(([k, x]) => [k, canon(x)])) : v;
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

// ---- Scoring ----

export const INTEGRITY_VERDICTS = ['CLEAN', 'REVIEW', 'INVALID'] as const;
export type IntegrityVerdict = (typeof INTEGRITY_VERDICTS)[number];

/** An event as stored: its type, the server time, and its payload (which may hold the browser's own time). */
export interface ScoredEventInput {
  type: string;
  at: string | Date;
  payload?: Record<string, unknown> | null;
}

export type IntegrityRuleKey = keyof IntegrityRules['rules'];

export interface IntegrityBreakdownRow {
  rule: IntegrityRuleKey;
  label: string;
  /** Events counted (for time away: seconds). */
  count: number;
  pointsLost: number;
}

export interface IntegrityResult {
  score: number;
  verdict: IntegrityVerdict;
  /** A fatal event was recorded. */
  fatal: boolean;
  breakdown: IntegrityBreakdownRow[];
}

/** Two away events this close together (ms) are the same time away: a tab switch fires blur and hidden. */
const AWAY_MERGE_MS = 2000;

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const timeOf = (e: ScoredEventInput): number => {
  const client = e.payload?.clientAt;
  const t = typeof client === 'string' ? Date.parse(client) : NaN;
  return Number.isFinite(t) ? t : new Date(e.at).getTime();
};
const capped = (points: number, max: number | undefined) => (max == null ? points : Math.min(points, max));

/** Away periods (left the window or hid the tab), merged where one browser action raised both events. */
export function awayPeriods(events: readonly ScoredEventInput[]): { start: number; durationMs: number }[] {
  const away = events
    .filter((e) => e.type === 'FOCUS_LOST' || e.type === 'VISIBILITY_HIDDEN')
    .map((e) => ({ start: timeOf(e), durationMs: num(e.payload?.durationMs) }))
    .sort((a, b) => a.start - b.start);
  const out: { start: number; durationMs: number }[] = [];
  for (const a of away) {
    const prev = out[out.length - 1];
    if (prev && a.start <= prev.start + prev.durationMs + AWAY_MERGE_MS) {
      const end = Math.max(prev.start + prev.durationMs, a.start + a.durationMs);
      prev.durationMs = end - prev.start;
    } else out.push({ ...a });
  }
  return out;
}

/** Points lost for `n` times away under the FOCUS_LOST rule: free ones, then the weight, then the higher weight. */
export function focusLostPoints(n: number, r: IntegrityRules['rules']['FOCUS_LOST']): number {
  let points = 0;
  for (let i = 1; i <= n; i++) {
    if (i <= r.first_free) continue;
    points += i <= r.high_weight_after ? r.weight : r.high_weight;
  }
  return capped(points, r.max_events_cap);
}

/**
 * The integrity score and verdict of an attempt (spec 6.3): 100 minus the points each rule takes, never
 * below 0. A fatal event or a score below the review minimum is INVALID; below the clean minimum is REVIEW.
 * `questionCount` is the number of questions asked, for the "answered too fast" share.
 */
export function scoreIntegrity(recorded: readonly ScoredEventInput[], policy: IntegrityRules, opts: { questionCount?: number } = {}): IntegrityResult {
  const r = policy.rules;
  const rows: IntegrityBreakdownRow[] = [];
  const add = (rule: IntegrityRuleKey, count: number, pointsLost: number) => {
    if (count > 0) rows.push({ rule, label: INTEGRITY_EVENT_LABELS[rule as keyof typeof INTEGRITY_EVENT_LABELS] ?? rule, count, pointsLost });
  };
  // A refused browser that then moved the exam to itself (ADR-029) is one takeover, not a second tab:
  // its DUPLICATE_SESSION is replaced by the EXAM_TAKEOVER event. Both stay in the history.
  // The same takeover also replaces the "network address or browser changed" event for the address and browser it
  // moved to (product owner, 2026-12-22): one honest switch costs only the takeover points. A change to any other
  // address or browser still counts.
  const takeovers = recorded.filter((e) => e.type === 'EXAM_TAKEOVER');
  const tookOver = new Set(takeovers.map((e) => String(e.payload?.sessionId ?? '')));
  const movedTo = new Set(takeovers.map((e) => `${String(e.payload?.ip ?? '')}|${String(e.payload?.userAgent ?? '')}`));
  const replaced = (e: ScoredEventInput) =>
    (e.type === 'DUPLICATE_SESSION' && tookOver.has(String(e.payload?.sessionId ?? ''))) ||
    (e.type === 'IP_UA_CHANGE' && movedTo.has(`${String(e.payload?.toIp ?? '')}|${String(e.payload?.toUserAgent ?? '')}`));
  const events = takeovers.length === 0 ? recorded : recorded.filter((e) => !replaced(e));
  const count = (type: string) => events.filter((e) => e.type === type).length;

  const away = awayPeriods(events);
  add('FOCUS_LOST', away.length, focusLostPoints(away.length, r.FOCUS_LOST));
  const awaySeconds = Math.floor(away.reduce((s, a) => s + a.durationMs, 0) / 1000);
  add('TAB_AWAY_TOTAL_SECONDS', awaySeconds, capped(Math.floor(awaySeconds / 30) * r.TAB_AWAY_TOTAL_SECONDS.weight_per_30s, r.TAB_AWAY_TOTAL_SECONDS.cap));

  const fs = count('FULLSCREEN_EXIT');
  add('FULLSCREEN_EXIT', fs, capped(fs * r.FULLSCREEN_EXIT.weight, r.FULLSCREEN_EXIT.cap));

  const pastes = events.filter((e) => e.type === 'PASTE_DETECTED');
  const scoredPastes = pastes.filter((e) => num(e.payload?.chars) >= r.PASTE_DETECTED.min_chars_trigger).length;
  add('PASTE_DETECTED', pastes.length, capped(scoredPastes * r.PASTE_DETECTED.weight, r.PASTE_DETECTED.cap));

  const copies = count('COPY_DETECTED');
  add('COPY_DETECTED', copies, capped(copies * r.COPY_DETECTED.weight, r.COPY_DETECTED.cap));
  const blocked = count('BLOCKED_ACTION');
  add('BLOCKED_ACTION', blocked, capped(blocked * r.BLOCKED_ACTION.weight, r.BLOCKED_ACTION.cap));

  const devtools = count('DEVTOOLS_SUSPECTED');
  add('DEVTOOLS_SUSPECTED', devtools, devtools * r.DEVTOOLS_SUSPECTED.weight);
  const dup = count('DUPLICATE_SESSION');
  add('DUPLICATE_SESSION', dup, dup > 0 ? r.DUPLICATE_SESSION.weight : 0);
  const ipua = count('IP_UA_CHANGE');
  add('IP_UA_CHANGE', ipua, ipua * r.IP_UA_CHANGE.weight);
  const moves = count('EXAM_TAKEOVER');
  add('EXAM_TAKEOVER', moves, capped(moves * r.EXAM_TAKEOVER.weight, r.EXAM_TAKEOVER.cap));

  const fast = new Set(events.filter((e) => e.type === 'IMPOSSIBLE_LATENCY').map((e, i) => String(e.payload?.questionKey ?? `#${i}`))).size;
  const share = opts.questionCount ? fast / opts.questionCount : 0;
  add('IMPOSSIBLE_LATENCY', fast, fast === 0 ? 0 : share > r.IMPOSSIBLE_LATENCY.heavy_share ? 2 * r.IMPOSSIBLE_LATENCY.weight : r.IMPOSSIBLE_LATENCY.weight);

  const lost = rows.reduce((s, x) => s + x.pointsLost, 0);
  const score = Math.max(0, policy.starting_score - lost);
  const fatalTypes = new Set<string>(policy.fatal_events);
  if (r.DUPLICATE_SESSION.fatal) fatalTypes.add('DUPLICATE_SESSION');
  const fatal = events.some((e) => fatalTypes.has(e.type));
  const verdict: IntegrityVerdict =
    fatal || score < policy.verdicts.REVIEW_MIN_SCORE ? 'INVALID' : score < policy.verdicts.CLEAN_MIN_SCORE ? 'REVIEW' : 'CLEAN';
  return { score, verdict, fatal, breakdown: rows };
}

/**
 * Seconds below which an answer counts as "too fast" (spec 6.3): a share of the median time for the
 * question once enough finished attempts exist, otherwise the floor.
 */
export function fastAnswerThresholdSeconds(rule: IntegrityRules['rules']['IMPOSSIBLE_LATENCY'], medianSeconds: number | null, finishedAttempts: number): number {
  if (medianSeconds == null || finishedAttempts < rule.min_attempts_for_median) return rule.floor_seconds;
  return rule.ratio_threshold * medianSeconds;
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * Seconds spent on each question, from the attempt start and the times answers were saved: each question
 * gets the time since the previous save (or the start) up to its first save. Server times only.
 */
export function secondsPerQuestion(startedAt: number, saves: readonly { questionKey: string; at: number }[]): Map<string, number> {
  const out = new Map<string, number>();
  let prev = startedAt;
  for (const s of [...saves].sort((a, b) => a.at - b.at)) {
    if (!out.has(s.questionKey)) out.set(s.questionKey, Math.max(0, (s.at - prev) / 1000));
    prev = s.at;
  }
  return out;
}

// ---- Review queue (spec 5; Q7.2, Q7.3, Q7.7) ----

/** Working days an item waits before L&D sees it too, marked "Waiting 3+ days". */
export const REVIEW_ESCALATION_WORKING_DAYS = 3;

/** Working days after `from` up to and including `to` (weekdays that are not company holidays). */
export function workingDaysWaited(from: string, to: string, holidays: ReadonlySet<string> = new Set()): number {
  if (to <= from) return 0;
  return workingDaysBetween(addDays(from, 1), to, holidays).length;
}

export const REVIEW_ACTIONS = ['APPROVE_PASS', 'CONFIRM_FAIL', 'VOID', 'NOTE'] as const;
export type ReviewAction = (typeof REVIEW_ACTIONS)[number];
/** Stored actions, including the Part 4b grading ones. */
export type StoredReviewAction = ReviewAction | 'GRADE' | 'RETURN';

export const REVIEW_ACTION_LABELS: Record<StoredReviewAction, string> = {
  APPROVE_PASS: 'Approved pass',
  CONFIRM_FAIL: 'Confirmed fail',
  VOID: 'Voided',
  NOTE: 'Note',
  GRADE: 'Graded',
  RETURN: 'Returned for changes',
};

export const REVIEW_NOTE_MIN = 10;
export const REVIEW_NOTE_MAX = 2000;

export const reviewDecisionSchema = z
  .object({
    action: z.enum(REVIEW_ACTIONS),
    note: z
      .string()
      .trim()
      .min(REVIEW_NOTE_MIN, `Write a note of at least ${REVIEW_NOTE_MIN} characters.`)
      .max(REVIEW_NOTE_MAX, `Keep the note under ${REVIEW_NOTE_MAX} characters.`),
    /** Only with VOID: the attempt does not count against the limit (Q7.3). */
    giveBack: z.boolean().optional(),
  })
  .strict()
  .refine((d) => !d.giveBack || d.action === 'VOID', { path: ['giveBack'], message: 'Only a voided attempt can be given back.' });
export type ReviewDecisionInput = z.infer<typeof reviewDecisionSchema>;

/** `grade`: written work waiting for a grade (Part 4b), also listed under `waiting`. */
export const REVIEW_FILTERS = ['waiting', 'grade', 'overdue', 'decided', 'all'] as const;
export type ReviewFilter = (typeof REVIEW_FILTERS)[number];

export const reviewQueueQuerySchema = z
  .object({
    filter: z.enum(REVIEW_FILTERS).default('waiting'),
    /** Only this enrollment's attempts (from a Weekly Matrix training block). */
    enrollmentId: z.string().uuid().optional(),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();
export type ReviewQueueQuery = z.infer<typeof reviewQueueQuerySchema>;

/** Who made a decision. A Super Admin acting on someone else's team decides as L&D. */
export type ReviewerRole = 'MANAGER' | 'LND';

export interface ReviewDecisionView {
  id: string;
  action: StoredReviewAction;
  decidedAs: ReviewerRole;
  decidedBy: { id: string; fullName: string };
  note: string;
  giveBack: boolean;
  statusBefore: string;
  statusAfter: string;
  /** Set when this decision changed an earlier one (an L&D override). */
  previousDecisionId: string | null;
  at: string;
}

export interface ReviewQueueItem {
  attemptId: string;
  /** The course type: written work (Descriptive Exam, Homework) is graded here too (ADR-025). */
  moduleType: string;
  /** Written work waiting for a grade. */
  toGrade: boolean;
  person: { id: string; fullName: string };
  course: { id: string; title: string };
  versionNumber: number;
  attemptNumber: number;
  submittedAt: string;
  /** NEEDS_REVIEW, VOIDED, or the status a decision set. */
  status: string;
  integrityScore: number | null;
  integrityVerdict: IntegrityVerdict | null;
  /** Why the attempt is here when it is not an integrity score, e.g. a SCORM pass under the minimum time (ADR-029). */
  reviewReason: string | null;
  /** Test score in percent, and the pass mark. */
  score: number | null;
  passingScore: number | null;
  /** Working days since it was submitted, until the first decision. */
  workingDaysWaiting: number;
  /** "Waiting 3+ days": no decision after 3 working days. */
  overdue: boolean;
  /** The person has no manager, so L&D decides at once. */
  noManager: boolean;
  /** The decision in force (the latest one that is not a note). */
  decision: ReviewDecisionView | null;
  canDecide: boolean;
  canOverride: boolean;
}

export interface ReviewQueueResponse {
  filter: ReviewFilter;
  items: ReviewQueueItem[];
  /** Items matching the filter, over all pages. */
  total: number;
  page: number;
  pageSize: number;
  /** Pages at this page size (at least 1). A page past the last one comes back empty. */
  pageCount: number;
}

/** For the menu badge. */
export interface ReviewSummary {
  /** Items waiting for the signed-in person to decide. */
  waiting: number;
  /** Of those, waiting 3+ working days. */
  overdue: number;
}

export interface ReviewEventView {
  seq: number;
  type: string;
  label: string;
  /** Server time. */
  at: string;
  /** The browser's time, when the page sent it. */
  clientAt: string | null;
  payload: Record<string, unknown>;
}

export interface ReviewAnswerView {
  key: string;
  prompt: string;
  type: string;
  points: number;
  earned: number;
  options: { id: string; text: string; isCorrect: boolean; chosen: boolean }[];
}

export interface ReviewDetail extends ReviewQueueItem {
  attemptsUsed: number;
  allowedAttempts: number | null;
  givenBack: boolean;
  startedAt: string;
  clientDevice: string | null;
  policy: { id: string; version: number } | null;
  /** Recomputed from the events with the attempt's policy; equals the stored score for a scored attempt. */
  integrity: IntegrityResult | null;
  events: ReviewEventView[];
  /** The hash chain check: intact, or the first broken sequence number. */
  chain: { intact: boolean; brokenAt: number | null };
  answers: ReviewAnswerView[];
  /** Every decision and note, oldest first. */
  history: ReviewDecisionView[];
  /** Approve pass is offered only when the score reached the pass mark. */
  passMarkReached: boolean;
  /** Actions the signed-in person may take now. */
  allowedActions: ReviewAction[];
  /** Why deciding is not possible now, in plain words; null when it is or for read-only viewers. */
  blockedReason: string | null;
  certificate: { id: string; status: string } | null;
  /** Written work (Descriptive Exam, Homework): answers, rubric, draft points and files (ADR-025). */
  grading: GradingView | null;
}

// ---- Settings → Exam integrity ----

export interface IntegrityPolicyVersionView {
  id: string;
  version: number;
  createdAt: string;
  createdBy: { id: string; fullName: string } | null;
}

export interface IntegrityPolicyView extends IntegrityPolicyVersionView {
  rules: IntegrityRules;
  /** True when the rules equal the defaults (spec 6.3). */
  isDefault: boolean;
  defaults: IntegrityRules;
  /** Every version, newest first. */
  history: IntegrityPolicyVersionView[];
}

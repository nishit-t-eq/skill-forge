import { z } from 'zod';

/**
 * SCORM packages (master spec 5.3, ADR-026): package facts, the run-time data model the player
 * supports for SCORM 2004 4th Edition and SCORM 1.2, the completion rule and time helpers.
 * The browser-side API object lives in `scorm-runtime.ts`; it reads the element tables below.
 */

export const SCORM_VERSIONS = ['2004', '1.2'] as const;
export type ScormVersion = (typeof SCORM_VERSIONS)[number];

export const SCORM_VERSION_LABELS: Record<ScormVersion, string> = {
  '2004': 'SCORM 2004',
  '1.2': 'SCORM 1.2',
};

/** The course module type a package of each version makes. */
export const SCORM_MODULE_TYPE: Record<ScormVersion, 'SCORM_2004' | 'SCORM_12'> = {
  '2004': 'SCORM_2004',
  '1.2': 'SCORM_12',
};

export const isScormType = (moduleType: string): moduleType is 'SCORM_2004' | 'SCORM_12' =>
  moduleType === 'SCORM_2004' || moduleType === 'SCORM_12';

/** Fixed limits of a package. Files and unpacked size are server settings (SCORM_MAX_FILES, SCORM_MAX_UNPACKED_MB). */
export const SCORM_LIMITS = {
  /** imsmanifest.xml larger than this is refused before parsing. */
  manifestBytes: 2 * 1024 * 1024,
  /** Longest path of a file inside the package. */
  pathLength: 240,
  /** Highest index in a collection such as cmi.interactions. */
  collectionIndex: 499,
  /** Keys in one commit. */
  commitKeys: 6000,
} as const;

/** The package a SCORM course uses, as kept in the draft and frozen in each published version. */
export const scormPackageRefSchema = z.object({
  packageId: z.string().uuid(),
  /** The uploaded ZIP in content_assets (role SCORM_ZIP); its quota size includes the unpacked files. */
  assetId: z.string().uuid(),
  fileName: z.string().max(255),
  version: z.enum(SCORM_VERSIONS),
  /** As written in the manifest, for example "2004 4th Edition". */
  schemaVersion: z.string().max(60).nullable(),
  title: z.string().max(255),
  /** Launch page relative to the package root, with any query string from the manifest. */
  launchHref: z.string().max(1000),
  sha256: z.string().length(64),
  fileCount: z.number().int().min(0),
  unpackedBytes: z.number().int().min(0),
});
export type ScormPackageRef = z.infer<typeof scormPackageRefSchema>;

/** The parsed manifest summary kept with the package (organizations, items, resources). */
export interface ScormManifestItem {
  identifier: string;
  title: string;
  identifierref: string | null;
  parameters: string | null;
  dataFromLms: string | null;
  masteryScore: number | null;
  completionThreshold: number | null;
  children: ScormManifestItem[];
}

export interface ScormManifestResource {
  identifier: string;
  scormType: 'sco' | 'asset';
  href: string | null;
  base: string | null;
  fileCount: number;
}

export interface ScormManifest {
  version: ScormVersion;
  schemaVersion: string | null;
  title: string;
  defaultOrganization: string | null;
  organizations: { identifier: string; title: string; items: ScormManifestItem[] }[];
  resources: ScormManifestResource[];
  /** The one SCO the player launches. */
  launch: { itemIdentifier: string; resourceIdentifier: string; href: string; dataFromLms: string | null; masteryScore: number | null; completionThreshold: number | null };
}

// ---------------------------------------------------------------------------------------------
// Run-time data model

export type CmiAccess = 'r' | 'w' | 'rw';
/**
 * fixed: read-only, value from the server at launch. children/count: keywords. vocab: one of `v`.
 * real: decimal number (SCORM 2004 real(10,7)) within min/max. real12: SCORM 1.2 CMIDecimal or blank.
 * string: up to `len` characters. time2004: ISO 8601 duration. time12: HHHH:MM:SS.SS.
 */
export type CmiType = 'fixed' | 'children' | 'count' | 'vocab' | 'real' | 'real12' | 'string' | 'time2004' | 'time12';

export interface CmiDef {
  /** Element name; `N` stands for a collection index. */
  p: string;
  a: CmiAccess;
  t: CmiType;
  v?: string[];
  min?: number;
  max?: number;
  len?: number;
  /** Value GetValue returns before anything is set. */
  d?: string;
}

const def = (p: string, a: CmiAccess, t: CmiType, more: Omit<CmiDef, 'p' | 'a' | 't'> = {}): CmiDef => ({ p, a, t, ...more });
const COMPLETION = ['completed', 'incomplete', 'not attempted', 'unknown'];
const SUCCESS = ['passed', 'failed', 'unknown'];
const LESSON_STATUS = ['passed', 'completed', 'failed', 'incomplete', 'browsed', 'not attempted'];

/** SCORM 2004 4th Edition elements the player supports (navigation requests are accepted and ignored). */
export const CMI_2004: CmiDef[] = [
  def('cmi._version', 'r', 'fixed'),
  def('cmi.comments_from_learner._children', 'r', 'children', { v: ['comment', 'location', 'timestamp'] }),
  def('cmi.comments_from_learner._count', 'r', 'count'),
  def('cmi.comments_from_learner.N.comment', 'rw', 'string', { len: 4000 }),
  def('cmi.comments_from_learner.N.location', 'rw', 'string', { len: 250 }),
  def('cmi.comments_from_learner.N.timestamp', 'rw', 'string', { len: 40 }),
  def('cmi.comments_from_lms._children', 'r', 'children', { v: ['comment', 'location', 'timestamp'] }),
  def('cmi.comments_from_lms._count', 'r', 'count'),
  def('cmi.completion_status', 'rw', 'vocab', { v: COMPLETION, d: 'unknown' }),
  def('cmi.completion_threshold', 'r', 'fixed'),
  def('cmi.credit', 'r', 'fixed'),
  def('cmi.entry', 'r', 'fixed'),
  def('cmi.exit', 'w', 'vocab', { v: ['time-out', 'suspend', 'logout', 'normal', ''] }),
  def('cmi.interactions._children', 'r', 'children', {
    v: ['id', 'type', 'objectives', 'timestamp', 'correct_responses', 'weighting', 'learner_response', 'result', 'latency', 'description'],
  }),
  def('cmi.interactions._count', 'r', 'count'),
  def('cmi.interactions.N.id', 'rw', 'string', { len: 4000 }),
  def('cmi.interactions.N.type', 'rw', 'vocab', {
    v: ['true-false', 'choice', 'fill-in', 'long-fill-in', 'likert', 'matching', 'performance', 'sequencing', 'numeric', 'other'],
  }),
  def('cmi.interactions.N.objectives._count', 'r', 'count'),
  def('cmi.interactions.N.objectives.N.id', 'rw', 'string', { len: 4000 }),
  def('cmi.interactions.N.timestamp', 'rw', 'string', { len: 40 }),
  def('cmi.interactions.N.correct_responses._count', 'r', 'count'),
  def('cmi.interactions.N.correct_responses.N.pattern', 'rw', 'string', { len: 8000 }),
  def('cmi.interactions.N.weighting', 'rw', 'real'),
  def('cmi.interactions.N.learner_response', 'rw', 'string', { len: 8000 }),
  def('cmi.interactions.N.result', 'rw', 'string', { len: 40 }),
  def('cmi.interactions.N.latency', 'rw', 'time2004'),
  def('cmi.interactions.N.description', 'rw', 'string', { len: 250 }),
  def('cmi.launch_data', 'r', 'fixed'),
  def('cmi.learner_id', 'r', 'fixed'),
  def('cmi.learner_name', 'r', 'fixed'),
  def('cmi.learner_preference._children', 'r', 'children', { v: ['audio_level', 'language', 'delivery_speed', 'audio_captioning'] }),
  def('cmi.learner_preference.audio_level', 'rw', 'real', { min: 0, d: '1' }),
  def('cmi.learner_preference.language', 'rw', 'string', { len: 250, d: '' }),
  def('cmi.learner_preference.delivery_speed', 'rw', 'real', { min: 0, d: '1' }),
  def('cmi.learner_preference.audio_captioning', 'rw', 'vocab', { v: ['-1', '0', '1'], d: '0' }),
  def('cmi.location', 'rw', 'string', { len: 1000 }),
  def('cmi.max_time_allowed', 'r', 'fixed'),
  def('cmi.mode', 'r', 'fixed'),
  def('cmi.objectives._children', 'r', 'children', { v: ['id', 'score', 'success_status', 'completion_status', 'progress_measure', 'description'] }),
  def('cmi.objectives._count', 'r', 'count'),
  def('cmi.objectives.N.id', 'rw', 'string', { len: 4000 }),
  def('cmi.objectives.N.score._children', 'r', 'children', { v: ['scaled', 'raw', 'min', 'max'] }),
  def('cmi.objectives.N.score.scaled', 'rw', 'real', { min: -1, max: 1 }),
  def('cmi.objectives.N.score.raw', 'rw', 'real'),
  def('cmi.objectives.N.score.min', 'rw', 'real'),
  def('cmi.objectives.N.score.max', 'rw', 'real'),
  def('cmi.objectives.N.success_status', 'rw', 'vocab', { v: SUCCESS, d: 'unknown' }),
  def('cmi.objectives.N.completion_status', 'rw', 'vocab', { v: COMPLETION, d: 'unknown' }),
  def('cmi.objectives.N.progress_measure', 'rw', 'real', { min: 0, max: 1 }),
  def('cmi.objectives.N.description', 'rw', 'string', { len: 250 }),
  def('cmi.progress_measure', 'rw', 'real', { min: 0, max: 1 }),
  def('cmi.scaled_passing_score', 'r', 'fixed'),
  def('cmi.score._children', 'r', 'children', { v: ['scaled', 'raw', 'min', 'max'] }),
  def('cmi.score.scaled', 'rw', 'real', { min: -1, max: 1 }),
  def('cmi.score.raw', 'rw', 'real'),
  def('cmi.score.min', 'rw', 'real'),
  def('cmi.score.max', 'rw', 'real'),
  def('cmi.session_time', 'w', 'time2004'),
  def('cmi.success_status', 'rw', 'vocab', { v: SUCCESS, d: 'unknown' }),
  def('cmi.suspend_data', 'rw', 'string', { len: 64000 }),
  def('cmi.time_limit_action', 'r', 'fixed'),
  def('cmi.total_time', 'r', 'fixed'),
  def('adl.nav.request', 'rw', 'string', { len: 4000, d: '_none_' }),
  def('adl.nav.request_valid.continue', 'r', 'fixed', { d: 'unknown' }),
  def('adl.nav.request_valid.previous', 'r', 'fixed', { d: 'unknown' }),
  def('adl.nav.request_valid.choice.T', 'r', 'fixed', { d: 'unknown' }),
  def('adl.nav.request_valid.jump.T', 'r', 'fixed', { d: 'unknown' }),
];

/** SCORM 1.2 elements the player supports. Interactions are write-only in SCORM 1.2. */
export const CMI_12: CmiDef[] = [
  def('cmi.core._children', 'r', 'children', {
    v: ['student_id', 'student_name', 'lesson_location', 'credit', 'lesson_status', 'entry', 'score', 'total_time', 'lesson_mode', 'exit', 'session_time'],
  }),
  def('cmi.core.student_id', 'r', 'fixed'),
  def('cmi.core.student_name', 'r', 'fixed'),
  def('cmi.core.lesson_location', 'rw', 'string', { len: 255, d: '' }),
  def('cmi.core.credit', 'r', 'fixed'),
  def('cmi.core.lesson_status', 'rw', 'vocab', { v: LESSON_STATUS, d: 'not attempted' }),
  def('cmi.core.entry', 'r', 'fixed'),
  def('cmi.core.score._children', 'r', 'children', { v: ['raw', 'min', 'max'] }),
  def('cmi.core.score.raw', 'rw', 'real12', { d: '' }),
  def('cmi.core.score.min', 'rw', 'real12', { d: '' }),
  def('cmi.core.score.max', 'rw', 'real12', { d: '' }),
  def('cmi.core.total_time', 'r', 'fixed'),
  def('cmi.core.lesson_mode', 'r', 'fixed'),
  def('cmi.core.exit', 'w', 'vocab', { v: ['time-out', 'suspend', 'logout', ''] }),
  def('cmi.core.session_time', 'w', 'time12'),
  def('cmi.suspend_data', 'rw', 'string', { len: 4096, d: '' }),
  def('cmi.launch_data', 'r', 'fixed'),
  def('cmi.comments', 'rw', 'string', { len: 4096, d: '' }),
  def('cmi.comments_from_lms', 'r', 'fixed'),
  def('cmi.objectives._children', 'r', 'children', { v: ['id', 'score', 'status'] }),
  def('cmi.objectives._count', 'r', 'count'),
  def('cmi.objectives.N.id', 'rw', 'string', { len: 255 }),
  def('cmi.objectives.N.score._children', 'r', 'children', { v: ['raw', 'min', 'max'] }),
  def('cmi.objectives.N.score.raw', 'rw', 'real12', { d: '' }),
  def('cmi.objectives.N.score.min', 'rw', 'real12', { d: '' }),
  def('cmi.objectives.N.score.max', 'rw', 'real12', { d: '' }),
  def('cmi.objectives.N.status', 'rw', 'vocab', { v: LESSON_STATUS, d: 'not attempted' }),
  def('cmi.student_data._children', 'r', 'children', { v: ['mastery_score', 'max_time_allowed', 'time_limit_action'] }),
  def('cmi.student_data.mastery_score', 'r', 'fixed'),
  def('cmi.student_data.max_time_allowed', 'r', 'fixed'),
  def('cmi.student_data.time_limit_action', 'r', 'fixed'),
  def('cmi.student_preference._children', 'r', 'children', { v: ['audio', 'language', 'speed', 'text'] }),
  def('cmi.student_preference.audio', 'rw', 'string', { len: 4, d: '0' }),
  def('cmi.student_preference.language', 'rw', 'string', { len: 255, d: '' }),
  def('cmi.student_preference.speed', 'rw', 'string', { len: 4, d: '0' }),
  def('cmi.student_preference.text', 'rw', 'string', { len: 4, d: '0' }),
  def('cmi.interactions._children', 'r', 'children', {
    v: ['id', 'objectives', 'time', 'type', 'correct_responses', 'weighting', 'student_response', 'result', 'latency'],
  }),
  def('cmi.interactions._count', 'r', 'count'),
  def('cmi.interactions.N.id', 'w', 'string', { len: 255 }),
  def('cmi.interactions.N.objectives._count', 'r', 'count'),
  def('cmi.interactions.N.objectives.N.id', 'w', 'string', { len: 255 }),
  def('cmi.interactions.N.time', 'w', 'string', { len: 20 }),
  def('cmi.interactions.N.type', 'w', 'vocab', { v: ['true-false', 'choice', 'fill-in', 'matching', 'performance', 'sequencing', 'likert', 'numeric'] }),
  def('cmi.interactions.N.correct_responses._count', 'r', 'count'),
  def('cmi.interactions.N.correct_responses.N.pattern', 'w', 'string', { len: 4096 }),
  def('cmi.interactions.N.weighting', 'w', 'real12'),
  def('cmi.interactions.N.student_response', 'w', 'string', { len: 4096 }),
  def('cmi.interactions.N.result', 'w', 'string', { len: 20 }),
  def('cmi.interactions.N.latency', 'w', 'time12'),
];

export const cmiModelFor = (version: ScormVersion): CmiDef[] => (version === '2004' ? CMI_2004 : CMI_12);

/** Values the SCO writes but the server keeps apart (session time and exit), never handed back at launch. */
export const SESSION_ONLY_ELEMENTS: Record<ScormVersion, { sessionTime: string; exit: string }> = {
  '2004': { sessionTime: 'cmi.session_time', exit: 'cmi.exit' },
  '1.2': { sessionTime: 'cmi.core.session_time', exit: 'cmi.core.exit' },
};

/** Orders element names so collection indexes come in number order (interactions.2 before interactions.10). */
export function compareCmiKeys(a: string, b: string): number {
  const pa = a.split('.');
  const pb = b.split('.');
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const x = pa[i]!;
    const y = pb[i]!;
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) - Number(y);
    // Within one collection entry, set `id` first (SCORM 2004 dependency rule).
    if (x === 'id') return -1;
    if (y === 'id') return 1;
    return x < y ? -1 : 1;
  }
  return pa.length - pb.length;
}

// ---------------------------------------------------------------------------------------------
// Time

/** Seconds in a SCORM 2004 duration (P1DT2H3M4.5S). Months count as 30 days, years as 365. Null when invalid. */
export function parseIsoDuration(value: string): number | null {
  const m = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d{1,2})?)S)?)?$/.exec(value);
  if (!m || value === 'P' || value.endsWith('T')) return null;
  const [, y, mo, d, h, mi, s] = m;
  const n = (x: string | undefined) => (x ? Number(x) : 0);
  return n(y) * 365 * 86400 + n(mo) * 30 * 86400 + n(d) * 86400 + n(h) * 3600 + n(mi) * 60 + n(s);
}

/** Seconds in a SCORM 1.2 timespan (HHHH:MM:SS.SS). Null when invalid. */
export function parseTimespan12(value: string): number | null {
  const m = /^(\d{2,4}):(\d{2}):(\d{2})(\.\d{1,2})?$/.exec(value);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + (m[4] ? Number(m[4]) : 0);
}

export function formatIsoDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `PT${h}H${m}M${s % 60}S`;
}

export function formatTimespan12(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${String(Math.min(9999, Math.floor(s / 3600))).padStart(4, '0')}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

/** Session time a commit reports, in seconds (0 when missing or invalid). Capped at 24 hours. */
export function sessionSeconds(version: ScormVersion, values: Record<string, string>): number {
  const raw = values[SESSION_ONLY_ELEMENTS[version].sessionTime];
  if (!raw) return 0;
  const s = version === '2004' ? parseIsoDuration(raw) : parseTimespan12(raw);
  return s == null ? 0 : Math.min(s, 24 * 3600);
}

// ---------------------------------------------------------------------------------------------
// Completion rule (master spec 5.3)

export interface ScormOutcome {
  completion: 'completed' | 'incomplete' | 'not attempted' | 'unknown';
  success: 'passed' | 'failed' | 'unknown';
  /** Score from -1 to 1, from score.scaled or worked out from raw, min and max. */
  scaled: number | null;
  /** 0 to 1, when the SCO reports it (SCORM 2004 progress_measure). */
  progress: number | null;
  passed: boolean;
}

const num = (v: string | undefined): number | null => {
  if (v == null || v.trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function scaledFrom(raw: number | null, min: number | null, max: number | null): number | null {
  if (raw == null) return null;
  const lo = min ?? 0;
  const hi = max ?? 100;
  if (hi <= lo) return null;
  return Math.max(-1, Math.min(1, (raw - lo) / (hi - lo)));
}

/**
 * Passed when the SCO reports completed AND either passed, or (when it reports no failure) a scaled
 * score of at least the course pass mark. A SCO that says "failed" is not passed whatever its score.
 */
export function scormOutcome(version: ScormVersion, values: Record<string, string>, passingScore: number | null): ScormOutcome {
  let completion: ScormOutcome['completion'];
  let success: ScormOutcome['success'];
  let scaled: number | null;
  let progress: number | null = null;
  if (version === '2004') {
    const c = values['cmi.completion_status'];
    completion = c === 'completed' || c === 'incomplete' || c === 'not attempted' ? c : 'unknown';
    const s = values['cmi.success_status'];
    success = s === 'passed' || s === 'failed' ? s : 'unknown';
    scaled = num(values['cmi.score.scaled']);
    if (scaled == null) scaled = scaledFrom(num(values['cmi.score.raw']), num(values['cmi.score.min']), num(values['cmi.score.max']));
    progress = num(values['cmi.progress_measure']);
  } else {
    const st = values['cmi.core.lesson_status'] ?? 'not attempted';
    completion = st === 'completed' || st === 'passed' || st === 'failed' ? 'completed' : st === 'not attempted' ? 'not attempted' : 'incomplete';
    success = st === 'passed' ? 'passed' : st === 'failed' ? 'failed' : 'unknown';
    scaled = scaledFrom(num(values['cmi.core.score.raw']), num(values['cmi.core.score.min']), num(values['cmi.core.score.max']));
  }
  const byScore = success !== 'failed' && scaled != null && passingScore != null && scaled * 100 >= passingScore;
  const passed = completion === 'completed' && (success === 'passed' || byScore);
  return { completion, success, scaled, progress, passed };
}

/** A scaled score as a percentage for screens and reports (0 to 100, two decimals). */
export const scaledToPercent = (scaled: number | null): number | null =>
  scaled == null ? null : Math.round(Math.max(0, scaled) * 10000) / 100;

// ---------------------------------------------------------------------------------------------
// API shapes

/** One commit from the player: every value the SCO has set so far in this session. */
export const scormCommitSchema = z.object({
  sessionId: z.string().uuid(),
  kind: z.enum(['commit', 'terminate', 'unload']),
  values: z
    .record(z.string().max(255), z.string().max(65536))
    .refine((v) => Object.keys(v).length <= SCORM_LIMITS.commitKeys, `At most ${SCORM_LIMITS.commitKeys} values`),
});
export type ScormCommitInput = z.infer<typeof scormCommitSchema>;

export type ScormMode = 'normal' | 'review' | 'browse';

/** What the server hands the API object in the package frame (inlined into each launched page). */
export interface ScormBoot {
  version: ScormVersion;
  mode: ScormMode;
  sessionId: string;
  model: CmiDef[];
  /** Read-only values: entry, credit, learner name, total time and so on. */
  ro: Record<string, string>;
  /** Values saved from earlier sessions of this attempt. */
  values: Record<string, string>;
  /** Milliseconds between the last change and an automatic commit. */
  debounceMs: number;
  /**
   * Origin of the player page. The sandboxed frame's own origin is opaque ("null"), so messages are
   * addressed to this origin explicitly; the frame-ancestors rule already limits the parent to it.
   */
  parentOrigin: string;
}

export interface ScormLaunch {
  mode: ScormMode;
  attemptId: string | null;
  sessionId: string;
  /** Same-host address of the launch page, valid until `expiresAt`. */
  launchUrl: string;
  expiresAt: string;
}

export interface ScormCommitResult {
  saved: boolean;
  completion: ScormOutcome['completion'];
  success: ScormOutcome['success'];
  scorePct: number | null;
  /** Enrollment state after this commit. */
  status: string;
  progressPct: number;
  /** True when this commit passed the course. */
  completed: boolean;
  /** True when this commit closed the attempt. */
  attemptClosed: boolean;
  /**
   * True when the package reported a pass faster than the company minimum time (TD-SC8, ADR-029): the
   * attempt waits in the review queue and the learner sees "Your result is being checked".
   */
  held: boolean;
  /** Values the server refused (unknown element, read-only, wrong type). */
  dropped: number;
}

/** The SCORM part of a learner's course screen. */
export interface LearnerScormInfo {
  version: ScormVersion;
  title: string;
  passingScore: number | null;
  attemptsUsed: number;
  allowedAttempts: number | null;
  openAttemptId: string | null;
  /** What the launch button does now; null when it cannot launch (see `lockedReason`). */
  action: 'start' | 'resume' | 'review' | null;
  lockedReason: string | null;
  /** The last attempt passed too fast and is waiting for a reviewer (ADR-029). */
  underReview: boolean;
  last: { completion: string; success: string; scorePct: number | null; totalSeconds: number } | null;
}

// ---- Settings → SCORM minimum time (TD-SC8, ADR-029) ----

/** Default company minimum time for a SCORM pass, in minutes. 0 turns the check off. */
export const SCORM_MIN_PASS_MINUTES_DEFAULT = 10;
export const SCORM_MIN_PASS_MINUTES_MAX = 240;

export const scormSettingsSchema = z.object({
  minPassMinutes: z
    .number()
    .int('Whole minutes only')
    .min(0, 'At least 0 minutes (0 turns the check off)')
    .max(SCORM_MIN_PASS_MINUTES_MAX, `At most ${SCORM_MIN_PASS_MINUTES_MAX} minutes`),
});
export type ScormSettingsInput = z.infer<typeof scormSettingsSchema>;

export interface ScormSettingsView {
  /** A pass reported faster than this (measured on the server) waits for review. 0 = off. */
  minPassMinutes: number;
  defaultMinPassMinutes: number;
}

/** The reason shown in the review queue for a SCORM pass held for time. */
export function scormFastPassReason(serverSeconds: number, minPassMinutes: number): string {
  const minutes = Math.floor(serverSeconds / 60);
  const took = minutes < 1 ? 'under 1 min' : `${minutes} min`;
  return `Finished in ${took}, under the company minimum of ${minPassMinutes} min`;
}

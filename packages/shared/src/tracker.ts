import { z } from 'zod';

/**
 * Resource tracker sync and sign-in (ADR-033, ADR-034): what the admin panel shows and sends.
 * Off by default; each part is turned on in the settings file.
 */

export type TrackerSwitchState = 'off' | 'on' | 'incomplete';

export interface TrackerSettingsView {
  sync: TrackerSwitchState;
  signIn: TrackerSwitchState;
  /** Plain reasons when a part is incomplete. */
  problems: string[];
  /** The tracker address as protocol, host, port and path; never the key. */
  address: string | null;
  keySet: boolean;
  emailDomain: string;
  nearMinutes: number;
  fullMinutes: number;
  weeksBack: number;
  weeksAhead: number;
  backfillFrom: string;
  /** Lower case. */
  countedStatuses: string[];
}

export const TRACKER_PROBLEM_KINDS = [
  'UNMATCHED_TRACKER_PERSON',
  'MATCHED_BY_EMPLOYEE_ID',
  'NOT_IN_TRACKER',
  'TRACKER_LEAVER',
  'DUPLICATE_BOOKING',
  'OVER_ALLOCATED',
  'NOT_COUNTED',
  'HELD',
  'CAPACITY_DIFFERENCE',
  'MANAGER_DIFFERENCE',
  'MODEL_UNKNOWN',
  'DUPLICATE_HOLIDAY',
  'TRAINING_ON_NEW_HOLIDAY',
  'WEEK_FAILED',
] as const;
export type TrackerProblemKind = (typeof TRACKER_PROBLEM_KINDS)[number];

/** Plain titles for the problem list. */
export const TRACKER_PROBLEM_TITLES: Record<TrackerProblemKind, string> = {
  UNMATCHED_TRACKER_PERSON: 'In the tracker, no SkillForge account',
  MATCHED_BY_EMPLOYEE_ID: 'Matched by employee ID, not email',
  NOT_IN_TRACKER: 'In SkillForge, not in the tracker',
  TRACKER_LEAVER: 'Inactive in the tracker',
  DUPLICATE_BOOKING: 'Same project booked twice on one day',
  OVER_ALLOCATED: 'Booked for more than the working day',
  NOT_COUNTED: 'Booking on a project status that does not count',
  HELD: 'Held (tentative) booking',
  CAPACITY_DIFFERENCE: 'Working hours differ',
  MANAGER_DIFFERENCE: 'Manager differs',
  MODEL_UNKNOWN: 'Employment model not recognised',
  DUPLICATE_HOLIDAY: 'Two holidays on one date in the tracker',
  TRAINING_ON_NEW_HOLIDAY: 'Training planned on a new holiday',
  WEEK_FAILED: 'A week could not be saved',
};

export interface TrackerProblem {
  kind: TrackerProblemKind;
  email: string | null;
  name: string | null;
  date: string | null;
  detail: string;
}

export type TrackerRunKind = 'NEAR' | 'FULL' | 'MANUAL' | 'BACKFILL';
export type TrackerRunStatus = 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'BRAKED';

export interface TrackerRunSummary {
  id: string;
  kind: TrackerRunKind;
  windowFrom: string;
  windowTo: string;
  status: TrackerRunStatus;
  startedAt: string;
  finishedAt: string | null;
  /** Name of the admin who started it; null for the worker. */
  startedBy: string | null;
  counts: Record<string, number>;
  problemCount: number;
  error: string | null;
}

export interface TrackerHolidayComparison {
  trackerOnly: { date: string; name: string }[];
  skillforgeOnly: { date: string; name: string }[];
  differentName: { date: string; tracker: string; skillforge: string }[];
}

export interface TrackerSyncStateView {
  paused: boolean;
  pausedAt: string | null;
  holidaysAdoptedAt: string | null;
  keyRefusedAt: string | null;
  retryAfter: string | null;
  backfill: { next: string; until: string } | null;
  lastSuccessAt: string | null;
  consecutiveFailures: number;
  /** Three or more runs in a row failed, or the key was refused. */
  failing: boolean;
  brakeOverride: boolean;
}

export interface TrackerSyncOverview {
  settings: TrackerSettingsView;
  state: TrackerSyncStateView;
  /** Newest first, at most 10. */
  runs: TrackerRunSummary[];
  /** Problems of the newest finished run (at most 500). */
  problems: TrackerProblem[];
  /** From the newest run that compared holidays; null before the first. */
  holidayComparison: TrackerHolidayComparison | null;
  /** People a Super Admin marked as local accounts (ADR-034). */
  localAccounts: { id: string; fullName: string; email: string }[];
}

export const trackerLocalAccountSchema = z
  .object({ email: z.string().trim().toLowerCase().email().max(190), local: z.boolean() })
  .strict();
export type TrackerLocalAccountInput = z.infer<typeof trackerLocalAccountSchema>;

export const trackerBackfillSchema = z.object({ overwrite: z.boolean().default(false) }).strict();
export type TrackerBackfillInput = z.infer<typeof trackerBackfillSchema>;

export interface HolidaySourceResponse {
  /** True while the tracker sync is on: the holiday screen is read-only (ADR-033). */
  managedByTracker: boolean;
  /** When a Super Admin adopted the tracker's list; null while holidays are only compared. */
  adoptedAt: string | null;
}

/** Shown in the Weekly Matrix while the sync is on. */
export interface TrackerDataAge {
  /** Last successful run; null before the first. */
  asOf: string | null;
  /** True when the last successful run is older than three near-run intervals. */
  stale: boolean;
}

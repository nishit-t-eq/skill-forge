import type { BlockKind, MatrixSummary } from './matrix';
import type { WorkMissing } from './matrix-views';
import type { PasswordStatus } from './passwords';
import type { RoleCode } from './permissions';

export interface SessionUser {
  id: string;
  tenantId: string;
  email: string;
  fullName: string;
  roles: RoleCode[];
  permissions: string[];
  /** The company's IANA time zone: business dates (today, due, overdue, the matrix week) use it (ADR-030). */
  companyTimeZone: string;
}

export interface MatrixBlock {
  kind: BlockKind;
  title: string;
  hours: number;
  status?: 'PLANNED' | 'IN_PROGRESS' | 'COMPLETED' | 'SKIPPED';
  blockType?: 'LEARNING' | 'PRACTICE' | 'EXAM' | 'REVIEW';
  progressPct?: number;
  /** Learning blocks: the enrollment, to open its course details and attempt history. */
  enrollmentId?: string;
  /** Learning blocks: set when the block is marked done or its course has been passed. */
  completed?: boolean;
}

export interface MatrixDay {
  date: string;
  blocks: MatrixBlock[];
  /** 8 on a working day, 0 on a public holiday. */
  capacityHours: number;
  /** Name of the public holiday, or null on a working day. */
  holiday: string | null;
  /** Bench hours left after project and training blocks. */
  freeHours: number;
  /** Hours booked beyond capacity; the manager should re-plan this day. */
  overbookedHours: number;
  /**
   * Things shown on the day that do not use its time (ADR-033): holds and bookings on project statuses
   * that do not count, and leave that is requested but not approved. Only present when there are some.
   */
  markers?: MatrixMarker[];
  /** Approved leave from the resource tracker that lowered this day's capacity. Only present when there is some. */
  leave?: { portion: 'FULL' | 'HALF' };
}

export interface MatrixMarker {
  kind: 'HELD' | 'NOT_COUNTED' | 'LEAVE_REQUESTED';
  /** Project name for HELD and NOT_COUNTED; "Leave requested" or "Half-day leave requested". */
  title: string;
  /** Hours the booking would take; 0 for leave requests. */
  hours: number;
  /** Why it does not count, e.g. "Held until 2027-02-05" or "Project On Hold". */
  note: string | null;
}

export interface MatrixRow {
  user: { id: string; fullName: string; email: string; techStack: string | null; resourceModel: string };
  manager: { id: string; fullName: string } | null;
  days: MatrixDay[];
  summary: MatrixSummary;
  hasOverdue: boolean;
  /** The tracker sync is on but this week's work is not known for this person (ADR-035). */
  workMissing?: WorkMissing;
}

/** One row of `GET /users`. */
export interface UserListItem {
  id: string;
  email: string;
  fullName: string;
  jobTitle: string | null;
  techStack: string | null;
  resourceModel: string;
  status: string;
  managerName: string | null;
  department: string | null;
  /** Working hours in force today, Monday to Friday. */
  workHours: number[];
  /** Password sign-in state (ADR-015); only sent to people who manage users. */
  passwordStatus?: PasswordStatus;
}

export interface WorkPattern {
  id: string;
  effectiveFrom: string;
  /** Hours for Monday to Friday. */
  hours: number[];
  createdAt: string;
}

export interface WorkPatternsResponse {
  /** Hours in force today (the default 8/8/8/8/8 when no pattern applies). */
  current: number[];
  /** Newest first. */
  patterns: WorkPattern[];
}

/** One employee's effort-based plan (spec 4.8). */
export interface EffortPreview {
  userId: string;
  fullName: string;
  requiredHours: number;
  scheduledHours: number;
  shortfallHours: number;
  /** Day the last required hour is booked; null when no bench time was found. */
  finishDate: string | null;
  /** Last day searched (26 weeks from the start). */
  searchedUntil: string | null;
  bookedDays: number;
  /** The finish date is after the optional due date. Assigning is still allowed. */
  lateForDue: boolean;
}

export interface AssignmentPreviewResponse {
  bundleTitle: string;
  requiredHours: number;
  optionalHours: number;
  results: EffortPreview[];
}

export interface AssignmentResult extends EffortPreview {
  assignmentId: string;
}

export interface CreateAssignmentResponse {
  assignmentIds: string[];
  results: AssignmentResult[];
}

export interface PublicHoliday {
  id: string;
  date: string;
  name: string;
}

export interface WeeklyMatrixResponse {
  weekStart: string;
  days: string[];
  /** Public holidays that fall in this week. */
  holidays: PublicHoliday[];
  rows: MatrixRow[];
  filters: { stacks: string[]; managers: { id: string; fullName: string }[] };
  /** Off: project bookings and leave are not read from the tracker, so free hours are an upper limit (ADR-035). */
  trackerSyncOn: boolean;
  /** Present only while the resource tracker sync is on (ADR-033): how old the tracker data is. */
  trackerData?: { asOf: string | null; stale: boolean };
}

export interface BundleSummary {
  id: string;
  title: string;
  description: string | null;
  targetStack: string | null;
  /** In bundle order, with each course's current published version. */
  courses: { id: string; title: string; moduleType: string | null; estimatedHours: number | null; isRequired: boolean }[];
  /** Sum of the required courses' estimated hours (spec 4.7). */
  requiredHours: number;
  optionalHours: number;
  /** Required courses with no estimated hours: the bundle cannot be scheduled by effort until they have some. */
  coursesMissingHours: number;
  activeAssignments: number;
}

export interface MyAssignment {
  id: string;
  bundleTitle: string;
  reason: string;
  dueDate: string | null;
  status: string;
  progressPct: number;
  courses: { courseId: string; enrollmentId: string; title: string; moduleType: string; status: string; progressPct: number }[];
}

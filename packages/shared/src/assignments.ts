import { z } from 'zod';
import { MAX_DAY_HOURS } from './matrix';
import { calendarDate } from './schemas';

/** The Assignments page (ADR-030 item 3): list, cancel, change dates or hours, reassign, mark complete. */

export const ASSIGNMENT_STATUSES = ['ACTIVE', 'COMPLETED', 'CANCELLED', 'EXPIRED'] as const;
export type AssignmentStatusCode = (typeof ASSIGNMENT_STATUSES)[number];

/** Status filter: a stored status, or OVERDUE (active and past its due date). */
export const ASSIGNMENT_STATUS_FILTERS = [...ASSIGNMENT_STATUSES, 'OVERDUE'] as const;
export type AssignmentStatusFilter = (typeof ASSIGNMENT_STATUS_FILTERS)[number];

export const ASSIGNMENT_STATUS_LABELS: Record<AssignmentStatusFilter, string> = {
  ACTIVE: 'Active',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  EXPIRED: 'Expired',
  OVERDUE: 'Overdue',
};

export const ASSIGNMENT_NOTE_MIN = 3;
export const ASSIGNMENT_REASON_MAX = 500;
export const ASSIGNMENT_NOTE_MAX = 1000;

const uuid = z.string().uuid();
const optionalUuid = z.preprocess((v) => (v === '' ? undefined : v), uuid.optional());
const optionalDate = z.preprocess((v) => (v === '' ? undefined : v), calendarDate.optional());

export const listAssignmentsQuerySchema = z
  .object({
    /** Person: name, email or employee code (contains). */
    q: z.string().trim().max(100).optional(),
    personId: optionalUuid,
    bundleId: optionalUuid,
    /** Assignments that include this course. */
    courseId: optionalUuid,
    /** The assignment this enrollment belongs to (from a Weekly Matrix training block). */
    enrollmentId: optionalUuid,
    status: z.preprocess((v) => (v === '' ? undefined : v), z.enum(ASSIGNMENT_STATUS_FILTERS).optional()),
    dueFrom: optionalDate,
    dueTo: optionalDate,
    /** People whose manager is this person. */
    managerId: optionalUuid,
    departmentId: optionalUuid,
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict()
  .refine((v) => !v.dueFrom || !v.dueTo || v.dueFrom <= v.dueTo, { path: ['dueTo'], message: 'The end of the due date range must be on or after its start.' });
export type ListAssignmentsQuery = z.infer<typeof listAssignmentsQuerySchema>;

const reasonText = (max: number, what: string) =>
  z
    .string()
    .trim()
    .min(ASSIGNMENT_NOTE_MIN, `Write a ${what} of at least ${ASSIGNMENT_NOTE_MIN} characters.`)
    .max(max, `Keep the ${what} under ${max} characters.`);

export const cancelAssignmentSchema = z.object({ reason: reasonText(ASSIGNMENT_REASON_MAX, 'reason') }).strict();
export type CancelAssignmentInput = z.infer<typeof cancelAssignmentSchema>;

/**
 * Change the due date and/or the hours per day, and/or move the start of an assignment that has not
 * started yet. Changing the hours or the start re-plans the remaining bench blocks.
 */
export const changeAssignmentSchema = z
  .object({
    /** null clears the due date. */
    dueDate: calendarDate.nullable().optional(),
    hoursPerDay: z.number().min(0.5).max(MAX_DAY_HOURS).optional(),
    startDate: calendarDate.optional(),
  })
  .strict()
  .refine((v) => v.dueDate !== undefined || v.hoursPerDay !== undefined || v.startDate !== undefined, { message: 'Change the due date, the hours per day or the start date.' });
export type ChangeAssignmentInput = z.infer<typeof changeAssignmentSchema>;

export const reassignAssignmentSchema = z
  .object({
    assigneeId: uuid,
    /** Why it moves; kept as the old assignment's cancel reason. */
    reason: reasonText(ASSIGNMENT_REASON_MAX, 'reason'),
    /** Defaults: today or the old start if later, the old due date, the old hours per day. */
    startDate: calendarDate.optional(),
    dueDate: calendarDate.nullable().optional(),
    hoursPerDay: z.number().min(0.5).max(MAX_DAY_HOURS).optional(),
  })
  .strict();
export type ReassignAssignmentInput = z.infer<typeof reassignAssignmentSchema>;

export const completeAssignmentSchema = z.object({ note: reasonText(ASSIGNMENT_NOTE_MAX, 'note') }).strict();
export type CompleteAssignmentInput = z.infer<typeof completeAssignmentSchema>;

export interface AssignmentPersonRef {
  id: string;
  fullName: string;
}

export interface AssignmentListItem {
  id: string;
  person: AssignmentPersonRef & { email: string; employeeCode: string | null; status: string };
  manager: AssignmentPersonRef | null;
  department: string | null;
  bundle: { id: string; title: string };
  reason: string;
  priority: string;
  status: AssignmentStatusCode;
  startDate: string | null;
  dueDate: string | null;
  /** The day the last planned block falls on. */
  plannedFinish: string | null;
  hoursPerDay: number | null;
  /** Active and past its due date. */
  overdue: boolean;
  assignedBy: AssignmentPersonRef | null;
  createdAt: string;
  progress: { courses: number; passed: number; pct: number };
  cancelled: { reason: string; by: AssignmentPersonRef | null; at: string } | null;
  /** Reassigned: the assignment that took its place. `person` is null when that person is outside the viewer's scope. */
  replacedBy: { id: string; person: AssignmentPersonRef | null } | null;
  /** This assignment was created by reassigning that one. `person` is null when outside the viewer's scope. */
  replaces: { id: string; person: AssignmentPersonRef | null } | null;
  completedManually: { note: string; by: AssignmentPersonRef | null; at: string } | null;
  /** What the viewer may do with this row. */
  can: { cancel: boolean; change: boolean; reassign: boolean; complete: boolean };
}

export interface AssignmentListResponse {
  items: AssignmentListItem[];
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
}

export interface AssignmentFilterOptions {
  /** Active people in the viewer's scope (for the person filter and the reassign picker). */
  people: (AssignmentPersonRef & { email: string })[];
  managers: AssignmentPersonRef[];
  departments: { id: string; name: string }[];
  bundles: { id: string; title: string }[];
  courses: { id: string; title: string }[];
}

/** The result of an action: the row as it is now, plus what was re-planned. */
export interface AssignmentActionResult {
  assignment: AssignmentListItem;
  /** Set by change and reassign: the new plan. */
  plan?: { finishDate: string | null; bookedDays: number; scheduledHours: number; lateForDue: boolean };
  /** Reassign: the new assignment's id. */
  newAssignmentId?: string;
  /** Mark complete: courses set to passed and certificates issued. */
  completedCourses?: number;
  certificatesIssued?: number;
}

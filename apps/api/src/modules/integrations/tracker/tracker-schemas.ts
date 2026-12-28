import { z } from 'zod';

/**
 * The tracker's answers, checked strictly before anything is used (contract version 1,
 * docs/resource-tracker-contract.md). Every field SkillForge uses is typed and bounded; unknown extra fields
 * are dropped, so an additive tracker change does not stop the sync.
 *
 * Structure (the envelope, people, projects, holidays, duplicate ids or emails) is all or nothing. A single
 * booking or leave row outside the contract is set aside and reported instead, so one odd row does not stop the
 * whole sync; the weeks it touches are then left as stored. Too many such rows refuse the whole answer, so a broken
 * tracker cannot empty SkillForge row by row.
 */

export const TRACKER_CONTRACT_VERSION = 1;
const MAX_ROWS = 20_000;
/** More rejected booking and leave rows than this (and more than REJECT_MAX_SHARE of them) refuse the answer. */
export const REJECT_MAX_ROWS = 10;
export const REJECT_MAX_SHARE = 0.05;

/** A real calendar date: 2026-02-30 is refused, not read as 2 March (security review I3). */
export function isRealDate(v: string): boolean {
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date YYYY-MM-DD').refine(isRealDate, 'must be a real date');
const id = z.number().int().positive();
const email = z.string().trim().toLowerCase().email().max(190);

export const trackerPersonSchema = z.object({
  id,
  email,
  employee_id: z.string().trim().max(64).nullable(),
  full_name: z.string().max(255),
  employment_model: z.string().trim().max(64).nullable(),
  daily_capacity_hours: z.number().min(0).max(24),
  is_active: z.boolean(),
  reporting_manager_email: email.nullable(),
});

export const trackerProjectSchema = z.object({
  id,
  name: z.string().trim().min(1).max(255),
  client_name: z.string().trim().max(255).nullable(),
  status: z.string().trim().max(40),
  billing_type: z.enum(['BILLABLE', 'INTERNAL']),
});

export const trackerAllocationSchema = z
  .object({
    id,
    resource_id: id,
    project_id: id,
    start_date: ymd,
    end_date: ymd,
    /** Not used: hours are the percentage of the tracker's day, as on the tracker's Bench Board. */
    allocated_hours: z.number().nullable().catch(null),
    /** Share of the person's tracker day; above 100 is real over-booking (10 h on an 8 h day is 125). Empty or 0 counts as 100, as in the tracker. */
    allocation_percentage: z.number().min(0).max(1000).nullable(),
    booking_status: z.enum(['CONFIRMED', 'TENTATIVE']),
    hold_until: ymd.nullable(),
    is_billable: z.boolean(),
  })
  .refine((a) => a.start_date <= a.end_date, 'start_date is after end_date');

export const trackerLeaveSchema = z.object({
  id,
  resource_id: id,
  date: ymd,
  leave_type: z.enum(['FULL_DAY', 'HALF_DAY']),
  status: z.enum(['APPROVED', 'PENDING']),
});

export type TrackerAllocation = z.infer<typeof trackerAllocationSchema>;
export type TrackerLeave = z.infer<typeof trackerLeaveSchema>;

export const trackerHolidaySchema = z.object({ id, date: ymd, name: z.string().trim().min(1).max(255) });

export interface TrackerRejectedRow {
  list: 'allocations' | 'leaves';
  id: number | null;
  /** The person, when the row names one that is in the answer. */
  resourceId: number | null;
  /** The dates the row covers, when they are readable; null means "any date in the range". */
  from: string | null;
  to: string | null;
  reason: string;
}

const positiveInt = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null);
const realDate = (v: unknown): string | null => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && isRealDate(v) ? v : null);

export const trackerPlanSchema = z
  .object({
    contract_version: z.literal(TRACKER_CONTRACT_VERSION, { errorMap: () => ({ message: `the tracker answers a different contract version (SkillForge expects ${TRACKER_CONTRACT_VERSION})` }) }),
    generated_at: z.string().datetime({ offset: true }),
    timezone: z.string().min(1).max(64),
    range: z.object({ from: ymd, to: ymd }),
    change_marker: z.object({ audit_max_id: z.number().int().nonnegative().nullable(), holidays_count: z.number().int().nonnegative() }),
    people: z.array(trackerPersonSchema).max(MAX_ROWS),
    projects: z.array(trackerProjectSchema).max(MAX_ROWS),
    allocations: z.array(z.unknown()).max(MAX_ROWS),
    leaves: z.array(z.unknown()).max(MAX_ROWS),
    holidays: z.array(trackerHolidaySchema).max(MAX_ROWS),
  })
  .transform((plan, ctx) => {
    const people = new Set(plan.people.map((p) => p.id));
    const projects = new Set(plan.projects.map((p) => p.id));
    if (people.size !== plan.people.length) ctx.addIssue({ code: 'custom', path: ['people'], message: 'the same person id appears twice' });
    // The tracker sends one entry per email (it leaves out the older record); two would make sign-in and
    // matching ambiguous, so they refuse the answer.
    const emails = new Set(plan.people.map((p) => p.email));
    if (emails.size !== plan.people.length) ctx.addIssue({ code: 'custom', path: ['people'], message: 'the same email appears twice' });
    if (projects.size !== plan.projects.length) ctx.addIssue({ code: 'custom', path: ['projects'], message: 'the same project id appears twice' });

    const rejected: TrackerRejectedRow[] = [];
    const reject = (list: TrackerRejectedRow['list'], raw: unknown, reason: string, from: unknown, to: unknown) => {
      const r = (raw ?? {}) as Record<string, unknown>;
      const resourceId = positiveInt(r.resource_id);
      const a = realDate(from);
      const b = realDate(to);
      rejected.push({ list, id: positiveInt(r.id), resourceId: resourceId !== null && people.has(resourceId) ? resourceId : null, from: a && b && a <= b ? a : null, to: a && b && a <= b ? b : null, reason });
    };
    const allocations: TrackerAllocation[] = [];
    for (const raw of plan.allocations) {
      const r = (raw ?? {}) as Record<string, unknown>;
      const parsed = trackerAllocationSchema.safeParse(raw);
      if (!parsed.success) reject('allocations', raw, describeRowIssues(parsed.error.issues), r.start_date, r.end_date);
      else if (!people.has(parsed.data.resource_id) || !projects.has(parsed.data.project_id)) reject('allocations', raw, 'refers to a person or project not in the answer', r.start_date, r.end_date);
      else allocations.push(parsed.data);
    }
    const leaves: TrackerLeave[] = [];
    for (const raw of plan.leaves) {
      const r = (raw ?? {}) as Record<string, unknown>;
      const parsed = trackerLeaveSchema.safeParse(raw);
      if (!parsed.success) reject('leaves', raw, describeRowIssues(parsed.error.issues), r.date, r.date);
      else if (!people.has(parsed.data.resource_id)) reject('leaves', raw, 'refers to a person not in the answer', r.date, r.date);
      else leaves.push(parsed.data);
    }
    const rows = plan.allocations.length + plan.leaves.length;
    if (rejected.length > REJECT_MAX_ROWS && rejected.length > rows * REJECT_MAX_SHARE) {
      ctx.addIssue({ code: 'custom', path: ['allocations'], message: `${rejected.length} of ${rows} booking and leave rows are outside the contract (first: ${rejected[0]!.list} ${rejected[0]!.id ?? '?'}: ${rejected[0]!.reason})` });
    }
    return { ...plan, allocations, leaves, rejected };
  });
export type TrackerPlan = z.infer<typeof trackerPlanSchema>;
export type TrackerPerson = z.infer<typeof trackerPersonSchema>;

function describeRowIssues(issues: z.ZodIssue[]): string {
  return issues
    .slice(0, 2)
    .map((i) => (i.path.length ? `${i.path.join('.')} ${i.message}` : i.message))
    .join('; ');
}

/** `OK` names the tracker person whose password matched (security review M2); the other answers name nobody. */
export const trackerPasswordCheckSchema = z.discriminatedUnion('result', [
  z.object({ result: z.literal('OK'), person_id: id }),
  z.object({ result: z.enum(['WRONG', 'INACTIVE', 'MUST_CHANGE']) }),
]);
export type TrackerPasswordAnswer = { result: 'OK'; personId: number } | { result: 'WRONG' | 'INACTIVE' | 'MUST_CHANGE' };
export type TrackerPasswordResult = TrackerPasswordAnswer['result'];

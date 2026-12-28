import { z } from 'zod';

/**
 * The tracker's answers, checked strictly before anything is used (contract version 1,
 * docs/resource-tracker-contract.md). Every field SkillForge uses is typed and bounded; unknown extra fields
 * are dropped, so an additive tracker change does not stop the sync.
 */

export const TRACKER_CONTRACT_VERSION = 1;
const MAX_ROWS = 20_000;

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
    allocated_hours: z.number().min(0).max(24).nullable(),
    allocation_percentage: z.number().min(0).max(100),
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

export const trackerHolidaySchema = z.object({ id, date: ymd, name: z.string().trim().min(1).max(255) });

export const trackerPlanSchema = z
  .object({
    contract_version: z.literal(TRACKER_CONTRACT_VERSION, { errorMap: () => ({ message: `the tracker answers a different contract version (SkillForge expects ${TRACKER_CONTRACT_VERSION})` }) }),
    generated_at: z.string().datetime({ offset: true }),
    timezone: z.string().min(1).max(64),
    range: z.object({ from: ymd, to: ymd }),
    change_marker: z.object({ audit_max_id: z.number().int().nonnegative().nullable(), holidays_count: z.number().int().nonnegative() }),
    people: z.array(trackerPersonSchema).max(MAX_ROWS),
    projects: z.array(trackerProjectSchema).max(MAX_ROWS),
    allocations: z.array(trackerAllocationSchema).max(MAX_ROWS),
    leaves: z.array(trackerLeaveSchema).max(MAX_ROWS),
    holidays: z.array(trackerHolidaySchema).max(MAX_ROWS),
  })
  .superRefine((plan, ctx) => {
    const people = new Set(plan.people.map((p) => p.id));
    const projects = new Set(plan.projects.map((p) => p.id));
    if (people.size !== plan.people.length) ctx.addIssue({ code: 'custom', path: ['people'], message: 'the same person id appears twice' });
    const emails = new Set(plan.people.map((p) => p.email));
    if (emails.size !== plan.people.length) ctx.addIssue({ code: 'custom', path: ['people'], message: 'the same email appears twice' });
    if (projects.size !== plan.projects.length) ctx.addIssue({ code: 'custom', path: ['projects'], message: 'the same project id appears twice' });
    const bad = plan.allocations.find((a) => !people.has(a.resource_id) || !projects.has(a.project_id));
    if (bad) ctx.addIssue({ code: 'custom', path: ['allocations'], message: `booking ${bad.id} refers to a person or project not in the answer` });
    const badLeave = plan.leaves.find((l) => !people.has(l.resource_id));
    if (badLeave) ctx.addIssue({ code: 'custom', path: ['leaves'], message: `leave ${badLeave.id} refers to a person not in the answer` });
  });
export type TrackerPlan = z.infer<typeof trackerPlanSchema>;
export type TrackerPerson = z.infer<typeof trackerPersonSchema>;
export type TrackerAllocation = z.infer<typeof trackerAllocationSchema>;
export type TrackerLeave = z.infer<typeof trackerLeaveSchema>;

/** `OK` names the tracker person whose password matched (security review M2); the other answers name nobody. */
export const trackerPasswordCheckSchema = z.discriminatedUnion('result', [
  z.object({ result: z.literal('OK'), person_id: id }),
  z.object({ result: z.enum(['WRONG', 'INACTIVE', 'MUST_CHANGE']) }),
]);
export type TrackerPasswordAnswer = { result: 'OK'; personId: number } | { result: 'WRONG' | 'INACTIVE' | 'MUST_CHANGE' };
export type TrackerPasswordResult = TrackerPasswordAnswer['result'];

import { z } from 'zod';
import { MAX_DAY_HOURS, WORKING_DAYS } from './matrix';

export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');

export const devLoginSchema = z.object({ email: z.string().email().max(190) });

export const matrixQuerySchema = z.object({
  weekStart: isoDate.optional(),
  stack: z.string().max(120).optional(),
  managerId: z.string().uuid().optional(),
  status: z.enum(['ALL', 'BENCH_ONLY', 'IN_PROGRESS', 'OVERDUE']).default('ALL'),
  q: z.string().max(100).optional(),
});
export type MatrixQuery = z.infer<typeof matrixQuerySchema>;

export const ASSIGNMENT_REASONS = ['BENCH', 'SKILL_GAP', 'MANDATORY', 'ONBOARDING', 'CUSTOM'] as const;

export const createAssignmentSchema = z
  .object({
    assigneeIds: z.array(z.string().uuid()).min(1).max(200),
    bundleId: z.string().uuid(),
    reason: z.enum(ASSIGNMENT_REASONS),
    priority: z.enum(['LOW', 'NORMAL', 'HIGH']).default('NORMAL'),
    startDate: isoDate,
    /** Optional target. Scheduling runs until the course hours are covered; a later finish only warns (spec 4.8). */
    dueDate: isoDate.nullable().optional(),
    hoursPerDay: z.number().min(0.5).max(MAX_DAY_HOURS),
  })
  .refine((v) => !v.dueDate || v.dueDate >= v.startDate, { message: 'Due date must be on or after start date', path: ['dueDate'] });
export type CreateAssignmentInput = z.infer<typeof createAssignmentSchema>;

/** Finish-date preview for the assign drawer: same inputs, nothing is saved. */
export const previewAssignmentSchema = createAssignmentSchema;
export type PreviewAssignmentInput = CreateAssignmentInput;

export const resourceSyncSchema = z.object({
  records: z
    .array(
      z.object({
        employee_email: z.string().email(),
        week_start: isoDate,
        model: z.enum(['DEDICATED', 'FLOATING', 'BENCH', 'UNASSIGNED']),
        deployed_hours: z.number().min(0).max(80).optional(),
        bench_hours: z.number().min(0).max(80).optional(),
        daily_allocations: z
          .array(z.object({ date: isoDate, project: z.string().min(1).max(150), hours: z.number().positive().max(24) }))
          .max(100),
      }),
    )
    .min(1)
    .max(500),
});
export type ResourceSyncInput = z.infer<typeof resourceSyncSchema>;

/** A real calendar date (rejects values such as 2026-02-30). */
export const calendarDate = isoDate.refine((v) => {
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}, 'Not a valid date');

export const createHolidaySchema = z.object({
  date: calendarDate,
  name: z.string().trim().min(1).max(120),
});
export type CreateHolidayInput = z.infer<typeof createHolidaySchema>;

export const holidayQuerySchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100).optional(),
});

const dayHours = z
  .number()
  .min(0)
  .max(MAX_DAY_HOURS)
  .refine((h) => Number.isInteger(h * 4), 'Use steps of 0.25 hours');

/** ADR-009: an employee's working hours for Monday to Friday, applied from `effectiveFrom`. */
export const workPatternSchema = z.object({
  hours: z.array(dayHours).length(WORKING_DAYS),
  effectiveFrom: calendarDate,
});
export type WorkPatternInput = z.infer<typeof workPatternSchema>;

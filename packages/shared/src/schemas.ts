import { z } from 'zod';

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
    dueDate: isoDate,
    hoursPerDay: z.number().positive().max(12),
  })
  .refine((v) => v.dueDate >= v.startDate, { message: 'Due date must be on or after start date', path: ['dueDate'] });
export type CreateAssignmentInput = z.infer<typeof createAssignmentSchema>;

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

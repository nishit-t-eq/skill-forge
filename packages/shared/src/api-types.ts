import type { BlockKind, MatrixSummary } from './matrix';
import type { RoleCode } from './permissions';

export interface SessionUser {
  id: string;
  tenantId: string;
  email: string;
  fullName: string;
  roles: RoleCode[];
  permissions: string[];
}

export interface MatrixBlock {
  kind: BlockKind;
  title: string;
  hours: number;
  status?: 'PLANNED' | 'IN_PROGRESS' | 'COMPLETED' | 'SKIPPED';
  blockType?: 'LEARNING' | 'PRACTICE' | 'EXAM' | 'REVIEW';
  progressPct?: number;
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
}

export interface MatrixRow {
  user: { id: string; fullName: string; email: string; techStack: string | null; resourceModel: string };
  manager: { id: string; fullName: string } | null;
  days: MatrixDay[];
  summary: MatrixSummary;
  hasOverdue: boolean;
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
}

export interface BundleSummary {
  id: string;
  title: string;
  description: string | null;
  targetStack: string | null;
  courses: { id: string; title: string; moduleType: string | null }[];
}

export interface MyAssignment {
  id: string;
  bundleTitle: string;
  reason: string;
  dueDate: string | null;
  status: string;
  progressPct: number;
  courses: { courseId: string; title: string; moduleType: string; status: string; progressPct: number }[];
}

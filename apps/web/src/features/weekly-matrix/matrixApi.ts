import type {
  AssignmentPreviewResponse,
  BundleSummary,
  CreateAssignmentInput,
  CreateAssignmentResponse,
  MatrixFilterOptions,
  MonthlyMatrixResponse,
  PersonOverview,
  WeeklyMatrixResponse,
} from '@skillforge/shared';
import { api } from '@/lib/apiClient';

export const MATRIX_STATUSES = [
  { value: 'ALL', label: 'All statuses' },
  { value: 'BENCH_ONLY', label: 'Bench only' },
  { value: 'IN_PROGRESS', label: 'In progress' },
  { value: 'OVERDUE', label: 'Overdue' },
  { value: 'FLAGGED', label: 'Flagged' },
] as const;
export type MatrixStatus = (typeof MATRIX_STATUSES)[number]['value'];

/** Which blocks are drawn. Hours, bench time and overbooking always count both. */
export const MATRIX_SHOW = [
  { value: 'both', label: 'Work and learning' },
  { value: 'work', label: 'Work only' },
  { value: 'learning', label: 'Learning only' },
] as const;
export type MatrixShow = (typeof MATRIX_SHOW)[number]['value'];
export type MatrixView = 'week' | 'month';

export interface MatrixFilters {
  view: MatrixView;
  weekStart: string;
  month: string;
  show: MatrixShow;
  stack: string;
  managerId: string;
  status: MatrixStatus;
  courseId: string;
  bundleId: string;
  q: string;
}

/** The filters on people, as every matrix route takes them. */
const peopleQuery = (f: MatrixFilters) => ({ stack: f.stack, managerId: f.managerId, status: f.status, courseId: f.courseId, bundleId: f.bundleId, q: f.q.trim() });

export const weekQuery = (f: MatrixFilters) => ({ weekStart: f.weekStart, ...peopleQuery(f) });
export const monthQuery = (f: MatrixFilters) => ({ month: f.month, ...peopleQuery(f) });

/** The week or month on screen. */
export type MatrixPeriod = { weekStart: string } | { month: string };
export const periodOf = (f: MatrixFilters): MatrixPeriod => (f.view === 'month' ? { month: f.month } : { weekStart: f.weekStart });

export const matrixKeys = {
  all: ['matrix'] as const,
  week: (f: MatrixFilters) => ['matrix', 'week', weekQuery(f)] as const,
  month: (f: MatrixFilters) => ['matrix', 'month', monthQuery(f)] as const,
  options: (period: MatrixPeriod) => ['matrix', 'filter-options', period] as const,
  person: (id: string) => ['matrix', 'person', id] as const,
};

export const fetchWeeklyMatrix = (f: MatrixFilters, signal?: AbortSignal) => api.get<WeeklyMatrixResponse>('/matrix/weekly', weekQuery(f), signal);
export const fetchMonthlyMatrix = (f: MatrixFilters, signal?: AbortSignal) => api.get<MonthlyMatrixResponse>('/matrix/monthly', monthQuery(f), signal);
export const fetchMatrixOptions = (period: MatrixPeriod, signal?: AbortSignal) => api.get<MatrixFilterOptions>('/matrix/filter-options', { ...period }, signal);
export const fetchPersonOverview = (id: string, signal?: AbortSignal) => api.get<PersonOverview>(`/matrix/people/${id}/overview`, undefined, signal);

export const fetchBundles = (signal?: AbortSignal): Promise<BundleSummary[]> =>
  api.get<BundleSummary[]>('/bundles', undefined, signal);

export const previewAssignments = (input: CreateAssignmentInput, signal?: AbortSignal): Promise<AssignmentPreviewResponse> =>
  api.post<AssignmentPreviewResponse>('/assignments/preview', input, { signal });

export const createAssignments = (input: CreateAssignmentInput): Promise<CreateAssignmentResponse> =>
  api.post<CreateAssignmentResponse>('/assignments', input);

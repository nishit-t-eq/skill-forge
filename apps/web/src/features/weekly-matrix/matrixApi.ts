import type {
  AssignmentPreviewResponse,
  BundleSummary,
  CreateAssignmentInput, CreateAssignmentResponse, WeeklyMatrixResponse } from '@skillforge/shared';
import { api } from '@/lib/apiClient';

export const MATRIX_STATUSES = [
  { value: 'ALL', label: 'All statuses' },
  { value: 'BENCH_ONLY', label: 'Bench only' },
  { value: 'IN_PROGRESS', label: 'In progress' },
  { value: 'OVERDUE', label: 'Overdue' },
] as const;
export type MatrixStatus = (typeof MATRIX_STATUSES)[number]['value'];

export interface MatrixFilters {
  weekStart: string;
  stack: string;
  managerId: string;
  status: MatrixStatus;
  q: string;
}

export const matrixKeys = {
  all: ['matrix'] as const,
  week: (f: MatrixFilters) => ['matrix', f] as const,
};

export function fetchWeeklyMatrix(f: MatrixFilters, signal?: AbortSignal): Promise<WeeklyMatrixResponse> {
  return api.get<WeeklyMatrixResponse>(
    '/matrix/weekly',
    { weekStart: f.weekStart, stack: f.stack, managerId: f.managerId, status: f.status, q: f.q.trim() },
    signal,
  );
}

export const fetchBundles = (signal?: AbortSignal): Promise<BundleSummary[]> =>
  api.get<BundleSummary[]>('/bundles', undefined, signal);

export const previewAssignments = (input: CreateAssignmentInput, signal?: AbortSignal): Promise<AssignmentPreviewResponse> =>
  api.post<AssignmentPreviewResponse>('/assignments/preview', input, { signal });

export const createAssignments = (input: CreateAssignmentInput): Promise<CreateAssignmentResponse> =>
  api.post<CreateAssignmentResponse>('/assignments', input);

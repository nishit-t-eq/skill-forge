import type {
  AssignmentActionResult,
  AssignmentFilterOptions,
  AssignmentListResponse,
  CancelAssignmentInput,
  ChangeAssignmentInput,
  CompleteAssignmentInput,
  ReassignAssignmentInput,
} from '@skillforge/shared';
import { api } from '@/lib/apiClient';

export const ASSIGNMENTS_PAGE_SIZE = 25;

/** The filters as they sit in the form; empty strings mean "any". */
export interface AssignmentFilters {
  q: string;
  status: string;
  bundleId: string;
  courseId: string;
  managerId: string;
  departmentId: string;
  dueFrom: string;
  dueTo: string;
}

export const EMPTY_FILTERS: AssignmentFilters = { q: '', status: 'ACTIVE', bundleId: '', courseId: '', managerId: '', departmentId: '', dueFrom: '', dueTo: '' };

export const assignmentKeys = {
  all: ['assignments'] as const,
  list: (filters: AssignmentFilters, page: number) => ['assignments', 'list', filters, page] as const,
  options: ['assignments', 'filter-options'] as const,
  forEnrollment: (enrollmentId: string) => ['assignments', 'enrollment', enrollmentId] as const,
};

function query(filters: AssignmentFilters, page: number): Record<string, string> {
  const out: Record<string, string> = { page: String(page), pageSize: String(ASSIGNMENTS_PAGE_SIZE) };
  for (const [k, v] of Object.entries(filters)) if (v.trim() !== '') out[k] = v.trim();
  return out;
}

export const assignmentsApi = {
  list: (filters: AssignmentFilters, page: number, signal?: AbortSignal) => api.get<AssignmentListResponse>('/assignments', query(filters, page), signal),
  /** The assignment an enrollment belongs to (0 or 1 item), with what the viewer may do. */
  forEnrollment: (enrollmentId: string, signal?: AbortSignal) => api.get<AssignmentListResponse>('/assignments', { enrollmentId, pageSize: '1' }, signal),
  options: (signal?: AbortSignal) => api.get<AssignmentFilterOptions>('/assignments/filter-options', undefined, signal),
  cancel: (id: string, input: CancelAssignmentInput) => api.post<AssignmentActionResult>(`/assignments/${id}/cancel`, input),
  change: (id: string, input: ChangeAssignmentInput) => api.post<AssignmentActionResult>(`/assignments/${id}/change`, input),
  reassign: (id: string, input: ReassignAssignmentInput) => api.post<AssignmentActionResult>(`/assignments/${id}/reassign`, input),
  complete: (id: string, input: CompleteAssignmentInput) => api.post<AssignmentActionResult>(`/assignments/${id}/complete`, input),
};

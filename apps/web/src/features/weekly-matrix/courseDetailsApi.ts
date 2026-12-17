import type { AttemptHistory, SetAttemptLimitInput } from '@skillforge/shared';
import { api } from '@/lib/apiClient';

export const courseDetailsKeys = {
  history: (enrollmentId: string) => ['enrollment-attempts', enrollmentId] as const,
};

export const courseDetailsApi = {
  history: (enrollmentId: string, signal?: AbortSignal) =>
    api.get<AttemptHistory>(`/enrollments/${enrollmentId}/attempts`, undefined, signal),
  setLimit: (enrollmentId: string, input: SetAttemptLimitInput) =>
    api.put<AttemptHistory>(`/enrollments/${enrollmentId}/attempt-limit`, input),
};

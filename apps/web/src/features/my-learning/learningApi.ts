import type { LearnerAttempt, LearnerEnrollment, ProgressReport, ProgressResult } from '@skillforge/shared';
import { api } from '@/lib/apiClient';

export const learningKeys = {
  assignments: ['my-assignments'] as const,
  enrollment: (id: string) => ['my-enrollment', id] as const,
  attempt: (id: string) => ['my-attempt', id] as const,
};

export const learningApi = {
  enrollment: (id: string, signal?: AbortSignal) => api.get<LearnerEnrollment>(`/my/enrollments/${id}`, undefined, signal),
  report: (id: string, report: ProgressReport) => api.post<ProgressResult>(`/my/enrollments/${id}/progress`, report),
  start: (enrollmentId: string) => api.post<LearnerAttempt>(`/my/enrollments/${enrollmentId}/attempts`),
  attempt: (id: string, signal?: AbortSignal) => api.get<LearnerAttempt>(`/my/attempts/${id}`, undefined, signal),
  saveAnswer: (attemptId: string, questionKey: string, optionIds: string[]) =>
    api.put<{ savedAt: string }>(`/my/attempts/${attemptId}/answers/${questionKey}`, { optionIds }),
  submit: (attemptId: string) => api.post<LearnerAttempt>(`/my/attempts/${attemptId}/submit`),
};

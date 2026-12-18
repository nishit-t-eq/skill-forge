import type { AttemptHistory, LearningRecord, SetAttemptLimitInput } from '@skillforge/shared';
import { api } from '@/lib/apiClient';

export const courseDetailsKeys = {
  history: (enrollmentId: string) => ['enrollment-attempts', enrollmentId] as const,
  record: (enrollmentId: string) => ['enrollment-learning-record', enrollmentId] as const,
};

export const courseDetailsApi = {
  history: (enrollmentId: string, signal?: AbortSignal) =>
    api.get<AttemptHistory>(`/enrollments/${enrollmentId}/attempts`, undefined, signal),
  setLimit: (enrollmentId: string, input: SetAttemptLimitInput) =>
    api.put<AttemptHistory>(`/enrollments/${enrollmentId}/attempt-limit`, input),
  /** Flashcards and Guided Learning progress (spec Part 3 section 5.3). */
  record: (enrollmentId: string, signal?: AbortSignal) =>
    api.get<LearningRecord>(`/enrollments/${enrollmentId}/learning-record`, undefined, signal),
};

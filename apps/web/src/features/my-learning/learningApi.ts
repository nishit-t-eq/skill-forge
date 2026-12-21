import type {
  CheckpointTryInput,
  FlashcardAnswer,
  FlashcardAnswerResult,
  FlashcardSessionResponse,
  LearnerAttempt,
  LearnerEnrollment,
  LearnerStepDetail,
  ProgressReport,
  ProgressResult,
  ScormCommitInput,
  ScormCommitResult,
  ScormLaunch,
  StepResult,
} from '@skillforge/shared';
import { api } from '@/lib/apiClient';

export const learningKeys = {
  assignments: ['my-assignments'] as const,
  enrollment: (id: string) => ['my-enrollment', id] as const,
  attempt: (id: string) => ['my-attempt', id] as const,
  step: (enrollmentId: string, key: string) => ['my-step', enrollmentId, key] as const,
};

export const learningApi = {
  enrollment: (id: string, signal?: AbortSignal) => api.get<LearnerEnrollment>(`/my/enrollments/${id}`, undefined, signal),
  report: (id: string, report: ProgressReport) => api.post<ProgressResult>(`/my/enrollments/${id}/progress`, report),
  start: (enrollmentId: string) => api.post<LearnerAttempt>(`/my/enrollments/${enrollmentId}/attempts`),
  attempt: (id: string, signal?: AbortSignal) => api.get<LearnerAttempt>(`/my/attempts/${id}`, undefined, signal),
  saveAnswer: (attemptId: string, questionKey: string, optionIds: string[]) =>
    api.put<{ savedAt: string }>(`/my/attempts/${attemptId}/answers/${questionKey}`, { optionIds }),
  submit: (attemptId: string) => api.post<LearnerAttempt>(`/my/attempts/${attemptId}/submit`),
  flashcardSession: (id: string) => api.post<FlashcardSessionResponse>(`/my/enrollments/${id}/flashcards/session`),
  flashcardAnswer: (id: string, cardKey: string, answer: FlashcardAnswer) =>
    api.post<FlashcardAnswerResult>(`/my/enrollments/${id}/flashcards/answers`, { cardKey, answer }),
  step: (id: string, key: string, signal?: AbortSignal) => api.get<LearnerStepDetail>(`/my/enrollments/${id}/steps/${key}`, undefined, signal),
  stepDone: (id: string, key: string) => api.post<StepResult>(`/my/enrollments/${id}/steps/${key}/done`),
  checkpoint: (id: string, key: string, input: CheckpointTryInput) => api.post<StepResult>(`/my/enrollments/${id}/steps/${key}/checkpoint`, input),
  reflection: (id: string, key: string, text: string) => api.post<StepResult>(`/my/enrollments/${id}/steps/${key}/reflection`, { text }),
  scormLaunch: (id: string) => api.post<ScormLaunch>(`/my/enrollments/${id}/scorm/launch`),
  scormCommit: (attemptId: string, input: ScormCommitInput, keepalive = false) =>
    api.post<ScormCommitResult>(`/my/scorm-attempts/${attemptId}/commit`, input, keepalive ? { keepalive } : {}),
};

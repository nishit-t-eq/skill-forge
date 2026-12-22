import type {
  ClientIntegrityEventInput,
  CheckpointTryInput,
  ExamHeartbeatResult,
  ExamTakeoverResult,
  FlashcardAnswer,
  FlashcardAnswerResult,
  FlashcardSessionResponse,
  LearnerAttempt,
  LearnerEnrollment,
  LearnerStepDetail,
  ProgressReport,
  ProgressResult,
  StartAttemptInput,
  ScormCommitInput,
  ScormCommitResult,
  ScormLaunch,
  StepResult,
  SubmissionFileView,
} from '@skillforge/shared';
import { api, apiRequest, downloadFile } from '@/lib/apiClient';
import { uploadTo, type UploadHandle } from '@/lib/upload';

/** Header that carries a proctored exam tab's session id on answer saves and submit (ADR-024). */
export const EXAM_SESSION_HEADER = 'X-Exam-Session';
const sessionHeaders = (sessionId?: string): Record<string, string> => (sessionId ? { [EXAM_SESSION_HEADER]: sessionId } : {});

export const learningKeys = {
  assignments: ['my-assignments'] as const,
  enrollment: (id: string) => ['my-enrollment', id] as const,
  attempt: (id: string) => ['my-attempt', id] as const,
  step: (enrollmentId: string, key: string) => ['my-step', enrollmentId, key] as const,
};

export const learningApi = {
  enrollment: (id: string, signal?: AbortSignal) => api.get<LearnerEnrollment>(`/my/enrollments/${id}`, undefined, signal),
  report: (id: string, report: ProgressReport) => api.post<ProgressResult>(`/my/enrollments/${id}/progress`, report),
  /** A proctored exam sends the tab's session id and the page's own device check. */
  start: (enrollmentId: string, input?: StartAttemptInput) => api.post<LearnerAttempt>(`/my/enrollments/${enrollmentId}/attempts`, input),
  attempt: (id: string, signal?: AbortSignal) => api.get<LearnerAttempt>(`/my/attempts/${id}`, undefined, signal),
  saveAnswer: (attemptId: string, questionKey: string, optionIds: string[], sessionId?: string) =>
    apiRequest<{ savedAt: string }>(`/my/attempts/${attemptId}/answers/${questionKey}`, { method: 'PUT', body: { optionIds }, headers: sessionHeaders(sessionId) }),
  /** A written answer (Descriptive Exam, Homework): the whole text, saved as the person types. */
  saveText: (attemptId: string, questionKey: string, text: string, sessionId?: string) =>
    apiRequest<{ savedAt: string }>(`/my/attempts/${attemptId}/answers/${questionKey}`, { method: 'PUT', body: { text }, headers: sessionHeaders(sessionId) }),
  /** A Homework hand-in file (ADR-025), sent with upload progress (0 to 1) and a way to cancel it. */
  addFile: (attemptId: string, file: File, onProgress: (fraction: number) => void): UploadHandle<SubmissionFileView> =>
    uploadTo<SubmissionFileView>(`/my/attempts/${attemptId}/files`, file, onProgress),
  removeFile: (attemptId: string, fileId: string) => api.delete(`/my/attempts/${attemptId}/files/${fileId}`),
  downloadFile: (attemptId: string, file: SubmissionFileView) => downloadFile(`/my/attempts/${attemptId}/files/${file.id}`, file.name),
  /** A Homework starter file: a course file, downloaded with the session. */
  downloadStarter: (assetId: string, name: string) => downloadFile(`/assets/${assetId}/file`, name),
  submit: (attemptId: string, sessionId?: string) => api.post<LearnerAttempt>(`/my/attempts/${attemptId}/submit`, undefined, { headers: sessionHeaders(sessionId) }),
  heartbeat: (attemptId: string, sessionId: string, visible: boolean) =>
    api.post<ExamHeartbeatResult>(`/my/attempts/${attemptId}/heartbeat`, { sessionId, visible }),
  /** "Continue here" (ADR-029): moves the proctored exam to this tab's session. */
  takeOver: (attemptId: string, sessionId: string) => api.post<ExamTakeoverResult>(`/my/attempts/${attemptId}/take-over`, { sessionId }),
  events: (attemptId: string, sessionId: string, events: ClientIntegrityEventInput[]) =>
    api.post<void>(`/my/attempts/${attemptId}/events`, { sessionId, events }),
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

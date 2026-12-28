import type {
  GradeInput,
  IntegrityPolicyView,
  IntegrityRules,
  ReviewDecisionInput,
  ReviewDetail,
  ReviewFilter,
  ReviewQueueResponse,
  ReviewSummary,
  ReturnInput,
  ScormSettingsInput,
  ScormSettingsView,
  SubmissionFileView,
} from '@skillforge/shared';
import { api, downloadFile } from '@/lib/apiClient';

export const REVIEW_PAGE_SIZE = 25;

export const reviewKeys = {
  all: ['reviews'] as const,
  queue: (filter: ReviewFilter, page: number) => ['reviews', 'queue', filter, page] as const,
  summary: ['reviews', 'summary'] as const,
  forEnrollment: (enrollmentId: string) => ['reviews', 'enrollment', enrollmentId] as const,
  detail: (attemptId: string) => ['reviews', 'detail', attemptId] as const,
  policy: ['integrity-policy'] as const,
  scormSettings: ['scorm-settings'] as const,
};

export const reviewApi = {
  queue: (filter: ReviewFilter, page: number, signal?: AbortSignal) =>
    api.get<ReviewQueueResponse>('/reviews', { filter, page: String(page), pageSize: String(REVIEW_PAGE_SIZE) }, signal),
  /** The newest attempt of an enrollment that this viewer can open in the review queue (0 or 1 item). */
  forEnrollment: (enrollmentId: string, signal?: AbortSignal) =>
    api.get<ReviewQueueResponse>('/reviews', { filter: 'all', enrollmentId, pageSize: '1' }, signal),
  summary: (signal?: AbortSignal) => api.get<ReviewSummary>('/reviews/summary', undefined, signal),
  detail: (attemptId: string, signal?: AbortSignal) => api.get<ReviewDetail>(`/reviews/${attemptId}`, undefined, signal),
  decide: (attemptId: string, input: ReviewDecisionInput) => api.post<ReviewDetail>(`/reviews/${attemptId}/decision`, input),
  grade: (attemptId: string, input: GradeInput) => api.post<ReviewDetail>(`/reviews/${attemptId}/grade`, input),
  returnForChanges: (attemptId: string, input: ReturnInput) => api.post<ReviewDetail>(`/reviews/${attemptId}/return`, input),
  downloadFile: (attemptId: string, file: SubmissionFileView) => downloadFile(`/reviews/${attemptId}/files/${file.id}`, file.name),
  policy: (signal?: AbortSignal) => api.get<IntegrityPolicyView>('/settings/integrity-policy', undefined, signal),
  savePolicy: (rules: IntegrityRules) => api.put<IntegrityPolicyView>('/settings/integrity-policy', { rules }),
  resetPolicy: () => api.post<IntegrityPolicyView>('/settings/integrity-policy/reset'),
  scormSettings: (signal?: AbortSignal) => api.get<ScormSettingsView>('/settings/scorm', undefined, signal),
  saveScormSettings: (input: ScormSettingsInput) => api.put<ScormSettingsView>('/settings/scorm', input),
};

/** Plain words for statuses on the review screens. */
export const ATTEMPT_STATUS_LABELS: Record<string, string> = {
  NEEDS_REVIEW: 'Under review',
  VOIDED: 'Voided',
  PASSED: 'Passed',
  FAILED: 'Failed',
  IN_PROGRESS: 'In progress',
  GRADING: 'Waiting to grade',
};

export const VERDICT_LABELS: Record<string, string> = {
  CLEAN: 'Clean',
  REVIEW: 'Needs review',
  INVALID: 'Invalid',
};

/**
 * The spec 6.5 disclaimer, shown to reviewers and to the people who set the rules: what the checks can
 * and cannot see.
 */
export const INTEGRITY_DISCLAIMER =
  'These checks discourage casual cheating in a normal web browser. They cannot see a second device, another person in the room, or notes on paper, and a recorded event can have an innocent cause such as a slow network or a laptop going to sleep. Treat them as one piece of evidence, together with the answers and what the person tells you.';

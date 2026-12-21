import type {
  IntegrityPolicyView,
  IntegrityRules,
  ReviewDecisionInput,
  ReviewDetail,
  ReviewFilter,
  ReviewQueueResponse,
  ReviewSummary,
} from '@skillforge/shared';
import { api } from '@/lib/apiClient';

export const REVIEW_PAGE_SIZE = 25;

export const reviewKeys = {
  all: ['reviews'] as const,
  queue: (filter: ReviewFilter, page: number) => ['reviews', 'queue', filter, page] as const,
  summary: ['reviews', 'summary'] as const,
  detail: (attemptId: string) => ['reviews', 'detail', attemptId] as const,
  policy: ['integrity-policy'] as const,
};

export const reviewApi = {
  queue: (filter: ReviewFilter, page: number, signal?: AbortSignal) =>
    api.get<ReviewQueueResponse>('/reviews', { filter, page: String(page), pageSize: String(REVIEW_PAGE_SIZE) }, signal),
  summary: (signal?: AbortSignal) => api.get<ReviewSummary>('/reviews/summary', undefined, signal),
  detail: (attemptId: string, signal?: AbortSignal) => api.get<ReviewDetail>(`/reviews/${attemptId}`, undefined, signal),
  decide: (attemptId: string, input: ReviewDecisionInput) => api.post<ReviewDetail>(`/reviews/${attemptId}/decision`, input),
  policy: (signal?: AbortSignal) => api.get<IntegrityPolicyView>('/settings/integrity-policy', undefined, signal),
  savePolicy: (rules: IntegrityRules) => api.put<IntegrityPolicyView>('/settings/integrity-policy', { rules }),
  resetPolicy: () => api.post<IntegrityPolicyView>('/settings/integrity-policy/reset'),
};

/** Plain words for statuses on the review screens. */
export const ATTEMPT_STATUS_LABELS: Record<string, string> = {
  NEEDS_REVIEW: 'Under review',
  VOIDED: 'Voided',
  PASSED: 'Passed',
  FAILED: 'Failed',
  IN_PROGRESS: 'In progress',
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

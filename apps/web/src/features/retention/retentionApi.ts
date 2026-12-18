import type {
  DeletedBundleItem,
  DeletedCourseItem,
  PurgeJobItem,
  RetentionOverview,
  RetentionPreview,
  RetentionPreviewInput,
  RetentionPurgeInput,
} from '@skillforge/shared';
import { api, downloadFile } from '@/lib/apiClient';

export const retentionKeys = {
  overview: ['retention'] as const,
  deletedCourses: ['deleted', 'courses'] as const,
  deletedBundles: ['deleted', 'bundles'] as const,
};

/** Retention console (ADR-022) and restore of deleted items (spec 11.1). */
export const retentionApi = {
  overview: (signal?: AbortSignal) => api.get<RetentionOverview>('/retention', undefined, signal),
  preview: (input: RetentionPreviewInput) => api.post<RetentionPreview>('/retention/preview', input),
  purge: (input: RetentionPurgeInput) => api.post<PurgeJobItem>('/retention/purge', input),
  receipt: (job: PurgeJobItem) => downloadFile(`/retention/jobs/${job.id}/receipt`, `purge-receipt-${job.cutoffDate}.json`),
  archive: (job: PurgeJobItem) => downloadFile(`/retention/jobs/${job.id}/archive`, job.archiveFileName ?? 'archive.jsonl.gz'),
  deletedCourses: (signal?: AbortSignal) => api.get<DeletedCourseItem[]>('/courses/deleted', undefined, signal),
  deletedBundles: (signal?: AbortSignal) => api.get<DeletedBundleItem[]>('/bundles/deleted', undefined, signal),
  restoreCourse: (id: string) => api.post<unknown>(`/courses/${id}/restore`),
  restoreBundle: (id: string) => api.post<unknown>(`/bundles/${id}/restore`),
};

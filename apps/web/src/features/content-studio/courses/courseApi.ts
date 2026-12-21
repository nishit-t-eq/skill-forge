import type {
  CourseDetail,
  CourseListItem,
  CourseVersionDetail,
  CourseVersionItem,
  CreateCourseInput,
  ScormLaunch,
  UpdateCourseDetailsInput,
  UpdateDraftInput,
} from '@skillforge/shared';
import { api } from '@/lib/apiClient';
import { uploadTo } from '@/lib/upload';

export const courseKeys = {
  all: ['courses'] as const,
  list: () => ['courses', 'list'] as const,
  detail: (id: string) => ['courses', 'detail', id] as const,
  versions: (id: string) => ['courses', 'versions', id] as const,
  version: (id: string, n: number) => ['courses', 'version', id, n] as const,
};

export const courseApi = {
  list: (signal?: AbortSignal) => api.get<CourseListItem[]>('/courses', undefined, signal),
  get: (id: string, signal?: AbortSignal) => api.get<CourseDetail>(`/courses/${id}`, undefined, signal),
  create: (input: CreateCourseInput) => api.post<CourseDetail>('/courses', input),
  updateDetails: (id: string, input: UpdateCourseDetailsInput) => api.put<CourseDetail>(`/courses/${id}`, input),
  saveDraft: (id: string, input: UpdateDraftInput) => api.put<CourseDetail>(`/courses/${id}/draft`, input),
  discard: (id: string) => api.post<CourseDetail>(`/courses/${id}/draft/discard`),
  publish: (id: string) => api.post<CourseDetail>(`/courses/${id}/publish`),
  remove: (id: string) => api.delete(`/courses/${id}`),
  versions: (id: string, signal?: AbortSignal) => api.get<CourseVersionItem[]>(`/courses/${id}/versions`, undefined, signal),
  version: (id: string, n: number, signal?: AbortSignal) => api.get<CourseVersionDetail>(`/courses/${id}/versions/${n}`, undefined, signal),
  /** SCORM package (.zip) for a SCORM course, with upload progress (ADR-026). */
  uploadScorm: (id: string, file: File, onProgress: (fraction: number) => void) => uploadTo<CourseDetail>(`/courses/${id}/scorm-package`, file, onProgress),
  scormPreview: (id: string) => api.post<ScormLaunch>(`/courses/${id}/scorm-preview`),
};

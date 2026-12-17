import type { QuestionItem, QuestionListQuery, SaveQuestionInput } from '@skillforge/shared';
import { api } from '@/lib/apiClient';

export const questionKeys = {
  all: ['questions'] as const,
  list: (filters: QuestionListQuery) => ['questions', 'list', filters] as const,
};

export const questionApi = {
  list: (filters: QuestionListQuery, signal?: AbortSignal) =>
    api.get<QuestionItem[]>('/questions', { q: filters.q, type: filters.type, difficulty: filters.difficulty, tag: filters.tag }, signal),
  create: (input: SaveQuestionInput) => api.post<QuestionItem>('/questions', input),
  update: (id: string, input: SaveQuestionInput) => api.put<QuestionItem>(`/questions/${id}`, input),
  remove: (id: string) => api.delete(`/questions/${id}`),
};

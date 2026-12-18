import type { ExportFormat, ExportKey, ReportKey, ReportPreview } from '@skillforge/shared';
import { api, downloadFile } from '@/lib/apiClient';

export type ReportFilters = Record<string, string>;

function clean(filters: ReportFilters): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(filters)) if (v.trim() !== '' && v !== 'false') out[k] = v.trim();
  return out;
}

export const reportKeys = {
  all: ['reports'] as const,
  preview: (key: ReportKey, filters: ReportFilters) => ['reports', key, clean(filters)] as const,
};

export const reportsApi = {
  preview: (key: ReportKey, filters: ReportFilters, signal?: AbortSignal) => api.get<ReportPreview>(`/reports/${key}`, clean(filters), signal),
  /** Downloads the whole report. The server streams it, checks the row limit and audits the download. */
  download: (key: ExportKey, filters: ReportFilters, format: ExportFormat) => {
    const params = new URLSearchParams({ ...clean(filters), format });
    return downloadFile(`/reports/${key}/export?${params.toString()}`, `${key}.${format}`);
  },
};

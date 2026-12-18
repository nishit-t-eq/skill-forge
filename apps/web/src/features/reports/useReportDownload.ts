import type { ExportFormat, ExportKey } from '@skillforge/shared';
import { useCallback, useState } from 'react';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { reportsApi, type ReportFilters } from './reportsApi';

/** Shared by the Reports page and the Weekly Matrix toolbar: downloads one export and reports problems. */
export function useReportDownload() {
  const [busy, setBusy] = useState<ExportFormat | null>(null);
  const download = useCallback(async (key: ExportKey, filters: ReportFilters, format: ExportFormat) => {
    setBusy(format);
    try {
      await reportsApi.download(key, filters, format);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Could not download the file. Please try again.');
    } finally {
      setBusy(null);
    }
  }, []);
  return { busy, download };
}

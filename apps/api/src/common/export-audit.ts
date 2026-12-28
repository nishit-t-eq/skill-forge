import type { AuditInput } from './unit-of-work';

/** Every download of someone's data as a file is recorded under this action (ADR-019). */
export const REPORT_EXPORT_AUDIT_ACTION = 'report.export';

/** The audit entry of a one-document PDF: which document and whose, never what it says. */
export const pdfExportAudit = (report: string, title: string, filters: Record<string, unknown>, rowCount: number): AuditInput => ({
  action: REPORT_EXPORT_AUDIT_ACTION,
  resourceType: 'report',
  resourceId: report,
  details: { report, title, format: 'pdf', filters, rowCount },
});

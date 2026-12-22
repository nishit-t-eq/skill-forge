import { Controller, Get, Logger, Param, Query, Res } from '@nestjs/common';
import { EXPORT_KEYS, EXPORT_ROW_LIMIT, exportFormatSchema, PDF_ROW_LIMIT, PREVIEW_ROW_LIMIT, type ExportKey, type ReportPreview } from '@skillforge/shared';
import type { Response } from 'express';
import type { Actor, RequestMeta } from '../../common/actor';
import { CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { AppError } from '../../common/errors';
import { parse } from '../../common/zod';
import { writeCsv, writeXlsx } from './export-writers';
import { writePdf } from './pdf-writer';
import { ReportsService } from './reports.service';
import { clock } from '../../common/clock';

function reportKey(value: string): ExportKey {
  if (!(EXPORT_KEYS as readonly string[]).includes(value)) throw AppError.notFound('Report');
  return value as ExportKey;
}

const MIME = {
  csv: 'text/csv; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
} as const;

/** Reports and exports (master spec 10, ADR-019, ADR-028). Learners have neither permission. */
@Controller('reports')
export class ReportsController {
  private readonly logger = new Logger('Reports');

  constructor(private readonly reports: ReportsService) {}

  /** The first rows, the total and the filter choices. A read: not audited. */
  @RequirePermission('report:read')
  @Get(':report')
  preview(@CurrentActor() actor: Actor, @Param('report') report: string, @Query() query: unknown): Promise<ReportPreview> {
    return this.reports.preview(actor, reportKey(report), query, PREVIEW_ROW_LIMIT);
  }

  /**
   * Streams the whole report as CSV, Excel or PDF. Audited as `report.export` (report, format, filters and
   * row count; never row data) before the file starts. A PDF holds at most 5,000 rows (ADR-028).
   */
  @RequirePermission('report:export')
  @Get(':report/export')
  async export(
    @CurrentActor() actor: Actor,
    @ReqMeta() meta: RequestMeta,
    @Param('report') report: string,
    @Query() query: unknown,
    @Res() res: Response,
  ): Promise<void> {
    const { format } = parse(exportFormatSchema, query);
    const { run, filename, runBy } = await this.reports.startExport(actor, meta, reportKey(report), query, format);
    res.status(200);
    res.setHeader('Content-Type', MIME[format]);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      if (format === 'csv') await writeCsv(res, run.columns, run.rows(EXPORT_ROW_LIMIT));
      else if (format === 'pdf')
        await writePdf(res, { title: run.title, generatedAt: clock.now(), generatedBy: runBy, rowCount: run.total, filters: run.filterLabels, help: run.help }, run.columns, run.rows(PDF_ROW_LIMIT));
      else
        await writeXlsx(
          res,
          { title: run.title, generatedAt: clock.now(), generatedBy: actor.email, rowCount: run.total, filters: run.filterLabels, help: run.help },
          run.columns,
          run.rows(EXPORT_ROW_LIMIT),
        );
      res.end();
    } catch (err) {
      // The file has started, so no error body can be sent: cut the download short so it is not mistaken for a full file.
      this.logger.error(`Export ${run.key} (${format}) failed after it started: ${String(err)}`);
      res.destroy(err instanceof Error ? err : undefined);
    }
  }
}

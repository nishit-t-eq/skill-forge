import { Inject, Injectable } from '@nestjs/common';
import {
  auditLogFloor,
  purgePhrase,
  RETENTION_AGE_WINDOW_LABELS,
  RETENTION_DATA_CLASS_LABELS,
  retentionCutoff,
  type PurgeJobItem,
  type PurgeJobStatus,
  type PurgeReceipt,
  type RetentionDataClass,
  type RetentionOverview,
  type RetentionPreview,
  type RetentionPreviewInput,
  type RetentionPurgeInput,
} from '@skillforge/shared';
import type { Readable } from 'node:stream';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { CONFIG, type AppConfig } from '../../config/config';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import { PasswordService } from '../iam/password.service';
import { openArchive } from './retention-archive';
import { companyTimeZone, companyToday } from '../../common/company-time';
import { approxBytes, DATA_CLASSES, startOfCompanyDay } from './retention-classes';
import { clock } from '../../common/clock';

const JOB_LIST_LIMIT = 50;
const isDuplicate = (err: unknown) => (err as { code?: string } | null)?.code === 'ER_DUP_ENTRY';
const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);

/** The retention console (ADR-022): preview, the confirmed purge, the jobs list, receipts and archives. Super Admin only. */
@Injectable()
export class RetentionService {
  constructor(
    @Inject(DB) private readonly db: DB,
    @Inject(CONFIG) private readonly config: AppConfig,
    private readonly uow: UnitOfWork,
    private readonly passwords: PasswordService,
  ) {}

  async overview(actor: Actor): Promise<RetentionOverview> {
    const me = await this.db
      .selectFrom('users')
      .select(['password_hash', 'password_temporary'])
      .where('id', '=', actor.userId)
      .where('tenant_id', '=', actor.tenantId)
      .executeTakeFirst();
    const rows = await this.jobQuery(actor.tenantId).orderBy('j.created_at', 'desc').orderBy('j.id', 'desc').limit(JOB_LIST_LIMIT).execute();
    return { hasPassword: Boolean(me?.password_hash) && !me?.password_temporary, jobs: rows.map(toItem) };
  }

  /** Step 1, the dry run: nothing is deleted. Audited as retention.preview. */
  async preview(actor: Actor, meta: RequestMeta, input: RetentionPreviewInput): Promise<RetentionPreview> {
    const cutoffDate = await this.cutoffFor(actor.tenantId, input.dataClass, input.window);
    const result = await this.measure(actor.tenantId, input.dataClass, cutoffDate);
    const preview: RetentionPreview = { dataClass: input.dataClass, window: input.window, cutoffDate, phrase: purgePhrase(input.dataClass, cutoffDate), ...result };
    await this.uow.run(toUowActor(actor), meta, (ctx) =>
      ctx.audit({
        action: 'retention.preview',
        resourceType: 'retention',
        resourceId: input.dataClass,
        details: { dataClass: input.dataClass, window: input.window, cutoffDate, rows: preview.rows, oldestAt: preview.oldestAt, newestAt: preview.newestAt },
      }),
    );
    return preview;
  }

  /**
   * Steps 2 and 3: checks the typed phrase, the tick box and the admin's own password, then queues the
   * purge for the worker. The cutoff is fixed here. One waiting or running purge per company.
   * Audited as retention.purge_start.
   */
  async startPurge(actor: Actor, meta: RequestMeta, input: RetentionPurgeInput): Promise<PurgeJobItem> {
    const cutoffDate = await this.cutoffFor(actor.tenantId, input.dataClass, input.window);
    if (input.cutoffDate !== cutoffDate) {
      throw AppError.conflict('PREVIEW_STALE', 'The date has changed since the preview. Run the preview again.');
    }
    const phrase = purgePhrase(input.dataClass, cutoffDate);
    if (input.phrase.trim() !== phrase) {
      throw AppError.unprocessable('WRONG_PHRASE', `Type ${phrase} exactly to confirm.`);
    }
    await this.assertNoActiveJob(actor.tenantId);
    await this.passwords.confirmOwn(actor, input.password, meta);

    const measured = await this.measure(actor.tenantId, input.dataClass, cutoffDate);
    const id = newId();
    try {
      await this.uow.run(toUowActor(actor), meta, async (ctx) => {
        await ctx.tx
          .insertInto('purge_jobs')
          .values({
            id,
            tenant_id: actor.tenantId,
            requested_by: actor.userId,
            data_class: input.dataClass,
            cutoff_date: cutoffDate,
            dry_run_counts: JSON.stringify(measured),
            archive_requested: input.archive,
            confirmation_phrase: phrase,
            created_at: clock.now(),
            expected_row_count: measured.rows,
            approx_bytes: measured.approxBytes,
            status: 'QUEUED',
          })
          .execute();
        await ctx.audit({
          action: 'retention.purge_start',
          resourceType: 'purge_job',
          resourceId: id,
          details: {
            dataClass: input.dataClass,
            window: input.window,
            cutoffDate,
            expectedRows: measured.rows,
            oldestAt: measured.oldestAt,
            newestAt: measured.newestAt,
            archive: input.archive,
            acknowledged: true,
            reauthenticated: 'password',
          },
        });
      });
    } catch (err) {
      if (isDuplicate(err)) throw runningConflict();
      throw err;
    }
    return this.job(actor.tenantId, id);
  }

  async receipt(actor: Actor, jobId: string): Promise<PurgeReceipt> {
    const job = await this.job(actor.tenantId, jobId);
    const tenant = await this.db.selectFrom('tenants').select(['name', 'time_zone']).where('id', '=', actor.tenantId).executeTakeFirstOrThrow();
    return {
      receipt: 'skillforge.retention.purge',
      version: 1,
      jobId: job.id,
      company: tenant.name,
      requestedBy: job.requestedBy,
      requestedAt: job.createdAt,
      dataClass: job.dataClass,
      cutoffDate: job.cutoffDate,
      rule: `${RETENTION_DATA_CLASS_LABELS[job.dataClass]} (${job.dataClass}) older than ${job.cutoffDate} 00:00 (${tenant.time_zone})`,
      status: job.status,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      counts: { previewed: job.expectedRows, deleted: job.deletedRows },
      approxBytes: job.approxBytes,
      archive: { requested: job.archiveRequested, fileName: job.archiveFileName, sha256: job.archiveSha256, bytes: job.archiveBytes },
      error: job.error,
    };
  }

  /** The archive file of a finished purge. Audited as retention.archive_download. */
  async archive(actor: Actor, meta: RequestMeta, jobId: string): Promise<{ stream: Readable; size: number; fileName: string }> {
    const row = await this.db
      .selectFrom('purge_jobs')
      .select(['id', 'archive_storage_key', 'archive_file_name', 'archive_sha256'])
      .where('id', '=', jobId)
      .where('tenant_id', '=', actor.tenantId)
      .executeTakeFirst();
    if (!row) throw AppError.notFound('Purge');
    if (!row.archive_storage_key || !row.archive_file_name) throw AppError.notFound('Archive');
    const file = await openArchive(this.config.FILE_STORAGE_DIR, row.archive_storage_key).catch(() => {
      throw new AppError(404, 'ARCHIVE_MISSING', 'The archive file is no longer in the files folder. It may have been moved to a backup.');
    });
    await this.uow.run(toUowActor(actor), meta, (ctx) =>
      ctx.audit({
        action: 'retention.archive_download',
        resourceType: 'purge_job',
        resourceId: row.id,
        details: { fileName: row.archive_file_name, sha256: row.archive_sha256 },
      }),
    );
    return { ...file, fileName: row.archive_file_name };
  }

  // ---- helpers ----

  /** Cut-offs are company dates (ADR-030): "older than 1 year" counts back from today in the company zone. */
  private async cutoffFor(tenantId: string, dataClass: RetentionDataClass, window: RetentionPreviewInput['window']): Promise<string> {
    const today = await companyToday(this.db, tenantId);
    const cutoff = retentionCutoff(window, today);
    if (dataClass === 'audit_logs' && cutoff > auditLogFloor(today)) {
      throw AppError.unprocessable(
        'AUDIT_LOG_FLOOR',
        `The audit log always keeps the last year. Choose “${RETENTION_AGE_WINDOW_LABELS['1y']}” or older.`,
      );
    }
    return cutoff;
  }

  private async measure(tenantId: string, dataClass: RetentionDataClass, cutoffDate: string) {
    const spec = DATA_CLASSES[dataClass];
    const s = await spec.stats(this.db, tenantId, startOfCompanyDay(cutoffDate, await companyTimeZone(this.db, tenantId)));
    return {
      rows: s.rows,
      oldestAt: iso(s.oldestAt),
      newestAt: iso(s.newestAt),
      people: s.people,
      courses: s.courses,
      attempts: s.attempts,
      approxBytes: await approxBytes(this.db, spec.table, s.rows),
    };
  }

  private async assertNoActiveJob(tenantId: string) {
    const active = await this.db
      .selectFrom('purge_jobs')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('status', 'in', ['QUEUED', 'RUNNING'])
      .executeTakeFirst();
    if (active) throw runningConflict();
  }

  private jobQuery(tenantId: string) {
    return this.db
      .selectFrom('purge_jobs as j')
      .leftJoin('users as u', 'u.id', 'j.requested_by')
      .select([
        'j.id',
        'j.data_class',
        'j.cutoff_date',
        'j.status',
        'j.expected_row_count',
        'j.deleted_row_count',
        'j.approx_bytes',
        'j.archive_requested',
        'j.archive_file_name',
        'j.archive_sha256',
        'j.archive_bytes',
        'j.error_message',
        'j.created_at',
        'j.started_at',
        'j.completed_at',
        'u.id as user_id',
        'u.full_name',
        'u.email',
      ])
      .where('j.tenant_id', '=', tenantId);
  }

  private async job(tenantId: string, id: string): Promise<PurgeJobItem> {
    const row = await this.jobQuery(tenantId).where('j.id', '=', id).executeTakeFirst();
    if (!row) throw AppError.notFound('Purge');
    return toItem(row);
  }
}

const runningConflict = () =>
  AppError.conflict('PURGE_RUNNING', 'A purge is already waiting or running for this company. Wait until it has finished.');

type JobRow = Awaited<ReturnType<ReturnType<RetentionService['jobQuery']>['execute']>>[number];

function toItem(r: JobRow): PurgeJobItem {
  return {
    id: r.id,
    dataClass: r.data_class as RetentionDataClass,
    cutoffDate: r.cutoff_date,
    status: r.status as PurgeJobStatus,
    requestedBy: r.user_id ? { id: r.user_id, fullName: r.full_name ?? '', email: r.email ?? '' } : null,
    expectedRows: Number(r.expected_row_count),
    deletedRows: Number(r.deleted_row_count ?? 0),
    approxBytes: Number(r.approx_bytes),
    archiveRequested: Boolean(r.archive_requested),
    archiveFileName: r.archive_file_name,
    archiveSha256: r.archive_sha256,
    archiveBytes: r.archive_bytes == null ? null : Number(r.archive_bytes),
    error: r.error_message,
    createdAt: new Date(r.created_at).toISOString(),
    startedAt: iso(r.started_at),
    finishedAt: iso(r.completed_at),
  };
}

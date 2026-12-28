import { PURGE_BATCH_PAUSE_MS, PURGE_BATCH_ROWS, type RetentionDataClass } from '@skillforge/shared';
import { sql } from 'kysely';
import { UnitOfWork } from '../../common/unit-of-work';
import type { DB } from '../../db/database';
import { ArchiveWriter, freeBytes, type FinishedArchive } from './retention-archive';
import { companyTimeZone } from '../../common/company-time';
import { DATA_CLASSES, effectiveCutoff, startOfCompanyDay } from './retention-classes';
import { clock } from '../../common/clock';

/** A RUNNING job without a heartbeat for this long is taken as stopped (the worker died). */
export const PURGE_STALE_MS = 10 * 60 * 1000;

export interface PurgeRunOptions {
  /** FILE_STORAGE_DIR: archives go under its retention-archives/ area. */
  filesRoot: string;
  batchRows?: number;
  pauseMs?: number;
  now?: () => Date;
  /** Checked between batches; when true the job stops and is marked failed. */
  shouldStop?: () => boolean;
}

export interface PurgeRunResult {
  jobId: string;
  status: 'COMPLETED' | 'FAILED';
  deletedRows: number;
  /**
   * Attempts in the age range whose history was kept because they still wait for a decision or a grade
   * (attempt history only, else 0; null when they could not be counted).
   */
  skippedAttempts: number | null;
  archive: FinishedArchive | null;
  error: string | null;
}

const STOPPED_ELSEWHERE = 'The purge was marked as failed while it ran (its worker looked stopped), so it stopped. Start a new purge for the rest.';

/** The job is no longer RUNNING (marked failed elsewhere): this run stops without deleting more. */
class JobNotRunning extends Error {
  constructor() {
    super(STOPPED_ELSEWHERE);
  }
}

const SYSTEM = (tenantId: string) => ({ tenantId, userId: null, email: null });
const shortError = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 500);

/**
 * Takes the oldest waiting purge job and runs it (ADR-022): rows in scope are taken 2,000 at a time in
 * their own transaction, written to the archive (when asked) and synced to disk, then deleted, with a
 * short pause between batches. The cutoff was fixed when the job was created and is applied again on
 * every batch (for the audit log with the one-year floor). Audited `retention.purge_finish` by the system.
 * Returns null when no job was waiting.
 */
export async function runNextPurge(db: DB, opts: PurgeRunOptions): Promise<PurgeRunResult | null> {
  const now = opts.now ?? (() => clock.now());
  const next = await db.selectFrom('purge_jobs').select('id').where('status', '=', 'QUEUED').orderBy('created_at').limit(1).executeTakeFirst();
  if (!next) return null;
  const claimed = await db
    .updateTable('purge_jobs')
    .set({ status: 'RUNNING', started_at: now(), heartbeat_at: now(), deleted_row_count: 0 })
    .where('id', '=', next.id)
    .where('status', '=', 'QUEUED')
    .executeTakeFirst();
  if (Number(claimed.numUpdatedRows) !== 1) return null;
  const job = await db.selectFrom('purge_jobs').selectAll().where('id', '=', next.id).executeTakeFirstOrThrow();
  const dataClass = job.data_class as RetentionDataClass;
  const spec = DATA_CLASSES[dataClass];
  const zone = await companyTimeZone(db, job.tenant_id);
  const cutoff = startOfCompanyDay(job.cutoff_date, zone);
  const batchRows = opts.batchRows ?? PURGE_BATCH_ROWS;
  const pauseMs = opts.pauseMs ?? PURGE_BATCH_PAUSE_MS;

  let writer: ArchiveWriter | null = null;
  let deleted = 0;
  let archive: FinishedArchive | null = null;
  let error: string | null = null;
  try {
    if (!spec) throw new Error(`Unknown data class ${job.data_class}`);
    if (job.archive_requested) {
      const free = await freeBytes(opts.filesRoot);
      if (free < Number(job.approx_bytes)) {
        throw new Error(`Not enough free disk space for the archive: about ${job.approx_bytes} bytes needed, ${free} free. Nothing was deleted.`);
      }
      writer = await ArchiveWriter.create(opts.filesRoot, job.tenant_id, job.id, dataClass, job.cutoff_date, now());
    }
    for (;;) {
      if (opts.shouldStop?.()) throw new Error('The worker was shut down during the purge.');
      const n = await db.transaction().execute(async (tx) => {
        // Each batch only while the job is still RUNNING (security review finding 7): another worker may
        // have marked it failed as stalled, and a new purge may already be running. The job row stays
        // locked until the batch commits, so that cannot happen half-way through a batch.
        const current = await tx.selectFrom('purge_jobs').select('status').where('id', '=', job.id).forUpdate().executeTakeFirst();
        if (current?.status !== 'RUNNING') return 'STOPPED' as const;
        const batch = await spec.takeBatch(tx, job.tenant_id, effectiveCutoff(dataClass, cutoff, zone, now()), batchRows);
        if (!batch) return null;
        // On disk before the rows are deleted: the archive always holds every deleted row.
        if (writer) await writer.write(batch.rows);
        const removed = await batch.remove(tx);
        // The heartbeat goes with the batch, and only onto a RUNNING job: no row changed means stop.
        const beat = await tx
          .updateTable('purge_jobs')
          .set({ deleted_row_count: deleted + removed, heartbeat_at: now() })
          .where('id', '=', job.id)
          .where('status', '=', 'RUNNING')
          .executeTakeFirst();
        if (Number(beat.numUpdatedRows) !== 1) throw new JobNotRunning();
        return removed;
      });
      if (n === 'STOPPED') throw new JobNotRunning();
      if (n === null) break;
      deleted += n;
      if (pauseMs > 0) await new Promise((r) => setTimeout(r, pauseMs));
    }
  } catch (err) {
    error = shortError(err);
  }

  // Counted once at the end, with the same cutoff the batches used. Only a report: a failed count
  // does not fail the purge.
  let skippedAttempts: number | null = 0;
  if (spec?.skippedAttempts) skippedAttempts = await spec.skippedAttempts(db, job.tenant_id, effectiveCutoff(dataClass, cutoff, zone, now())).catch(() => null);

  if (writer) {
    try {
      if (error && deleted === 0) await writer.discard();
      else archive = await writer.finish({ jobId: job.id, companyId: job.tenant_id, dataClass, table: spec.table, cutoffDate: job.cutoff_date, complete: !error });
    } catch (err) {
      error = error ?? `The archive could not be finished: ${shortError(err)}`;
    }
  }
  const status = error ? 'FAILED' : 'COMPLETED';
  const archiveColumns = {
    archive_storage_key: archive?.key ?? null,
    archive_file_name: archive?.fileName ?? null,
    archive_sha256: archive?.sha256 ?? null,
    archive_bytes: archive?.bytes ?? null,
  };
  const recorded = await new UnitOfWork(db).run(SYSTEM(job.tenant_id), null, async (ctx) => {
    // Only a job that is still RUNNING is finished here: a FAILED one is never turned into COMPLETED.
    const r = await ctx.tx
      .updateTable('purge_jobs')
      .set({
        status,
        deleted_row_count: deleted,
        completed_at: now(),
        heartbeat_at: now(),
        error_message: error,
        ...archiveColumns,
      })
      .where('id', '=', job.id)
      .where('status', '=', 'RUNNING')
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) !== 1) return false;
    await ctx.audit({
      action: 'retention.purge_finish',
      resourceType: 'purge_job',
      resourceId: job.id,
      details: {
        status,
        dataClass,
        cutoffDate: job.cutoff_date,
        expectedRows: Number(job.expected_row_count),
        deletedRows: deleted,
        skippedAttempts,
        archive: archive ? { fileName: archive.fileName, sha256: archive.sha256, bytes: archive.bytes } : null,
        error,
      },
    });
    await ctx.emit({ aggregateType: 'purge_job', aggregateId: job.id, eventType: 'retention.purge_finished', payload: { jobId: job.id, status } });
    return true;
  });
  if (!recorded) {
    // Already marked failed elsewhere (and audited there). Keep the archive of the rows this run deleted.
    if (archive) await db.updateTable('purge_jobs').set(archiveColumns).where('id', '=', job.id).where('archive_storage_key', 'is', null).execute();
    return { jobId: job.id, status: 'FAILED', deletedRows: deleted, skippedAttempts, archive, error: error ?? STOPPED_ELSEWHERE };
  }
  return { jobId: job.id, status, deletedRows: deleted, skippedAttempts, archive, error };
}

/**
 * Marks RUNNING jobs whose worker stopped (no heartbeat for 10 minutes) as failed, so the company can
 * start a new purge. Rows already deleted stay deleted; the archive is left as `<name>.jsonl.gz.part`.
 */
export async function failStalePurges(db: DB, now = clock.now()): Promise<number> {
  const stale = await db
    .selectFrom('purge_jobs')
    .select(['id', 'tenant_id', 'data_class', 'cutoff_date', 'deleted_row_count'])
    .where('status', '=', 'RUNNING')
    .where(sql<boolean>`COALESCE(heartbeat_at, started_at, created_at) < ${new Date(now.getTime() - PURGE_STALE_MS)}`)
    .execute();
  let failed = 0;
  for (const job of stale) {
    const message = `The worker stopped during the purge. ${Number(job.deleted_row_count ?? 0)} rows were deleted before it stopped. Start a new purge for the rest.`;
    const done = await new UnitOfWork(db).run(SYSTEM(job.tenant_id), null, async (ctx) => {
      const r = await ctx.tx
        .updateTable('purge_jobs')
        .set({ status: 'FAILED', completed_at: now, error_message: message })
        .where('id', '=', job.id)
        .where('status', '=', 'RUNNING')
        // Still stalled: a batch that finished meanwhile moved the heartbeat on.
        .where(sql<boolean>`COALESCE(heartbeat_at, started_at, created_at) < ${new Date(now.getTime() - PURGE_STALE_MS)}`)
        .executeTakeFirst();
      if (Number(r.numUpdatedRows) !== 1) return false;
      await ctx.audit({
        action: 'retention.purge_finish',
        resourceType: 'purge_job',
        resourceId: job.id,
        details: { status: 'FAILED', dataClass: job.data_class, cutoffDate: job.cutoff_date, deletedRows: Number(job.deleted_row_count ?? 0), error: message },
      });
      await ctx.emit({ aggregateType: 'purge_job', aggregateId: job.id, eventType: 'retention.purge_finished', payload: { jobId: job.id, status: 'FAILED' } });
      return true;
    });
    if (done) failed++;
  }
  return failed;
}

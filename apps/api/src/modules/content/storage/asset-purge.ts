import { sql } from 'kysely';
import { UnitOfWork } from '../../../common/unit-of-work';
import type { DB } from '../../../db/database';
import type { FileStorage } from './file-storage';
import { clock } from '../../../common/clock';

export interface PurgeOptions {
  /** Files of assets deleted at least this many days ago are removed (STORAGE_PURGE_AFTER_DAYS). */
  afterDays: number;
  /** Rows read per query. */
  batchSize?: number;
  /** Upper bound of files handled in one run, so one run never holds the worker for long. */
  maxPerRun?: number;
  now?: Date;
  /** Called for each asset that could not be purged. */
  onError?: (err: unknown, assetId: string) => void;
}

export interface PurgeResult {
  /** Files removed from disk (or already gone) and rows marked purged. */
  purged: number;
  /** Of those, files that were already missing from disk. */
  alreadyMissing: number;
  /** Bytes the purged rows stood for. */
  bytes: number;
  /** Assets that could not be purged this run; tried again next run. */
  failed: number;
}

/**
 * Removes from disk the files of assets deleted more than `afterDays` ago that no course version
 * uses, and marks the rows purged (ADR-011 addendum 2026-12-19). A file in `course_version_assets`
 * is never touched: published versions keep their files forever.
 *
 * Safe to run on several workers and to re-run: each asset is locked and re-checked in its own
 * transaction, a file already missing counts as purged, and a purged row is never picked again.
 */
export async function purgeDeletedFiles(db: DB, storage: FileStorage, opts: PurgeOptions): Promise<PurgeResult> {
  const batchSize = opts.batchSize ?? 100;
  const maxPerRun = opts.maxPerRun ?? 2000;
  const cutoff = new Date((opts.now ?? clock.now()).getTime() - opts.afterDays * 24 * 60 * 60 * 1000);
  const uow = new UnitOfWork(db);
  const result: PurgeResult = { purged: 0, alreadyMissing: 0, bytes: 0, failed: 0 };
  const skip = new Set<string>();

  while (result.purged + skip.size < maxPerRun) {
    let q = db
      .selectFrom('content_assets as a')
      .select(['a.id', 'a.tenant_id'])
      .where('a.purged_at', 'is', null)
      .where('a.deleted_at', 'is not', null)
      .where('a.deleted_at', '<', cutoff)
      .where(({ not, exists, selectFrom }) =>
        not(exists(selectFrom('course_version_assets as cva').select(sql<number>`1`.as('one')).whereRef('cva.asset_id', '=', 'a.id'))),
      )
      .orderBy('a.deleted_at')
      .limit(batchSize);
    if (skip.size > 0) q = q.where('a.id', 'not in', [...skip]);
    const batch = await q.execute();
    if (batch.length === 0) break;

    for (const candidate of batch) {
      try {
        const outcome = await uow.run({ tenantId: candidate.tenant_id, userId: null, email: null }, null, async (ctx) => {
          // Lock the row. A publish that adds this asset to a version must insert into
          // course_version_assets, whose foreign key waits for this lock, so the check below holds.
          const asset = await ctx.tx
            .selectFrom('content_assets')
            .select(['id', 'original_filename', 'storage_key', 'size_bytes', 'deleted_at', 'purged_at'])
            .where('id', '=', candidate.id)
            .forUpdate()
            .executeTakeFirst();
          if (!asset || asset.purged_at || !asset.deleted_at || new Date(asset.deleted_at) >= cutoff) return null;
          const used = await ctx.tx
            .selectFrom('course_version_assets')
            .select('asset_id')
            .where('asset_id', '=', asset.id)
            .limit(1)
            .executeTakeFirst();
          if (used) return null;

          const missing = await storage.size(asset.storage_key).then(
            () => false,
            (err: NodeJS.ErrnoException) => {
              if (err.code === 'ENOENT') return true;
              throw err;
            },
          );
          await storage.remove(asset.storage_key);
          // A SCORM package ZIP takes its unpacked files with it (ADR-026).
          const pkg = await ctx.tx.selectFrom('scorm_packages').select(['id', 'tenant_id']).where('asset_id', '=', asset.id).executeTakeFirst();
          if (pkg) await storage.removePackage(pkg.tenant_id, pkg.id);
          await ctx.tx.updateTable('content_assets').set({ purged_at: clock.now() }).where('id', '=', asset.id).execute();
          await ctx.audit({
            action: 'asset.purge',
            resourceType: 'asset',
            resourceId: asset.id,
            details: {
              name: asset.original_filename,
              sizeBytes: Number(asset.size_bytes),
              deletedAt: new Date(asset.deleted_at).toISOString(),
              afterDays: opts.afterDays,
              fileWasMissing: missing,
            },
          });
          return { missing, bytes: Number(asset.size_bytes) };
        });
        if (outcome) {
          result.purged++;
          result.bytes += outcome.bytes;
          if (outcome.missing) result.alreadyMissing++;
        } else {
          skip.add(candidate.id);
        }
      } catch (err) {
        opts.onError?.(err, candidate.id);
        result.failed++;
        skip.add(candidate.id);
      }
      if (result.purged + skip.size >= maxPerRun) break;
    }
  }
  return result;
}

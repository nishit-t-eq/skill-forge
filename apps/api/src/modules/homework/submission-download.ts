import type { Response } from 'express';
import type { Kysely } from 'kysely';
import { AppError } from '../../common/errors';
import type { Database } from '../../db/types';
import type { FileStorage } from '../content/storage/file-storage';

/** A hand-in file linked to an attempt, or 404. */
export async function linkedFile(db: Kysely<Database>, tenantId: string, attemptId: string, fileId: string) {
  const f = await db
    .selectFrom('attempt_files as f')
    .innerJoin('content_assets as a', 'a.id', 'f.asset_id')
    .select(['a.id', 'a.original_filename', 'a.storage_key', 'a.purged_at'])
    .where('f.attempt_id', '=', attemptId)
    .where('f.asset_id', '=', fileId)
    .where('f.tenant_id', '=', tenantId)
    .where('a.asset_role', '=', 'SUBMISSION')
    .executeTakeFirst();
  if (!f || f.purged_at) throw AppError.notFound('File');
  return { id: f.id, name: f.original_filename, storageKey: f.storage_key };
}

/**
 * Sends a hand-in file as a download only (spec 14): never rendered inline, a generic type, no sniffing,
 * a sandbox policy, not cached.
 */
export async function sendDownload(res: Response, storage: FileStorage, file: { name: string; storageKey: string }): Promise<void> {
  const size = await storage.size(file.storageKey).catch(() => null);
  if (size === null) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'File not found' } });
    return;
  }
  res.status(200);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Length', String(size));
  const stream = await storage.openRead(file.storageKey);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

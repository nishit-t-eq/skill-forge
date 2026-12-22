import { Inject, Injectable } from '@nestjs/common';
import { SUBMISSION_MAX_FILES, type SubmissionFileView } from '@skillforge/shared';
import type { Kysely } from 'kysely';
import type { Actor, RequestMeta } from '../../common/actor';
import { clock } from '../../common/clock';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import type { Database } from '../../db/types';
import { AssetService } from '../content/asset.service';
import type { IncomingFile } from '../content/multipart';
import { attemptFiles } from '../learning/attempt-files';
import { linkedFile } from './submission-download';

const TOO_MANY = `You can hand in up to ${SUBMISSION_MAX_FILES} files. Remove one first.`;

/**
 * Homework hand-in files (spec 7.2, Q7.11, ADR-025): the person adds and removes files on their own
 * open Homework attempt until they hand it in. Files are immutable once handed in.
 */
@Injectable()
export class SubmissionService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly assets: AssetService,
  ) {}

  /** One of the actor's own Homework attempts; anyone else's is not found. */
  private async ownAttempt(db: Kysely<Database>, actor: Actor, attemptId: string, lock = false) {
    let qb = db
      .selectFrom('attempts as t')
      .innerJoin('enrollments as e', 'e.id', 't.enrollment_id')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .innerJoin('course_versions as v', 'v.id', 't.course_version_id')
      .select(['t.id', 't.status', 't.attempt_number', 'e.id as enrollment_id', 'e.course_id', 'v.module_type'])
      .where('t.id', '=', attemptId)
      .where('a.assignee_id', '=', actor.userId)
      .where('a.tenant_id', '=', actor.tenantId)
      .where('a.deleted_at', 'is', null);
    if (lock) qb = qb.forUpdate('t');
    const row = await qb.executeTakeFirst();
    if (!row || row.module_type !== 'HOMEWORK_HELPER') throw AppError.notFound('Attempt');
    return row;
  }

  private assertOpen(status: string) {
    if (status !== 'IN_PROGRESS') throw AppError.conflict('ATTEMPT_CLOSED', 'This homework has been handed in. Files can no longer change.');
  }

  async list(actor: Actor, attemptId: string): Promise<SubmissionFileView[]> {
    await this.ownAttempt(this.db, actor, attemptId);
    return (await attemptFiles(this.db, [attemptId])).get(attemptId) ?? [];
  }

  async upload(actor: Actor, meta: RequestMeta, attemptId: string, file: IncomingFile, declaredBytes: number): Promise<SubmissionFileView> {
    try {
      const a = await this.ownAttempt(this.db, actor, attemptId);
      this.assertOpen(a.status);
      const have = (await attemptFiles(this.db, [attemptId])).get(attemptId)?.length ?? 0;
      if (have >= SUBMISSION_MAX_FILES) throw AppError.conflict('TOO_MANY_FILES', TOO_MANY);
    } catch (err) {
      file.stream.resume();
      throw err;
    }
    return this.assets.storeSubmission(actor, meta, file, declaredBytes, async (ctx, view) => {
      // Checked again under the attempt lock, so two uploads at once cannot pass the limit together.
      const a = await this.ownAttempt(ctx.tx, actor, attemptId, true);
      this.assertOpen(a.status);
      const files = (await attemptFiles(ctx.tx, [attemptId])).get(attemptId) ?? [];
      if (files.length >= SUBMISSION_MAX_FILES) throw AppError.conflict('TOO_MANY_FILES', TOO_MANY);
      await ctx.tx
        .insertInto('attempt_files')
        .values({ id: newId(), tenant_id: actor.tenantId, attempt_id: attemptId, asset_id: view.id, sort_order: files.length, created_at: clock.now() })
        .execute();
      await ctx.audit({
        action: 'homework.file_add',
        resourceType: 'attempt',
        resourceId: attemptId,
        details: { fileId: view.id, name: view.name, kind: view.kind, sizeBytes: view.sizeBytes, courseId: a.course_id, attemptNumber: a.attempt_number, files: files.length + 1 },
      });
    });
  }

  /** Unlinks a file from the open attempt; the file itself is deleted only when no other attempt links it. */
  async remove(actor: Actor, meta: RequestMeta, attemptId: string, fileId: string): Promise<void> {
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const a = await this.ownAttempt(ctx.tx, actor, attemptId, true);
      this.assertOpen(a.status);
      const f = await linkedFile(ctx.tx, actor.tenantId, attemptId, fileId);
      await ctx.tx.deleteFrom('attempt_files').where('attempt_id', '=', attemptId).where('asset_id', '=', fileId).execute();
      const elsewhere = await ctx.tx.selectFrom('attempt_files').select('id').where('asset_id', '=', fileId).executeTakeFirst();
      // An unlinked file goes the usual way of deleted files: purged from disk after the retention days.
      if (!elsewhere) await ctx.tx.updateTable('content_assets').set({ deleted_at: clock.now() }).where('id', '=', fileId).execute();
      await ctx.audit({
        action: 'homework.file_remove',
        resourceType: 'attempt',
        resourceId: attemptId,
        details: { fileId, name: f.name, courseId: a.course_id, attemptNumber: a.attempt_number, fileDeleted: !elsewhere },
      });
    });
  }

  async download(actor: Actor, attemptId: string, fileId: string) {
    await this.ownAttempt(this.db, actor, attemptId);
    return linkedFile(this.db, actor.tenantId, attemptId, fileId);
  }
}

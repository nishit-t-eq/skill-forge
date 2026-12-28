import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  ASSET_KIND_MIME,
  assetKindFromMime,
  exceedsQuota,
  type AssetStorageUsage,
  MAX_UPLOAD_BYTES,
  type AssetItem,
  type AssetKind,
  type UploadAssetResponse,
  SUBMISSION_KIND_MIME,
  SUBMISSION_MAX_BYTES,
  SUBMISSION_TYPES_TEXT,
  type SubmissionFileView,
  type SubmissionKind,
  type FrozenGuidedStep,
  stepStatuses,
} from '@skillforge/shared';
import { readFile } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork, type UowContext } from '../../common/unit-of-work';
import { CONFIG, type AppConfig } from '../../config/config';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import type { AssetRole } from '../../db/types';
import { loadRolesAndPermissions } from '../iam/role-permissions';
import type { IncomingFile } from './multipart';
import { isDocx, isUtf8Prefix, mp4DurationSeconds, pdfPageCount, sniffKind, sniffSubmission } from './storage/file-sniff';
import { VIRUS_SCANNER, type VirusScanner } from './storage/clamav.client';
import { FILE_STORAGE, type FileStorage, FileTooLargeError, type TempFile } from './storage/file-storage';
import { clock } from '../../common/clock';

const MAX_MARKDOWN_BYTES = 5 * 1024 * 1024;
const MB = 1024 * 1024;
const GB = 1024 * MB;

export const STORAGE_FULL_MESSAGE = 'The server is short of disk space. Ask an administrator.';
export const TOO_MANY_UPLOADS_MESSAGE = 'Wait for your other uploads to finish.';
export const UNSAFE_FILE_MESSAGE = 'This file looks unsafe and was not uploaded.';
export const SCAN_UNAVAILABLE_MESSAGE = "Files can't be checked right now. Please try again in a few minutes.";

const ROLE_FOR_KIND: Record<AssetKind, AssetRole> = {
  PDF: 'PDF',
  DOCX: 'DOC',
  MP4: 'VIDEO',
  PNG: 'IMAGE',
  JPEG: 'IMAGE',
  WEBP: 'IMAGE',
  MARKDOWN: 'PRIMARY_CONTENT',
};

/** Keeps only a safe display name: no folders, no control characters, at most 255 characters. */
export function cleanFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (cleaned || 'file').slice(0, 255);
}

export interface AssetFile {
  id: string;
  name: string;
  mimeType: string;
  kind: AssetKind;
  storageKey: string;
  sizeBytes: number;
}

/** Asset library: uploads, listing, deletion and file access (spec 4.2–4.4, ADR-011). */
@Injectable()
export class AssetService {
  private readonly logger = new Logger('AssetService');

  constructor(
    @Inject(DB) private readonly db: DB,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
    private readonly uow: UnitOfWork,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(VIRUS_SCANNER) private readonly scanner: VirusScanner | null,
  ) {}

  /**
   * Virus scan of a hand-in file before it is stored (TD-WR1, ADR-029). Does nothing while CLAMAV_HOST is
   * empty. Infected: refused and audited with the signature name. No clear answer: refused, never stored unscanned.
   */
  private async scanSubmission(actor: Actor, meta: RequestMeta, name: string, temp: TempFile): Promise<void> {
    if (!this.scanner) return;
    let result;
    try {
      result = await this.scanner.scanFile(this.storage.localPath(temp));
    } catch (err) {
      this.logger.warn(`Hand-in file not stored, virus scan failed: ${err instanceof Error ? err.message : String(err)}`);
      await this.rejectAudit(actor, meta, name, 'scan_unavailable');
      throw new AppError(503, 'SCAN_UNAVAILABLE', SCAN_UNAVAILABLE_MESSAGE);
    }
    if (!result.clean) {
      await this.rejectAudit(actor, meta, name, 'infected', { signature: result.signature, sha256: temp.sha256, sizeBytes: temp.size });
      throw AppError.unprocessable('FILE_UNSAFE', UNSAFE_FILE_MESSAGE);
    }
  }

  private get quotaBytes(): number | null {
    return this.config.STORAGE_QUOTA_GB > 0 ? Math.round(this.config.STORAGE_QUOTA_GB * GB) : null;
  }

  /** Space the company's files take on disk: every file not yet purged, deleted ones included. */
  async storageUsage(tenantId: string): Promise<AssetStorageUsage> {
    return { usedBytes: await this.usedBytes(this.db, tenantId), quotaBytes: this.quotaBytes };
  }

  private async usedBytes(db: DB, tenantId: string): Promise<number> {
    const row = await db
      .selectFrom('content_assets')
      .select((eb) => eb.fn.coalesce(eb.fn.sum<number>('size_bytes'), eb.val(0)).as('used'))
      .where('tenant_id', '=', tenantId)
      .where('purged_at', 'is', null)
      .executeTakeFirst();
    return Number(row?.used ?? 0);
  }

  private quotaExceeded(usedBytes: number, quotaBytes: number): AppError {
    return AppError.conflict(
      'QUOTA_EXCEEDED',
      `Your company has used its ${this.config.STORAGE_QUOTA_GB} GB of file space. Ask an administrator to raise the limit. Deleted files still count for ${this.config.STORAGE_PURGE_AFTER_DAYS} days.`,
      { usedBytes, quotaBytes },
    );
  }

  /**
   * Refuses an upload of `incomingBytes` that would take the disk below STORAGE_MIN_FREE_MB or the
   * company past its quota. Before receiving, `incomingBytes` is the request size; after, the file is
   * already on disk, so only the floor is checked against what is left.
   */
  async checkSpace(actor: Actor, meta: RequestMeta, name: string, incomingBytes: number, received: boolean) {
    const free = await this.storage.freeBytes();
    if (free - (received ? 0 : incomingBytes) < this.config.STORAGE_MIN_FREE_MB * MB) {
      this.logger.error(
        `Upload refused (STORAGE_FULL): ${Math.floor(free / MB)} MB free, the floor is STORAGE_MIN_FREE_MB=${this.config.STORAGE_MIN_FREE_MB}`,
      );
      await this.rejectAudit(actor, meta, name, 'storage_full');
      throw new AppError(507, 'STORAGE_FULL', STORAGE_FULL_MESSAGE);
    }
    const quota = this.quotaBytes;
    if (quota === null) return;
    const { usedBytes } = await this.storageUsage(actor.tenantId);
    if (exceedsQuota(usedBytes, incomingBytes, quota)) {
      await this.rejectAudit(actor, meta, name, 'quota_exceeded');
      throw this.quotaExceeded(usedBytes, quota);
    }
  }

  /**
   * Inside an insert transaction: takes the per-company lock and refuses `incomingBytes` that would pass
   * the quota (security review finding 6). Used by uploads that insert their own rows (SCORM, ADR-026).
   */
  async checkQuotaLocked(tx: DB, tenantId: string, incomingBytes: number): Promise<void> {
    const quota = this.quotaBytes;
    if (quota === null) return;
    await tx.selectFrom('tenants').select('id').where('id', '=', tenantId).forUpdate().executeTakeFirst();
    const used = await this.usedBytes(tx, tenantId);
    if (exceedsQuota(used, incomingBytes, quota)) throw this.quotaExceeded(used, quota);
  }

  /** Records an upload refused before its file was read (for example, too many at once). */
  async refuseUpload(actor: Actor, meta: RequestMeta, reason: string): Promise<void> {
    await this.rejectAudit(actor, meta, null, reason);
  }

  /** `declaredBytes`: the request's Content-Length, an upper bound of the file size (0 when unknown). */
  async upload(actor: Actor, meta: RequestMeta, file: IncomingFile, declaredBytes = 0): Promise<UploadAssetResponse> {
    const name = cleanFilename(file.filename);
    try {
      await this.checkSpace(actor, meta, name, Math.min(declaredBytes, MAX_UPLOAD_BYTES), false);
    } catch (err) {
      // Read and drop the rest of the upload, so the client receives our answer.
      file.stream.resume();
      throw err;
    }
    let temp: TempFile;
    try {
      temp = await this.storage.receive(file.stream as Readable, MAX_UPLOAD_BYTES);
    } catch (err) {
      if (err instanceof FileTooLargeError) {
        await this.rejectAudit(actor, meta, name, 'too_large');
        throw new AppError(413, 'FILE_TOO_LARGE', 'Files can be up to 250 MB.');
      }
      await this.rejectAudit(actor, meta, name, 'interrupted').catch(() => undefined);
      throw err;
    }

    let committedKey: string | null = null;
    try {
      await this.checkSpace(actor, meta, name, temp.size, true);
      const kind = await this.detectKind(temp, name);
      if (!kind) {
        await this.rejectAudit(actor, meta, name, 'unsupported_type');
        throw AppError.unprocessable(
          'UNSUPPORTED_FILE',
          `“${name}” is not a supported file. Upload a PDF, Word document (.docx), MP4 video, PNG, JPEG or WebP image, or Markdown (.md) file.`,
        );
      }
      const local = this.storage.localPath(temp);
      const pageCount = kind === 'PDF' ? await pdfPageCount(local) : null;
      const durationSeconds = kind === 'MP4' ? await mp4DurationSeconds(local) : null;
      const extractedText = kind === 'MARKDOWN' ? await readFile(local, 'utf8') : null;

      committedKey = await this.storage.commit(temp, actor.tenantId);
      const key = committedKey;
      const id = newId();
      const duplicate = await this.db
        .selectFrom('content_assets')
        .select(['id', 'original_filename'])
        .where('tenant_id', '=', actor.tenantId)
        .where('sha256', '=', temp.sha256)
        .where('deleted_at', 'is', null)
        .orderBy('created_at')
        .executeTakeFirst();

      const quota = this.quotaBytes;
      await this.uow.run(toUowActor(actor), meta, async (ctx) => {
        if (quota !== null) {
          // Checked again under a per-company lock (the company row), so parallel uploads of one company
          // take turns here and cannot pass the quota together (security review finding 6).
          await ctx.tx.selectFrom('tenants').select('id').where('id', '=', actor.tenantId).forUpdate().executeTakeFirst();
          const used = await this.usedBytes(ctx.tx, actor.tenantId);
          if (exceedsQuota(used, temp.size, quota)) throw this.quotaExceeded(used, quota);
        }
        await ctx.tx
          .insertInto('content_assets')
          .values({
            id,
            tenant_id: actor.tenantId,
            course_version_id: null,
            asset_role: ROLE_FOR_KIND[kind],
            original_filename: name,
            storage_key: key,
            mime_type: ASSET_KIND_MIME[kind],
            size_bytes: temp.size,
            sha256: temp.sha256,
            duration_seconds: durationSeconds,
            page_count: pageCount,
            extracted_text: extractedText,
            uploaded_by: actor.userId,
          })
          .execute();
        await ctx.audit({
          action: 'asset.upload',
          resourceType: 'asset',
          resourceId: id,
          details: { name, kind, sizeBytes: temp.size, sha256: temp.sha256, duplicateOf: duplicate?.id ?? null },
        });
      });
      return {
        asset: await this.get(actor, id),
        duplicateOf: duplicate ? { id: duplicate.id, name: duplicate.original_filename } : null,
      };
    } catch (err) {
      if (committedKey) await this.storage.remove(committedKey).catch(() => undefined);
      // The check in the insert transaction is rolled back with it; record the refusal here.
      if (err instanceof AppError && err.code === 'QUOTA_EXCEEDED' && committedKey) await this.rejectAudit(actor, meta, name, 'quota_exceeded').catch(() => undefined);
      else await this.storage.discard(temp);
      // Refusals above are already recorded; record anything unexpected too, so every failed upload is in the audit log.
      if (!(err instanceof AppError)) await this.rejectAudit(actor, meta, name, 'error').catch(() => undefined);
      throw err;
    }
  }

  /**
   * Stores a Homework hand-in file (spec 7.2, ADR-025): at most 25 MB, one of the listed types checked by
   * content, counted toward the company quota like any upload. The file becomes a SUBMISSION asset, which
   * the asset library never lists. `link` runs in the same transaction to attach it to the attempt and audit.
   */
  async storeSubmission(
    actor: Actor,
    meta: RequestMeta,
    file: IncomingFile,
    declaredBytes: number,
    link: (ctx: UowContext, file: SubmissionFileView) => Promise<void>,
  ): Promise<SubmissionFileView> {
    const name = cleanFilename(file.filename);
    try {
      await this.checkSpace(actor, meta, name, Math.min(declaredBytes, SUBMISSION_MAX_BYTES), false);
    } catch (err) {
      file.stream.resume();
      throw err;
    }
    let temp: TempFile;
    try {
      temp = await this.storage.receive(file.stream as Readable, SUBMISSION_MAX_BYTES);
    } catch (err) {
      if (err instanceof FileTooLargeError) {
        await this.rejectAudit(actor, meta, name, 'too_large');
        throw new AppError(413, 'FILE_TOO_LARGE', 'Files can be up to 25 MB.');
      }
      await this.rejectAudit(actor, meta, name, 'interrupted').catch(() => undefined);
      throw err;
    }
    let committedKey: string | null = null;
    try {
      await this.checkSpace(actor, meta, name, temp.size, true);
      const kind: SubmissionKind | null = await sniffSubmission(temp.head, name, this.storage.localPath(temp), temp.size);
      if (!kind) {
        await this.rejectAudit(actor, meta, name, 'unsupported_type');
        throw AppError.unprocessable('UNSUPPORTED_FILE', `“${name}” is not a file you can hand in. Use a ${SUBMISSION_TYPES_TEXT} file.`);
      }
      await this.scanSubmission(actor, meta, name, temp);
      committedKey = await this.storage.commit(temp, actor.tenantId);
      const id = newId();
      const now = clock.now();
      const view: SubmissionFileView = { id, name, kind, sizeBytes: temp.size, uploadedAt: now.toISOString() };
      const quota = this.quotaBytes;
      const key = committedKey;
      await this.uow.run(toUowActor(actor), meta, async (ctx) => {
        if (quota !== null) {
          await ctx.tx.selectFrom('tenants').select('id').where('id', '=', actor.tenantId).forUpdate().executeTakeFirst();
          const used = await this.usedBytes(ctx.tx, actor.tenantId);
          if (exceedsQuota(used, temp.size, quota)) throw this.quotaExceeded(used, quota);
        }
        await ctx.tx
          .insertInto('content_assets')
          .values({
            id,
            tenant_id: actor.tenantId,
            course_version_id: null,
            asset_role: 'SUBMISSION',
            original_filename: name,
            storage_key: key,
            mime_type: SUBMISSION_KIND_MIME[kind],
            size_bytes: temp.size,
            sha256: temp.sha256,
            duration_seconds: null,
            page_count: null,
            extracted_text: null,
            uploaded_by: actor.userId,
            created_at: now,
          })
          .execute();
        await link(ctx, view);
      });
      return view;
    } catch (err) {
      if (committedKey) await this.storage.remove(committedKey).catch(() => undefined);
      else await this.storage.discard(temp);
      if (err instanceof AppError && err.code === 'QUOTA_EXCEEDED' && committedKey) await this.rejectAudit(actor, meta, name, 'quota_exceeded').catch(() => undefined);
      if (!(err instanceof AppError)) await this.rejectAudit(actor, meta, name, 'error').catch(() => undefined);
      throw err;
    }
  }

  private async detectKind(temp: TempFile, name: string): Promise<AssetKind | null> {
    const sniffed = sniffKind(temp.head, name);
    if (sniffed === 'ZIP') return (await isDocx(this.storage.localPath(temp))) ? 'DOCX' : null;
    if (sniffed === 'MARKDOWN') {
      if (temp.size > MAX_MARKDOWN_BYTES) return null;
      const text = await readFile(this.storage.localPath(temp));
      return !text.includes(0) && isUtf8Prefix(text) ? 'MARKDOWN' : null;
    }
    return sniffed;
  }

  private async rejectAudit(actor: Actor, meta: RequestMeta, name: string | null, reason: string, extra: Record<string, unknown> = {}) {
    await this.uow.run(toUowActor(actor), meta, (ctx) =>
      ctx.audit({ action: 'asset.upload_rejected', resourceType: 'asset', details: { name, reason, ...extra } }),
    );
  }

  async list(actor: Actor, q?: string, kind?: AssetKind): Promise<AssetItem[]> {
    let qb = this.baseQuery(actor.tenantId).where('a.deleted_at', 'is', null).orderBy('a.created_at', 'desc').limit(500);
    if (q) qb = qb.where('a.original_filename', 'like', `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    if (kind) qb = qb.where('a.mime_type', '=', ASSET_KIND_MIME[kind]);
    const rows = await qb.execute();
    return this.withUsage(actor.tenantId, rows);
  }

  async get(actor: Actor, id: string): Promise<AssetItem> {
    const row = await this.baseQuery(actor.tenantId).where('a.id', '=', id).where('a.deleted_at', 'is', null).executeTakeFirst();
    if (!row) throw AppError.notFound('File');
    return (await this.withUsage(actor.tenantId, [row]))[0]!;
  }

  async remove(actor: Actor, meta: RequestMeta, id: string): Promise<void> {
    const asset = await this.get(actor, id);
    const published = asset.usedIn.filter((u) => u.published);
    if (published.length > 0) {
      throw AppError.conflict(
        'ASSET_IN_USE',
        `“${asset.name}” is part of published courses and cannot be deleted: ${published.map((u) => u.title).join(', ')}.`,
        { courses: published },
      );
    }
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await ctx.tx.updateTable('content_assets').set({ deleted_at: clock.now() }).where('id', '=', id).execute();
      await ctx.audit({
        action: 'asset.delete',
        resourceType: 'asset',
        resourceId: id,
        details: { name: asset.name, draftsUsingIt: asset.usedIn.map((u) => u.title) },
      });
    });
  }

  /**
   * File access (spec 4.3): content authors see any file of the company; employees only files in a
   * course version they are enrolled in, while their account is active. Everyone else gets 404. The file
   * of a Guided Learning step opens with its step: 409 STEP_LOCKED while the step's turn has not come (TD-10).
   */
  async fileFor(actor: Actor, id: string): Promise<AssetFile> {
    const asset = await this.db
      .selectFrom('content_assets')
      .select(['id', 'original_filename', 'mime_type', 'storage_key', 'size_bytes', 'deleted_at'])
      .where('id', '=', id)
      .where('tenant_id', '=', actor.tenantId)
      // Hand-in files are served only by the attempt and review routes, as downloads (ADR-025).
      .where('asset_role', '!=', 'SUBMISSION')
      .executeTakeFirst();
    if (!asset) throw AppError.notFound('File');
    const kind = assetKindFromMime(asset.mime_type);
    if (!kind) throw AppError.notFound('File');

    const user = await this.db
      .selectFrom('users')
      .select('status')
      .where('id', '=', actor.userId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (user?.status !== 'ACTIVE') throw AppError.unauthorized('Your account is not active.');

    // The viewing cookie carries the permissions of when it was issued (up to an hour ago), so check
    // the user's current roles: a removed role must stop working at once.
    const { permissions } = await loadRolesAndPermissions(this.db, actor.userId, actor.tenantId);
    let allowed = permissions.includes('content:manage') && !asset.deleted_at;
    if (!allowed) {
      const enrolled = await this.db
        .selectFrom('course_version_assets as cva')
        .innerJoin('enrollments as e', 'e.course_version_id', 'cva.course_version_id')
        .innerJoin('assignments as asg', 'asg.id', 'e.assignment_id')
        .innerJoin('course_versions as v', 'v.id', 'e.course_version_id')
        .select(['e.id', 'v.module_type'])
        .where('cva.asset_id', '=', id)
        .where('asg.assignee_id', '=', actor.userId)
        .where('asg.tenant_id', '=', actor.tenantId)
        .where('asg.deleted_at', 'is', null)
        .where('asg.status', 'in', ['ACTIVE', 'COMPLETED'])
        .execute();
      allowed = enrolled.some((e) => e.module_type !== 'GUIDED_LEARNING');
      // The same file may be in several courses: one place where it is open is enough.
      for (const e of enrolled) allowed ||= await this.stepFileOpen(e.id, id);
      if (!allowed && enrolled.length > 0) {
        throw AppError.conflict('STEP_LOCKED', 'This file belongs to a step that is still locked. Finish the steps before it first.');
      }
    }
    if (!allowed) throw AppError.notFound('File');
    return {
      id: asset.id,
      name: asset.original_filename,
      mimeType: asset.mime_type,
      kind,
      storageKey: asset.storage_key,
      sizeBytes: Number(asset.size_bytes),
    };
  }

  /** Whether a Guided Learning enrollment has reached a step that uses this file (as `LearningService.assertOpen`). */
  private async stepFileOpen(enrollmentId: string, assetId: string): Promise<boolean> {
    const [version, done] = await Promise.all([
      this.db
        .selectFrom('enrollments as e')
        .innerJoin('course_versions as v', 'v.id', 'e.course_version_id')
        .select('v.config')
        .where('e.id', '=', enrollmentId)
        .executeTakeFirstOrThrow(),
      this.db.selectFrom('guided_step_progress').select('step_key').where('enrollment_id', '=', enrollmentId).where('status', '=', 'DONE').execute(),
    ]);
    const steps = (version.config as { guided?: { steps?: FrozenGuidedStep[] } | null } | null)?.guided?.steps ?? [];
    const statuses = stepStatuses(
      steps.map((s) => s.key),
      new Set(done.map((d) => d.step_key)),
    );
    return steps.some((s, i) => s.type === 'READING' && s.assetId === assetId && statuses[i] !== 'LOCKED');
  }

  private baseQuery(tenantId: string) {
    return this.db
      .selectFrom('content_assets as a')
      .innerJoin('users as u', 'u.id', 'a.uploaded_by')
      .select([
        'a.id',
        'a.original_filename',
        'a.mime_type',
        'a.size_bytes',
        'a.sha256',
        'a.page_count',
        'a.duration_seconds',
        'a.created_at',
        'u.id as uploader_id',
        'u.full_name as uploader_name',
      ])
      .where('a.tenant_id', '=', tenantId)
      // Homework hand-in files (ADR-025) and SCORM package ZIPs (ADR-026) never appear in the library.
      .where('a.asset_role', 'not in', ['SUBMISSION', 'SCORM_ZIP']);
  }

  private async withUsage(
    tenantId: string,
    rows: {
      id: string;
      original_filename: string;
      mime_type: string;
      size_bytes: number;
      sha256: string;
      page_count: number | null;
      duration_seconds: number | null;
      created_at: Date;
      uploader_id: string;
      uploader_name: string;
    }[],
  ): Promise<AssetItem[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const published = await this.db
      .selectFrom('course_version_assets as cva')
      .innerJoin('course_versions as v', 'v.id', 'cva.course_version_id')
      .innerJoin('courses as c', 'c.id', 'v.course_id')
      .select(['cva.asset_id', 'c.id as course_id', 'c.title'])
      .where('cva.asset_id', 'in', ids)
      .where('c.deleted_at', 'is', null)
      .distinct()
      .execute();
    const drafts = await this.db
      .selectFrom('course_drafts as d')
      .innerJoin('courses as c', 'c.id', 'd.course_id')
      .select(['c.id as course_id', 'c.title', 'd.config'])
      .where('d.tenant_id', '=', tenantId)
      .where('c.deleted_at', 'is', null)
      .execute();
    const usage = new Map<string, Map<string, { courseId: string; title: string; published: boolean }>>();
    const add = (assetId: string, courseId: string, title: string, isPublished: boolean) => {
      const m = usage.get(assetId) ?? new Map();
      const prev = m.get(courseId);
      m.set(courseId, { courseId, title, published: isPublished || !!prev?.published });
      usage.set(assetId, m);
    };
    for (const p of published) add(p.asset_id, p.course_id, p.title, true);
    const wanted = new Set(ids);
    for (const d of drafts) {
      const items = ((d.config as { contentItems?: { assetId?: string }[] }).contentItems ?? []);
      for (const item of items) if (item.assetId && wanted.has(item.assetId)) add(item.assetId, d.course_id, d.title, false);
    }
    return rows.map((r) => {
      const kind = assetKindFromMime(r.mime_type) ?? 'PDF';
      return {
        id: r.id,
        name: r.original_filename,
        kind,
        mimeType: r.mime_type,
        sizeBytes: Number(r.size_bytes),
        sha256: r.sha256,
        pageCount: r.page_count,
        durationSeconds: r.duration_seconds,
        uploadedBy: { id: r.uploader_id, fullName: r.uploader_name },
        createdAt: new Date(r.created_at).toISOString(),
        usedIn: [...(usage.get(r.id)?.values() ?? [])].sort((a, b) => a.title.localeCompare(b.title)),
      };
    });
  }
}

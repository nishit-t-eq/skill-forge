import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  ASSET_KIND_MIME,
  assetKindFromMime,
  MAX_UPLOAD_BYTES,
  type AssetItem,
  type AssetKind,
  type UploadAssetResponse,
} from '@skillforge/shared';
import { readFile } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import type { AssetRole } from '../../db/types';
import { loadRolesAndPermissions } from '../iam/role-permissions';
import type { IncomingFile } from './multipart';
import { isDocx, isUtf8Prefix, mp4DurationSeconds, pdfPageCount, sniffKind } from './storage/file-sniff';
import { FILE_STORAGE, type FileStorage, FileTooLargeError, type TempFile } from './storage/file-storage';

const MAX_MARKDOWN_BYTES = 5 * 1024 * 1024;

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
  ) {}

  async upload(actor: Actor, meta: RequestMeta, file: IncomingFile): Promise<UploadAssetResponse> {
    const name = cleanFilename(file.filename);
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

      await this.uow.run(toUowActor(actor), meta, async (ctx) => {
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
      else await this.storage.discard(temp);
      // Refusals above are already recorded; record anything unexpected too, so every failed upload is in the audit log.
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

  private async rejectAudit(actor: Actor, meta: RequestMeta, name: string, reason: string) {
    await this.uow.run(toUowActor(actor), meta, (ctx) =>
      ctx.audit({ action: 'asset.upload_rejected', resourceType: 'asset', details: { name, reason } }),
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
      await ctx.tx.updateTable('content_assets').set({ deleted_at: new Date() }).where('id', '=', id).execute();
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
   * course version they are enrolled in, while their account is active. Everyone else gets 404.
   */
  async fileFor(actor: Actor, id: string): Promise<AssetFile> {
    const asset = await this.db
      .selectFrom('content_assets')
      .select(['id', 'original_filename', 'mime_type', 'storage_key', 'size_bytes', 'deleted_at'])
      .where('id', '=', id)
      .where('tenant_id', '=', actor.tenantId)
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
        .select('e.id')
        .where('cva.asset_id', '=', id)
        .where('asg.assignee_id', '=', actor.userId)
        .where('asg.tenant_id', '=', actor.tenantId)
        .where('asg.deleted_at', 'is', null)
        .where('asg.status', 'in', ['ACTIVE', 'COMPLETED'])
        .executeTakeFirst();
      allowed = !!enrolled;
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
      .where('a.tenant_id', '=', tenantId);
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

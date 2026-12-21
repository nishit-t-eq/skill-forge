import { Inject, Injectable, Logger } from '@nestjs/common';
import { MAX_UPLOAD_BYTES, SCORM_MODULE_TYPE, isScormType, type CourseDetail, type ScormLaunch, type ScormPackageRef } from '@skillforge/shared';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { Actor, RequestMeta } from '../../common/actor';
import { clock } from '../../common/clock';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { CONFIG, type AppConfig } from '../../config/config';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import { AssetService, cleanFilename } from '../content/asset.service';
import { CourseService, scormOf } from '../content/course.service';
import type { IncomingFile } from '../content/multipart';
import { FILE_STORAGE, type FileStorage, FileTooLargeError, type TempFile } from '../content/storage/file-storage';
import { ScormPackageError } from './manifest';
import { importScormZip, looksLikeZip } from './package-import';
import { SCORM_LINK_TTL_SECONDS, ScormTokenService } from './scorm-token';
import type { ZipLimits } from './zip-reader';

const MB = 1024 * 1024;

/** Where the player loads package files from (same host, its own path; ADR-026). */
export const SCORM_PLAY_PATH = '/api/v1/scorm/play';

export const scormLaunchUrl = (token: string, launchHref: string) =>
  `${SCORM_PLAY_PATH}/${token}/${launchHref
    .split('?')[0]!
    .split('/')
    .map(encodeURIComponent)
    .join('/')}${launchHref.includes('?') ? `?${launchHref.slice(launchHref.indexOf('?') + 1)}` : ''}`;

/** SCORM package uploads and author previews (master spec 5.3, ADR-026). */
@Injectable()
export class ScormPackageService {
  private readonly logger = new Logger('ScormPackageService');

  constructor(
    @Inject(DB) private readonly db: DB,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
    @Inject(CONFIG) private readonly config: AppConfig,
    private readonly uow: UnitOfWork,
    private readonly assets: AssetService,
    private readonly courses: CourseService,
    private readonly tokens: ScormTokenService,
  ) {}

  get limits(): ZipLimits {
    return { maxFiles: this.config.SCORM_MAX_FILES, maxUnpackedBytes: this.config.SCORM_MAX_UNPACKED_MB * MB };
  }

  /** A SCORM course of the actor's company, for an author. Other courses are not found or not SCORM. */
  private async scormCourse(actor: Actor, courseId: string) {
    const row = await this.db
      .selectFrom('courses as c')
      .innerJoin('course_drafts as d', 'd.course_id', 'c.id')
      .select(['c.id', 'c.title', 'd.module_type', 'd.config'])
      .where('c.id', '=', courseId)
      .where('c.tenant_id', '=', actor.tenantId)
      .where('c.deleted_at', 'is', null)
      .executeTakeFirst();
    if (!row) throw AppError.notFound('Course');
    if (!isScormType(row.module_type)) throw AppError.unprocessable('NOT_SCORM', 'Only a SCORM course takes a SCORM package.');
    return row;
  }

  /**
   * Upload pipeline (master spec 5.3): ZIP bytes and size, safe unpacking, manifest, SHA-256, storage.
   * The draft points at the new package in the same transaction; the package it replaces is deleted
   * (and later purged) unless a published version uses it.
   */
  async upload(actor: Actor, meta: RequestMeta, courseId: string, file: IncomingFile, declaredBytes: number): Promise<CourseDetail> {
    const name = cleanFilename(file.filename);
    try {
      await this.scormCourse(actor, courseId);
      await this.assets.checkSpace(actor, meta, name, Math.min(declaredBytes, MAX_UPLOAD_BYTES), false);
    } catch (err) {
      file.stream.resume();
      throw err;
    }
    let temp: TempFile;
    try {
      temp = await this.storage.receive(file.stream as Readable, MAX_UPLOAD_BYTES);
    } catch (err) {
      if (err instanceof FileTooLargeError) {
        await this.rejected(actor, meta, courseId, name, 'too_large', []);
        throw new AppError(413, 'FILE_TOO_LARGE', 'Files can be up to 250 MB.');
      }
      await this.rejected(actor, meta, courseId, name, 'interrupted', []).catch(() => undefined);
      throw err;
    }

    const packageId = newId();
    let zipKey: string | null = null;
    let unpacked = false;
    try {
      if (!looksLikeZip(temp.head)) throw new ScormPackageError([`“${name}” is not a ZIP file. Upload the .zip file your authoring tool exported.`], 'not_zip');
      await this.assets.checkSpace(actor, meta, name, temp.size, true);
      const imported = await importScormZip(this.storage, this.storage.localPath(temp), actor.tenantId, packageId, this.limits);
      unpacked = true;
      const totalBytes = temp.size + imported.unpackedBytes;
      zipKey = await this.storage.commit(temp, actor.tenantId);
      const assetId = newId();
      const m = imported.manifest;
      const ref: ScormPackageRef = {
        packageId,
        assetId,
        fileName: name,
        version: m.version,
        schemaVersion: m.schemaVersion,
        title: m.title,
        launchHref: m.launch.href,
        sha256: temp.sha256,
        fileCount: imported.fileCount,
        unpackedBytes: imported.unpackedBytes,
      };
      const key = zipKey;
      await this.uow.run(toUowActor(actor), meta, async (ctx) => {
        await this.assets.checkQuotaLocked(ctx.tx, actor.tenantId, totalBytes);
        const draft = await ctx.tx
          .selectFrom('course_drafts')
          .select(['config', 'module_type'])
          .where('course_id', '=', courseId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        await ctx.tx
          .insertInto('content_assets')
          .values({
            id: assetId,
            tenant_id: actor.tenantId,
            course_version_id: null,
            asset_role: 'SCORM_ZIP',
            original_filename: name,
            storage_key: key,
            mime_type: 'application/zip',
            // The quota counts the ZIP and its unpacked files.
            size_bytes: totalBytes,
            sha256: temp.sha256,
            duration_seconds: null,
            page_count: null,
            extracted_text: null,
            uploaded_by: actor.userId,
          })
          .execute();
        await ctx.tx
          .insertInto('scorm_packages')
          .values({
            id: packageId,
            tenant_id: actor.tenantId,
            course_id: courseId,
            asset_id: assetId,
            scorm_version: m.version,
            schema_version: m.schemaVersion,
            title: m.title,
            launch_href: m.launch.href,
            manifest: JSON.stringify(m),
            file_count: imported.fileCount,
            unpacked_bytes: imported.unpackedBytes,
            zip_sha256: temp.sha256,
            uploaded_by: actor.userId,
          })
          .execute();
        const previous = scormOf(draft.config);
        const config = { ...draft.config, contentItems: [], scorm: ref };
        await ctx.tx
          .updateTable('course_drafts')
          .set({ config: JSON.stringify(config), module_type: SCORM_MODULE_TYPE[m.version], updated_by: actor.userId })
          .where('course_id', '=', courseId)
          .execute();
        let replacedDeleted = false;
        if (previous) {
          const used = await ctx.tx.selectFrom('course_version_assets').select('asset_id').where('asset_id', '=', previous.assetId).executeTakeFirst();
          if (!used) {
            await ctx.tx.updateTable('content_assets').set({ deleted_at: clock.now() }).where('id', '=', previous.assetId).where('deleted_at', 'is', null).execute();
            replacedDeleted = true;
          }
        }
        await ctx.audit({
          action: 'scorm.package_upload',
          resourceType: 'course',
          resourceId: courseId,
          details: {
            name,
            packageId,
            assetId,
            sha256: temp.sha256,
            zipBytes: temp.size,
            unpackedBytes: imported.unpackedBytes,
            fileCount: imported.fileCount,
            version: m.version,
            schemaVersion: m.schemaVersion,
            launchHref: m.launch.href,
            moduleType: SCORM_MODULE_TYPE[m.version],
            replacedPackageId: previous?.packageId ?? null,
            replacedPackageDeleted: replacedDeleted,
          },
        });
      });
    } catch (err) {
      if (zipKey) await this.storage.remove(zipKey).catch(() => undefined);
      else await this.storage.discard(temp).catch(() => undefined);
      if (unpacked) await this.storage.removePackage(actor.tenantId, packageId).catch(() => undefined);
      if (err instanceof ScormPackageError) {
        await this.rejected(actor, meta, courseId, name, err.reason, err.problems).catch(() => undefined);
        throw AppError.unprocessable('SCORM_INVALID', 'This SCORM package cannot be used.', { problems: err.problems });
      }
      if (err instanceof AppError && err.code === 'QUOTA_EXCEEDED') {
        await this.rejected(actor, meta, courseId, name, 'quota_exceeded', []).catch(() => undefined);
      } else if (!(err instanceof AppError)) {
        this.logger.error(`SCORM upload failed: ${err instanceof Error ? err.message : String(err)}`);
        await this.rejected(actor, meta, courseId, name, 'error', []).catch(() => undefined);
      }
      throw err;
    }
    return this.courses.get(actor, courseId);
  }

  private async rejected(actor: Actor, meta: RequestMeta, courseId: string, name: string, reason: string, problems: string[]) {
    await this.uow.run(toUowActor(actor), meta, (ctx) =>
      ctx.audit({ action: 'scorm.package_rejected', resourceType: 'course', resourceId: courseId, details: { name, reason, problems } }),
    );
  }

  /** An author's preview of the draft's package: browse mode, nothing is saved. */
  async preview(actor: Actor, courseId: string): Promise<ScormLaunch> {
    const course = await this.scormCourse(actor, courseId);
    const pkg = scormOf(course.config);
    if (!pkg) throw AppError.unprocessable('NO_PACKAGE', 'Upload a SCORM package first.');
    const sessionId = randomUUID();
    const token = await this.tokens.sign({
      userId: actor.userId,
      tenantId: actor.tenantId,
      packageId: pkg.packageId,
      attemptId: null,
      enrollmentId: null,
      mode: 'browse',
      sessionId,
    });
    return {
      mode: 'browse',
      attemptId: null,
      sessionId,
      launchUrl: scormLaunchUrl(token, pkg.launchHref),
      expiresAt: new Date(clock.now().getTime() + SCORM_LINK_TTL_SECONDS * 1000).toISOString(),
    };
  }
}

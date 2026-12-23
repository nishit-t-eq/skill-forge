import { Body, Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post, Put, Req, Res } from '@nestjs/common';
import { scormCommitSchema, scormSettingsSchema, type CourseDetail, type ScormCommitResult, type ScormLaunch, type ScormSettingsView } from '@skillforge/shared';
import type { Request, Response } from 'express';
import { readFile } from 'node:fs/promises';
import type { Actor, RequestMeta } from '../../common/actor';
import { NoAuditNeeded } from '../../common/audit-context';
import { AppError } from '../../common/errors';
import { CONFIG, type AppConfig } from '../../config/config';
import { CurrentActor, Public, RateLimited, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { AssetService, TOO_MANY_UPLOADS_MESSAGE } from '../content/asset.service';
import { parseRange } from '../content/http-range';
import { singleFile } from '../content/multipart';
import { FILE_STORAGE, type FileStorage, safePackagePath } from '../content/storage/file-storage';
import { UploadLimiter } from '../content/upload-limiter';
import { injectRuntime, isHtml, MAX_INJECT_BYTES, mimeFor, packageHeaders } from './package-files';
import { ScormPackageService } from './scorm-package.service';
import { ScormPlayerService } from './scorm-player.service';
import { ScormSettingsService } from './scorm-settings.service';

const uuid = new ParseUUIDPipe();

/** Settings → Exam integrity, SCORM part: the company minimum time for a SCORM pass (ADR-029). L&D Admin and Super Admin. */
@RequirePermission('integrity:configure')
@Controller('settings/scorm')
export class ScormSettingsController {
  constructor(private readonly settings: ScormSettingsService) {}

  @Get()
  view(@CurrentActor() actor: Actor): Promise<ScormSettingsView> {
    return this.settings.view(actor);
  }

  /** Audited as scorm_settings.update with the old and new value. */
  @Put()
  update(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Body() body: unknown): Promise<ScormSettingsView> {
    return this.settings.update(actor, meta, parse(scormSettingsSchema, body));
  }
}

/** Authors: upload a course's SCORM package and preview it (ADR-026). */
@Controller('courses')
@RequirePermission('content:manage')
export class ScormAuthorController {
  constructor(
    private readonly packages: ScormPackageService,
    private readonly assets: AssetService,
    private readonly limiter: UploadLimiter,
  ) {}

  /** Audited as scorm.package_upload, or scorm.package_rejected with the reasons. */
  @RateLimited('upload')
  @Post(':id/scorm-package')
  async upload(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Req() req: Request): Promise<CourseDetail> {
    const slot = await this.limiter.acquire(actor.userId);
    if (!slot) {
      req.resume();
      await this.assets.refuseUpload(actor, meta, 'too_many_uploads');
      throw new AppError(429, 'TOO_MANY_UPLOADS', TOO_MANY_UPLOADS_MESSAGE);
    }
    try {
      const declared = Number(req.get('content-length') ?? 0);
      return (await singleFile(req, (file) => this.packages.upload(actor, meta, id, file, Number.isFinite(declared) && declared > 0 ? declared : 0))) as CourseDetail;
    } finally {
      await this.limiter.release(actor.userId, slot).catch(() => undefined);
    }
  }

  @NoAuditNeeded('Issues a short-lived preview link; nothing is saved while previewing (ADR-026)')
  @Post(':id/scorm-preview')
  @HttpCode(200)
  preview(@CurrentActor() actor: Actor, @Param('id', uuid) id: string): Promise<ScormLaunch> {
    return this.packages.preview(actor, id);
  }
}

/** Learners: launch a SCORM course and save what the package reports (ADR-026). */
@Controller('my')
@RequirePermission('learning:self')
export class ScormLearnerController {
  constructor(private readonly player: ScormPlayerService) {}

  /** Audited as scorm.attempt_start when a new attempt starts; resuming or reviewing changes nothing. */
  @Post('enrollments/:id/scorm/launch')
  @HttpCode(200)
  launch(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string): Promise<ScormLaunch> {
    return this.player.launch(actor, meta, id);
  }

  @NoAuditNeeded('Commits arrive every few seconds and are written to the hash-chained attempt_events history; finishing an attempt and completing the course are audited')
  @Post('scorm-attempts/:id/commit')
  @HttpCode(200)
  commit(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Body() body: unknown): Promise<ScormCommitResult> {
    return this.player.commit(actor, meta, id, parse(scormCommitSchema, body));
  }
}

/**
 * Package files for the sandboxed player frame (ADR-026). The signed link in the path is the only key:
 * the frame has no cookies or session. Pages get the SCORM API object added before their own scripts.
 */
@Controller('scorm')
export class ScormContentController {
  /**
   * The app's own origin, which the player frame posts SCORM data to. Taken from APP_BASE_URL (or the
   * server name), never from the Host header: nginx may drop a non-standard port from it, and the
   * browser then refuses every message, so nothing would be saved.
   */
  private readonly appOrigin: string;

  constructor(
    private readonly player: ScormPlayerService,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
    @Inject(CONFIG) config: AppConfig,
  ) {
    this.appOrigin = new URL(config.APP_BASE_URL).origin;
  }

  @Public()
  @Get('play/:token/*path')
  async file(@Param('token') token: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const notFound = () => {
      res.status(404).setHeader('Cache-Control', 'no-store').type('text/plain').send('Not found');
    };
    const raw = (req.params as Record<string, unknown>).path;
    const rel = Array.isArray(raw) ? raw.join('/') : typeof raw === 'string' ? raw : '';
    const path = safePackagePath(rel);
    const access = path ? await this.player.access(token) : null;
    if (!access || !path) return notFound();
    let key: string;
    let size: number;
    try {
      key = this.storage.packageFileKey(access.tenantId, access.packageId, path);
      size = await this.storage.size(key);
    } catch {
      return notFound();
    }
    const origin = this.appOrigin;
    for (const [h, v] of Object.entries(packageHeaders(origin))) res.setHeader(h, v);
    res.setHeader('Content-Type', mimeFor(path));
    if (isHtml(path) && size <= MAX_INJECT_BYTES) {
      const html = await readFile(this.storage.localPath(key), 'utf8');
      const body = injectRuntime(html, await this.player.boot(access, origin));
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).send(body);
      return;
    }
    res.setHeader('Cache-Control', 'private, max-age=600');
    res.setHeader('Accept-Ranges', 'bytes');
    const range = parseRange(req.get('range'), size);
    if (range === 'unsatisfiable') {
      res.status(416).setHeader('Content-Range', `bytes */${size}`).end();
      return;
    }
    if (range) {
      res.status(206);
      res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
      res.setHeader('Content-Length', String(range.end - range.start + 1));
    } else {
      res.status(200);
      res.setHeader('Content-Length', String(size));
    }
    const stream = await this.storage.openRead(key, range);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }
}

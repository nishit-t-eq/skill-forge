import { Controller, Delete, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query, Req, Res } from '@nestjs/common';
import { listQuerySchema, type AssetItem, type UploadAssetResponse } from '@skillforge/shared';
import type { Request, Response } from 'express';
import type { Actor, RequestMeta } from '../../common/actor';
import { NoAuditNeeded } from '../../common/audit-context';
import {
  AllowFileSessionCookie,
  Authenticated,
  CurrentActor,
  FILE_SESSION_COOKIE,
  FILE_SESSION_COOKIE_PATH,
  RateLimited,
  ReqMeta,
  RequirePermission,
} from '../../common/decorators';
import { parse } from '../../common/zod';
import { CONFIG, type AppConfig } from '../../config/config';
import { FILE_SESSION_TTL_SECONDS, TokenService } from '../iam/token.service';
import { AssetService } from './asset.service';
import { parseRange } from './http-range';
import { singleFile } from './multipart';
import { FILE_STORAGE, type FileStorage } from './storage/file-storage';

@Controller('assets')
export class AssetController {
  constructor(
    private readonly assets: AssetService,
    private readonly tokens: TokenService,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  @RequirePermission('content:manage')
  @RateLimited('upload')
  @Post()
  upload(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Req() req: Request): Promise<UploadAssetResponse> {
    return singleFile(req, (file) => this.assets.upload(actor, meta, file)) as Promise<UploadAssetResponse>;
  }

  @RequirePermission('content:manage')
  @Get()
  list(@CurrentActor() actor: Actor, @Query() raw: unknown): Promise<AssetItem[]> {
    const { q, kind } = parse(listQuerySchema, raw);
    return this.assets.list(actor, q, kind);
  }

  /**
   * Sets the viewing cookie used by video, image and PDF viewers, which cannot send the Bearer
   * header (ADR-011). Scoped to the asset routes, one hour, renewed by the app before viewing.
   */
  @Authenticated()
  @NoAuditNeeded('Issues a short-lived viewing cookie; no data changes (ADR-011)')
  @Post('file-session')
  @HttpCode(204)
  async fileSession(@CurrentActor() actor: Actor, @Res({ passthrough: true }) res: Response): Promise<void> {
    res.cookie(FILE_SESSION_COOKIE, await this.tokens.signFileSession(actor), {
      httpOnly: true,
      secure: this.config.cookieSecure,
      sameSite: 'strict',
      path: FILE_SESSION_COOKIE_PATH,
      maxAge: FILE_SESSION_TTL_SECONDS * 1000,
    });
  }

  @RequirePermission('content:manage')
  @Get(':id')
  get(@CurrentActor() actor: Actor, @Param('id', new ParseUUIDPipe()) id: string): Promise<AssetItem> {
    return this.assets.get(actor, id);
  }

  @RequirePermission('content:manage')
  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', new ParseUUIDPipe()) id: string) {
    await this.assets.remove(actor, meta, id);
  }

  /** The file itself, with byte ranges for video seeking (spec 4.3). */
  @Authenticated()
  @AllowFileSessionCookie()
  @Get(':id/file')
  async file(@CurrentActor() actor: Actor, @Param('id', new ParseUUIDPipe()) id: string, @Req() req: Request, @Res() res: Response) {
    const asset = await this.assets.fileFor(actor, id);
    const size = await this.storage.size(asset.storageKey).catch(() => null);
    if (size === null) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'File not found' } });
      return;
    }
    const range = parseRange(req.get('range'), size);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', asset.mimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    res.setHeader('Cache-Control', 'private, no-store');
    const disposition = asset.kind === 'DOCX' ? 'attachment' : 'inline';
    res.setHeader('Content-Disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(asset.name)}`);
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
    const stream = await this.storage.openRead(asset.storageKey, range);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }
}

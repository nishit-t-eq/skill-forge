import { Controller, Delete, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post, Req, Res } from '@nestjs/common';
import type { SubmissionFileView } from '@skillforge/shared';
import type { Request, Response } from 'express';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { CurrentActor, RateLimited, ReqMeta, RequirePermission } from '../../common/decorators';
import { TOO_MANY_UPLOADS_MESSAGE } from '../content/asset.service';
import { singleFile } from '../content/multipart';
import { FILE_STORAGE, type FileStorage } from '../content/storage/file-storage';
import { UploadLimiter } from '../content/upload-limiter';
import { sendDownload } from './submission-download';
import { SubmissionService } from './submission.service';

const uuid = new ParseUUIDPipe();

/** Homework hand-in files on one's own open attempt (spec 7.2, ADR-025). */
@RequirePermission('learning:self')
@Controller('my/attempts/:id/files')
export class SubmissionController {
  constructor(
    private readonly submissions: SubmissionService,
    private readonly limiter: UploadLimiter,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
  ) {}

  @Get()
  list(@CurrentActor() actor: Actor, @Param('id', uuid) id: string): Promise<SubmissionFileView[]> {
    return this.submissions.list(actor, id);
  }

  /** Adds one file (multipart field "file"): up to 5 per attempt, 25 MB each, listed types only. */
  @RateLimited('upload')
  @Post()
  async upload(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Req() req: Request): Promise<SubmissionFileView> {
    const slot = await this.limiter.acquire(actor.userId);
    if (!slot) {
      req.resume();
      throw new AppError(429, 'TOO_MANY_UPLOADS', TOO_MANY_UPLOADS_MESSAGE);
    }
    try {
      const declared = Number(req.get('content-length') ?? 0);
      return (await singleFile(req, (file) => this.submissions.upload(actor, meta, id, file, Number.isFinite(declared) && declared > 0 ? declared : 0))) as SubmissionFileView;
    } finally {
      await this.limiter.release(actor.userId, slot).catch(() => undefined);
    }
  }

  @Delete(':fileId')
  @HttpCode(204)
  async remove(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Param('fileId', uuid) fileId: string): Promise<void> {
    await this.submissions.remove(actor, meta, id, fileId);
  }

  /** The file, as a download only. */
  @Get(':fileId')
  async download(@CurrentActor() actor: Actor, @Param('id', uuid) id: string, @Param('fileId', uuid) fileId: string, @Res() res: Response): Promise<void> {
    await sendDownload(res, this.storage, await this.submissions.download(actor, id, fileId));
  }
}

import { Controller, HttpCode, Post, Req } from '@nestjs/common';
import { PEOPLE_IMPORT_MAX_BYTES, type PeopleImportApplyResult, type PeopleImportPreview } from '@skillforge/shared';
import type { Request } from 'express';
import type { Actor, RequestMeta } from '../../common/actor';
import { NoAuditNeeded } from '../../common/audit-context';
import { CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { AppError } from '../../common/errors';
import { readSmallTextUpload } from './csv-upload';
import { PeopleImportService, type PeopleImportUpload } from './people-import.service';

const TOO_LARGE = 'The file is larger than 1 MB. Split it into smaller files.';

async function readUpload(req: Request): Promise<PeopleImportUpload & { previewToken: string | undefined }> {
  const upload = await readSmallTextUpload(req, PEOPLE_IMPORT_MAX_BYTES, TOO_LARGE);
  return {
    fileName: upload.fileName,
    text: upload.text,
    createMissing: upload.fields.createMissing === 'true',
    previewToken: upload.fields.previewToken,
  };
}

/**
 * People import from a CSV file (ADR-020). Both steps take the file as multipart/form-data in a
 * field named "file", with `createMissing` ("true" or "false"); apply also takes `previewToken`.
 */
@Controller('users/import')
export class PeopleImportController {
  constructor(private readonly imports: PeopleImportService) {}

  @RequirePermission('user:manage')
  @Post('preview')
  @HttpCode(200)
  @NoAuditNeeded('Preview only; nothing is saved')
  async preview(@CurrentActor() actor: Actor, @Req() req: Request): Promise<PeopleImportPreview> {
    return this.imports.preview(actor, await readUpload(req));
  }

  @RequirePermission('user:manage')
  @Post('apply')
  @HttpCode(200)
  async apply(@CurrentActor() actor: Actor, @Req() req: Request, @ReqMeta() meta: RequestMeta): Promise<PeopleImportApplyResult> {
    const upload = await readUpload(req);
    if (!upload.previewToken) throw AppError.badRequest('PREVIEW_REQUIRED', 'Preview the file before applying it.');
    return this.imports.apply(actor, upload, upload.previewToken, meta);
  }
}

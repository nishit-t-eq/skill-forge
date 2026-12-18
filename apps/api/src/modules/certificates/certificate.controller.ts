import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Res } from '@nestjs/common';
import {
  certificateListQuerySchema,
  revokeCertificateSchema,
  type CertificateItem,
  type CertificateListResponse,
  type PublicCertificate,
} from '@skillforge/shared';
import type { Response } from 'express';
import type { Actor, RequestMeta } from '../../common/actor';
import { CurrentActor, Public, RateLimited, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { CertificateService } from './certificate.service';

const uuid = new ParseUUIDPipe();

/** Certificates (master spec 12 and 15.2, ADR-018). */
@Controller()
export class CertificateController {
  constructor(private readonly certificates: CertificateService) {}

  /** The register: L&D Admin, Super Admin and Auditor see everyone; managers see their team. */
  @RequirePermission('certificate:register')
  @Get('certificates')
  list(@CurrentActor() actor: Actor, @Query() query: unknown): Promise<CertificateListResponse> {
    return this.certificates.list(actor, parse(certificateListQuerySchema, query));
  }

  @RequirePermission('certificate:read')
  @Get('my/certificates')
  mine(@CurrentActor() actor: Actor): Promise<CertificateItem[]> {
    return this.certificates.mine(actor);
  }

  @RequirePermission('certificate:read')
  @Get('certificates/:id/pdf')
  async pdf(@CurrentActor() actor: Actor, @Param('id', uuid) id: string, @Res() res: Response): Promise<void> {
    const file = await this.certificates.exportPdf(actor, id);
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Length', String(file.buffer.length));
    res.end(file.buffer);
  }

  @RequirePermission('certificate:revoke')
  @Post('certificates/:id/revoke')
  @HttpCode(200)
  revoke(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Body() body: unknown): Promise<CertificateItem> {
    return this.certificates.revoke(actor, meta, id, parse(revokeCertificateSchema, body));
  }

  /** The public check behind /verify/:uuid. No sign-in; limited per address like sign-in. */
  @Public()
  @RateLimited('verify')
  @Get('public/certificates/:uuid')
  verify(@Param('uuid') credentialUuid: string): Promise<PublicCertificate> {
    return this.certificates.publicView(credentialUuid);
  }
}

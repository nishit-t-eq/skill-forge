import { Body, Controller, Get, Put } from '@nestjs/common';
import { companyTimeZoneSchema, type CompanySettingsView } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { Authenticated, CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { CompanySettingsService } from './company-settings.service';

/**
 * Settings → Company (ADR-030 item 4). Reading is open to everyone signed in (the web shows business
 * dates in the company zone); changing it needs `integrity:configure` (L&D Admin and Super Admin), the
 * permission that already guards the company-wide settings page.
 */
@Controller('settings/company')
export class CompanySettingsController {
  constructor(private readonly settings: CompanySettingsService) {}

  @Authenticated()
  @Get()
  view(@CurrentActor() actor: Actor): Promise<CompanySettingsView> {
    return this.settings.view(actor);
  }

  /** Audited as company_settings.update with the old and new zone. */
  @RequirePermission('integrity:configure')
  @Put()
  update(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Body() body: unknown): Promise<CompanySettingsView> {
    return this.settings.update(actor, meta, parse(companyTimeZoneSchema, body));
  }
}

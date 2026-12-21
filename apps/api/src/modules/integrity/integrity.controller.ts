import { Body, Controller, Get, HttpCode, Post, Put } from '@nestjs/common';
import { updateIntegrityPolicySchema, type IntegrityPolicyView } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { IntegrityPolicyService } from './integrity-policy.service';

/** Settings → Exam integrity (spec 4.4): the company's integrity rules, versioned. L&D Admin and Super Admin. */
@RequirePermission('integrity:configure')
@Controller('settings/integrity-policy')
export class IntegrityController {
  constructor(private readonly policies: IntegrityPolicyService) {}

  @Get()
  view(@CurrentActor() actor: Actor): Promise<IntegrityPolicyView> {
    return this.policies.view(actor);
  }

  @Put()
  update(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Body() body: unknown): Promise<IntegrityPolicyView> {
    return this.policies.update(actor, meta, parse(updateIntegrityPolicySchema, body).rules);
  }

  @Post('reset')
  @HttpCode(200)
  reset(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta): Promise<IntegrityPolicyView> {
    return this.policies.reset(actor, meta);
  }
}

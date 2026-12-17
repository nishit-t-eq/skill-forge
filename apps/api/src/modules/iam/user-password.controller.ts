import { Controller, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import type { PasswordStatus, TemporaryPasswordResult } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { CurrentActor, RateLimited, ReqMeta, RequirePermission } from '../../common/decorators';
import { PasswordService } from './password.service';

const uuid = new ParseUUIDPipe();

/** Admin actions for password sign-in (ADR-015). */
@Controller('users/:id')
export class UserPasswordController {
  constructor(private readonly passwords: PasswordService) {}

  /** Issues a temporary password, returned once. The person must choose their own at the next sign-in. */
  @RequirePermission('user:manage')
  @RateLimited('auth')
  @Post('temporary-password')
  @HttpCode(200)
  setTemporary(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string): Promise<TemporaryPasswordResult> {
    return this.passwords.setTemporary(actor, id, meta);
  }

  @RequirePermission('user:manage')
  @Post('unlock')
  @HttpCode(200)
  unlock(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string): Promise<{ status: PasswordStatus }> {
    return this.passwords.unlock(actor, id, meta);
  }
}

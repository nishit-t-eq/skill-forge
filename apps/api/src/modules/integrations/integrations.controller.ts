import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Req } from '@nestjs/common';
import {
  createApiKeySchema,
  createWebhookSchema,
  resourceSyncEnvelopeSchema,
  updateWebhookSchema,
  type ApiKeyItem,
  type ApiKeyListResponse,
  type CreatedApiKey,
  type ResourceSyncResponse,
  type TrainingStatusResponse,
  type WebhookDeliveriesResponse,
  type WebhookEndpointItem,
  type WebhookListResponse,
  type WebhookWithSecret,
} from '@skillforge/shared';
import type { Request } from 'express';
import type { Actor, RequestMeta } from '../../common/actor';
import { toUowActor } from '../../common/unit-of-work';
import { CurrentActor, RateLimited, ReqMeta, RequirePermission } from '../../common/decorators';
import { AppError } from '../../common/errors';
import { parse } from '../../common/zod';
import { ApiKeyRoute, apiKeyUowActor } from '../iam/api-key-auth';
import { ScopeService } from '../iam/scope.service';
import { ResourceSyncService } from '../matrix/resource-sync.service';
import { ApiKeyService } from './api-key.service';
import { TrainingStatusService } from './training-status.service';
import { WebhookService } from './webhook.service';
import type { SendOutcome } from './webhook-dispatcher';

/** The integration routes other company systems call with an API key (master spec 13.2, ADR-023). */
@Controller('integrations')
export class IntegrationsController {
  constructor(
    private readonly resourceSync: ResourceSyncService,
    private readonly trainingStatus: TrainingStatusService,
    private readonly scope: ScopeService,
  ) {}

  /** API key with resource-sync:write (whole company), or a signed-in user with integration:resource-sync (their scope). */
  @ApiKeyRoute('resource-sync:write', { userPermission: 'integration:resource-sync' })
  @RequirePermission('integration:resource-sync')
  @Post('resource-sync')
  @HttpCode(200)
  async sync(@Req() req: Request, @Body() body: unknown, @ReqMeta() meta: RequestMeta): Promise<ResourceSyncResponse> {
    const { records } = parse(resourceSyncEnvelopeSchema, body);
    if (req.apiKey) {
      const key = req.apiKey;
      return this.resourceSync.sync({ actor: apiKeyUowActor(key), visibility: { all: true }, apiKey: { id: key.id, name: key.name } }, records, meta);
    }
    const actor = req.actor!;
    return this.resourceSync.sync({ actor: toUowActor(actor), visibility: await this.scope.visibility(actor) }, records, meta);
  }

  @ApiKeyRoute('training-status:read')
  @Get('users/:email/training-status')
  status(@Req() req: Request, @Param('email') email: string): Promise<TrainingStatusResponse> {
    if (!req.apiKey) throw AppError.unauthorized('This route needs an API key.', 'API_KEY_REQUIRED');
    return this.trainingStatus.forEmail(req.apiKey.tenantId, email);
  }
}

/** API keys on the Integrations page (Super Admin). */
@Controller('admin/api-keys')
export class ApiKeyAdminController {
  constructor(private readonly keys: ApiKeyService) {}

  @RequirePermission('integration:manage')
  @Get()
  list(@CurrentActor() actor: Actor): Promise<ApiKeyListResponse> {
    return this.keys.list(actor);
  }

  @RequirePermission('integration:manage')
  @Post()
  create(@CurrentActor() actor: Actor, @Body() body: unknown, @ReqMeta() meta: RequestMeta): Promise<CreatedApiKey> {
    return this.keys.create(actor, parse(createApiKeySchema, body), meta);
  }

  @RequirePermission('integration:manage')
  @Post(':id/revoke')
  @HttpCode(200)
  revoke(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string, @ReqMeta() meta: RequestMeta): Promise<ApiKeyItem> {
    return this.keys.revoke(actor, id, meta);
  }
}

/** Webhook endpoints on the Integrations page (Super Admin). */
@Controller('admin/webhooks')
export class WebhookAdminController {
  constructor(private readonly webhooks: WebhookService) {}

  @RequirePermission('integration:manage')
  @Get()
  list(@CurrentActor() actor: Actor): Promise<WebhookListResponse> {
    return this.webhooks.list(actor);
  }

  @RequirePermission('integration:manage')
  @Post()
  create(@CurrentActor() actor: Actor, @Body() body: unknown, @ReqMeta() meta: RequestMeta): Promise<WebhookWithSecret> {
    return this.webhooks.create(actor, parse(createWebhookSchema, body), meta);
  }

  @RequirePermission('integration:manage')
  @Patch(':id')
  update(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @ReqMeta() meta: RequestMeta): Promise<WebhookEndpointItem> {
    return this.webhooks.update(actor, id, parse(updateWebhookSchema, body), meta);
  }

  @RequirePermission('integration:manage')
  @Post(':id/rotate-secret')
  @HttpCode(200)
  rotate(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string, @ReqMeta() meta: RequestMeta): Promise<WebhookWithSecret> {
    return this.webhooks.rotateSecret(actor, id, meta);
  }

  @RequirePermission('integration:manage')
  @Delete(':id')
  @HttpCode(204)
  remove(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string, @ReqMeta() meta: RequestMeta): Promise<void> {
    return this.webhooks.remove(actor, id, meta);
  }

  @RequirePermission('integration:manage')
  @RateLimited('webhook-test')
  @Post(':id/test')
  @HttpCode(200)
  test(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string, @ReqMeta() meta: RequestMeta): Promise<SendOutcome & { deliveryId: number }> {
    return this.webhooks.test(actor, id, meta);
  }

  @RequirePermission('integration:manage')
  @Get(':id/deliveries')
  deliveries(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string): Promise<WebhookDeliveriesResponse> {
    return this.webhooks.deliveries(actor, id);
  }
}

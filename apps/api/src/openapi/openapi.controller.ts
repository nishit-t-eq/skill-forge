import { Controller, Get, Header } from '@nestjs/common';
import { RequirePermission } from '../common/decorators';
import document from './openapi.generated.json';

/**
 * The OpenAPI 3.1 description of this API, for Super Admins and L&D Admins (`user:manage`). It is the
 * copy generated with `docs/openapi.yaml` by `pnpm openapi`; the tests fail when either is out of date.
 */
@Controller()
export class OpenApiController {
  @RequirePermission('user:manage')
  @Get('openapi.json')
  @Header('Cache-Control', 'private, no-store')
  openapi(): object {
    return document;
  }
}

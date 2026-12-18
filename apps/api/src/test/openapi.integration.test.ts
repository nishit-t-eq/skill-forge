import type { NestExpressApplication } from '@nestjs/platform-express';
import type { CreatedApiKey } from '@skillforge/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DB } from '../db/database';
import { bootApp, login, resetDatabase } from './helpers';

describe('GET /api/v1/openapi.json', () => {
  let app: NestExpressApplication;
  let db: DB;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    ({ db } = await resetDatabase());
    app = await bootApp();
    for (const who of ['admin', 'lnd', 'auditor', 'manager.eng', 'omar'])
      tokens[who] = (await login(app, who)).token;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ authorization: `Bearer ${tokens[who]}` });

  it('serves the document to Super Admins and L&D Admins', async () => {
    for (const who of ['admin', 'lnd']) {
      const res = await http().get('/api/v1/openapi.json').set(as(who)).expect(200);
      expect(res.body.openapi).toBe('3.1.0');
      expect(res.body.paths['/api/v1/integrations/resource-sync'].post['x-access']).toBe('api-key');
      expect(res.headers['cache-control']).toContain('no-store');
    }
  });

  it('refuses managers, auditors, employees, API keys and anonymous callers', async () => {
    for (const who of ['manager.eng', 'auditor', 'omar'])
      await http().get('/api/v1/openapi.json').set(as(who)).expect(403);
    await http().get('/api/v1/openapi.json').expect(401);
    const key = (
      await http()
        .post('/api/v1/admin/api-keys')
        .set(as('admin'))
        .send({ name: 'Docs check', scopes: ['training-status:read'] })
        .expect(201)
    ).body as CreatedApiKey;
    await http()
      .get('/api/v1/openapi.json')
      .set({ authorization: `Bearer ${key.token}` })
      .expect(403);
  });
});

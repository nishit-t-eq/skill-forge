import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildOpenApi } from './build-openapi';
import { generatedFiles } from './generated-files';
import { REPO_ROOT } from './permission-matrix';
import { ROUTE_DOCS } from './route-docs';
import { listRoutes } from './routes';
import { scanControllers } from './source-scan';

type Operation = Record<string, unknown> & { security?: Record<string, string[]>[] };

describe('OpenAPI document and permission matrix (generated from the code)', () => {
  const built = buildOpenApi();
  const paths = built.document.paths as Record<string, Record<string, Operation>>;

  it('documents every route without problems', () => {
    expect(built.problems).toEqual([]);
  });

  it('has every controller route in the document, and nothing else', () => {
    const routes = listRoutes();
    for (const r of routes) expect(paths[r.path]?.[r.method], r.key).toBeDefined();
    const documented = Object.entries(paths).flatMap(([p, ops]) =>
      Object.keys(ops).map((m) => `${m.toUpperCase()} ${p}`),
    );
    expect(documented.sort()).toEqual(routes.map((r) => r.key).sort());
    expect(Object.keys(ROUTE_DOCS).sort()).toEqual(routes.map((r) => r.key).sort());
  });

  it('finds every method with a route decorator among the mounted routes (no controller left out of a module)', () => {
    const mounted = new Set(listRoutes().map((r) => `${r.controllerName}.${r.handlerName}`));
    const decorated = [...scanControllers()].filter(([, s]) => s.isRoute).map(([name]) => name);
    expect(decorated.length).toBeGreaterThan(100);
    expect(decorated.filter((name) => !mounted.has(name))).toEqual([]);
  });

  it('marks public routes, API key routes and permissions', () => {
    for (const r of listRoutes()) {
      const op = paths[r.path]![r.method]!;
      expect(op['x-access'], r.key).toBe(r.access.kind);
      if (r.access.kind === 'public') expect(op.security, r.key).toEqual([]);
      if (r.access.kind === 'permission') {
        expect(op['x-permission'], r.key).toBe(r.access.permission);
        expect(op.security?.[0], r.key).toEqual({ accessToken: [r.access.permission] });
      }
      if (r.access.kind === 'api-key') {
        expect(op['x-api-key-scope'], r.key).toBe(r.access.scope);
        expect(op.security?.[0], r.key).toEqual({ apiKey: [r.access.scope] });
      }
    }
    expect(paths['/api/v1/integrations/resource-sync']!.post!['x-access']).toBe('api-key');
    expect(paths['/api/v1/integrations/users/{email}/training-status']!.get!['x-access']).toBe(
      'api-key',
    );
    expect(paths['/api/v1/public/certificates/{uuid}']!.get!['x-access']).toBe('public');
    expect(paths['/api/v1/openapi.json']!.get!['x-permission']).toBe('user:manage');
  });

  it('uses the shared zod schemas for request bodies', () => {
    const body = (
      paths['/api/v1/courses']!.post!.requestBody as {
        content: Record<string, { schema: { $ref: string } }>;
      }
    ).content['application/json']!.schema;
    expect(body.$ref).toBe('#/components/schemas/CreateCourse');
    const schemas = built.document.components!.schemas as Record<
      string,
      { properties?: Record<string, unknown> }
    >;
    expect(schemas.CreateCourse!.properties).toHaveProperty('title');
  });

  it.each(
    (built.problems.length ? [] : generatedFiles()).map(
      (f) => [relative(REPO_ROOT, f.path), f] as const,
    ),
  )('%s is up to date (run `pnpm openapi` if this fails)', (_name, file) => {
    expect(readFileSync(file.path, 'utf8') === file.content).toBe(true);
  });
});

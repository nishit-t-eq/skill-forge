import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  extendZodWithOpenApi,
  OpenAPIRegistry,
  OpenApiGeneratorV31,
  type ResponseConfig,
  type RouteConfig,
} from '@asteasolutions/zod-to-openapi';
import * as shared from '@skillforge/shared';
import {
  API_KEY_FAILED_CHECKS_PER_MINUTE,
  API_KEY_REQUESTS_PER_MINUTE,
  DEFAULT_ROLE_PERMISSIONS,
  REPORT_QUERY_SCHEMAS,
  ROLE_CODES,
  ROLE_NAMES,
} from '@skillforge/shared';
import type { AnyZodObject, ZodTypeAny } from 'zod';
import { ROUTE_DOCS, TAGS, type RawResponse, type RouteDoc } from './route-docs';
import { listRoutes, type RouteInfo } from './routes';
import { API_SRC_DIR, scanControllers, type HandlerSource } from './source-scan';

export const SHARED_SRC_DIR = join(API_SRC_DIR, '..', '..', '..', 'packages', 'shared', 'src');

/**
 * The zod copy the shared schemas were built with. Under the test runner, `import 'zod'` here can load a
 * second copy (the ES module build), and the OpenAPI extension must patch the copy the schemas use.
 */
const { z } = createRequire(join(SHARED_SRC_DIR, '..', 'package.json'))(
  'zod',
) as typeof import('zod');
extendZodWithOpenApi(z);

/** Exported type and interface names in packages/shared/src → the file that declares them. */
export function sharedTypeIndex(dir = SHARED_SRC_DIR): Map<string, string> {
  const index = new Map<string, string>();
  for (const name of readdirSync(dir)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .sort()) {
    const text = readFileSync(join(dir, name), 'utf8');
    for (const m of text.matchAll(/^export (?:interface|type) ([A-Za-z0-9_]+)/gm))
      index.set(m[1]!, `packages/shared/src/${name}`);
  }
  return index;
}

export interface BuildResult {
  document: ReturnType<OpenApiGeneratorV31['generateDocument']>;
  /** Anything the generator could not document. The tests and the command fail when this is not empty. */
  problems: string[];
  routes: RouteInfo[];
}

const sharedExports = shared as unknown as Record<string, unknown>;

/** `createCourseSchema` → `CreateCourse`. */
const componentName = (schemaName: string) =>
  schemaName.replace(/Schema$/, '').replace(/^./, (c) => c.toUpperCase());

const isZod = (value: unknown): value is ZodTypeAny =>
  typeof value === 'object' && value !== null && '_def' in value && 'safeParse' in value;

function rolesWith(permission: string): string {
  const roles = ROLE_CODES.filter((r) =>
    (DEFAULT_ROLE_PERMISSIONS[r] as readonly string[]).includes(permission),
  ).map((r) => ROLE_NAMES[r]);
  return roles.length ? roles.join(', ') : 'no role by default';
}

function accessText(route: RouteInfo): string {
  const a = route.access;
  const lines: string[] = [];
  if (a.kind === 'public') lines.push('**Access:** public, no sign-in.');
  if (a.kind === 'signed-in') lines.push('**Access:** any signed-in user.');
  if (a.kind === 'permission')
    lines.push(
      `**Access:** permission \`${a.permission}\` (by default: ${rolesWith(a.permission)}).`,
    );
  if (a.kind === 'api-key') {
    lines.push(
      `**Access:** API key with \`${a.scope}\`` +
        (a.userPermission
          ? `, or a signed-in user with permission \`${a.userPermission}\` (by default: ${rolesWith(a.userPermission)}).`
          : '. Signed-in users cannot call it.'),
    );
    lines.push(
      `With a key: at most ${API_KEY_REQUESTS_PER_MINUTE} requests a minute per key, and at most ${API_KEY_FAILED_CHECKS_PER_MINUTE} requests with a wrong key a minute per network address (then \`429 RATE_LIMITED\`).`,
    );
  }
  if (route.fileCookie)
    lines.push('Also accepts the `sf_fs` file viewing cookie instead of the Authorization header.');
  if (route.rateLimitBucket)
    lines.push(`Limited per network address and minute (\`${route.rateLimitBucket}\`).`);
  return lines.join(' ');
}

function security(route: RouteInfo): RouteConfig['security'] {
  const a = route.access;
  if (a.kind === 'public') return [];
  if (a.kind === 'api-key')
    return [
      { apiKey: [a.scope] },
      ...(a.userPermission ? [{ accessToken: [a.userPermission] }] : []),
    ];
  const token = { accessToken: a.kind === 'permission' ? [a.permission] : [] };
  return route.fileCookie ? [token, { fileCookie: [] }] : [token];
}

function typeSchema(
  typeText: string,
  types: Map<string, string>,
  used: Set<string>,
): Record<string, unknown> {
  const array = /^([A-Za-z0-9_]+)\[\]$/.exec(typeText);
  const single = /^([A-Za-z0-9_]+)$/.exec(typeText);
  const name = array?.[1] ?? single?.[1];
  if (name && types.has(name)) {
    used.add(name);
    const ref = { $ref: `#/components/schemas/${name}` };
    return array ? { type: 'array', items: ref } : ref;
  }
  return { type: 'object', 'x-typescript-type': typeText };
}

function rawResponse(raw: RawResponse): ResponseConfig {
  return raw.contentType
    ? {
        description: raw.description,
        content: {
          [raw.contentType]: {
            schema: raw.contentType.startsWith('application/json')
              ? { type: 'object' }
              : { type: 'string', format: 'binary' },
          },
        },
      }
    : { description: raw.description };
}

function successResponse(
  route: RouteInfo,
  src: HandlerSource,
  doc: RouteDoc,
  types: Map<string, string>,
  used: Set<string>,
  problems: string[],
): [string, ResponseConfig] {
  const defaultStatus = route.httpCode ?? (route.method === 'post' ? 201 : 200);
  if (typeof doc.response === 'object')
    return [String(doc.response.status ?? defaultStatus), rawResponse(doc.response)];
  if (src.writesResponse)
    problems.push(
      `${route.key}: writes its own response; describe it with a raw \`response\` in route-docs.ts`,
    );
  const typeText = doc.response ?? src.returnType;
  if (typeText === 'void' || (typeText === undefined && defaultStatus === 204))
    return [String(defaultStatus), { description: 'Done. No content.' }];
  if (!typeText) {
    problems.push(
      `${route.key}: ${route.controllerName}.${route.handlerName} has no return type; add one, or a \`response\` in route-docs.ts`,
    );
    return [String(defaultStatus), { description: 'OK' }];
  }
  return [
    String(defaultStatus),
    {
      description: 'OK',
      content: { 'application/json': { schema: typeSchema(typeText, types, used) as never } },
    },
  ];
}

function zodExport(
  name: string,
  what: string,
  route: RouteInfo,
  problems: string[],
): ZodTypeAny | undefined {
  const value = sharedExports[name];
  if (isZod(value)) return value;
  problems.push(
    `${route.key}: ${what} schema \`${name}\` is not a zod schema exported by @skillforge/shared`,
  );
  return undefined;
}

/** Builds the OpenAPI 3.1 document from the controllers, the shared zod schemas and route-docs.ts. */
export function buildOpenApi(): BuildResult {
  const problems: string[] = [];
  const routes = listRoutes();
  const sources = scanControllers();
  const types = sharedTypeIndex();
  const usedTypes = new Set<string>();
  const registry = new OpenAPIRegistry();
  const registered = new Map<ZodTypeAny, ZodTypeAny>();
  const component = (name: string, schema: ZodTypeAny) => {
    if (!registered.has(schema))
      registered.set(schema, registry.register(componentName(name), schema));
    return registered.get(schema)!;
  };

  registry.registerComponent('securitySchemes', 'accessToken', {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'JWT',
    description:
      'Access token from sign-in (`accessToken`), valid for a few minutes and renewed with `POST /api/v1/auth/refresh`. The listed values are the permission the route needs.',
  });
  registry.registerComponent('securitySchemes', 'apiKey', {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'sfk_<public id>_<secret>',
    description:
      'API key created by a Super Admin on Integrations & Retention → API keys. Works only on the integration routes. The listed values are the scope the key needs.',
  });
  registry.registerComponent('securitySchemes', 'fileCookie', {
    type: 'apiKey',
    in: 'cookie',
    name: 'sf_fs',
    description:
      'File viewing cookie from `POST /api/v1/assets/file-session`, for video, image and PDF viewers.',
  });
  registry.registerComponent('schemas', 'Error', {
    type: 'object',
    required: ['error'],
    properties: {
      error: {
        type: 'object',
        required: ['code', 'message'],
        properties: {
          code: { type: 'string', examples: ['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN'] },
          message: {
            type: 'string',
            description: 'Plain-English message that can be shown to the user.',
          },
          details: { description: 'For VALIDATION_FAILED: a list of `{ path, message }`.' },
          requestId: {
            type: 'string',
            description: 'Also in the `x-request-id` header; quote it when reporting a problem.',
          },
        },
      },
    },
  });
  const errorRef = { $ref: '#/components/schemas/Error' };
  registry.registerComponent('responses', 'Error', {
    description: 'Something went wrong; see `error.code`.',
    content: { 'application/json': { schema: errorRef } },
  });
  registry.registerComponent('responses', 'Unauthorized', {
    description: 'Not signed in, the token expired, or the API key is not valid.',
    content: { 'application/json': { schema: errorRef } },
  });
  registry.registerComponent('responses', 'Forbidden', {
    description: 'Signed in, but without the permission or API key scope the route needs.',
    content: { 'application/json': { schema: errorRef } },
  });
  for (const [key, schema] of Object.entries(REPORT_QUERY_SCHEMAS))
    component(
      `ReportQuery-${key}`.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()),
      schema,
    );

  const seen = new Set<string>();
  for (const route of routes) {
    seen.add(route.key);
    const doc = ROUTE_DOCS[route.key];
    const src = sources.get(`${route.controllerName}.${route.handlerName}`);
    if (!doc) problems.push(`${route.key}: no entry in route-docs.ts`);
    if (!src)
      problems.push(
        `${route.key}: ${route.controllerName}.${route.handlerName} not found in a *.controller.ts file`,
      );
    if (route.access.kind === 'none')
      problems.push(
        `${route.key}: no access decorator (@Public, @Authenticated, @RequirePermission or @ApiKeyRoute)`,
      );
    if (!doc || !src) continue;
    const tag = TAGS[src.moduleName];
    if (!tag)
      problems.push(`${route.key}: no tag for module folder "${src.moduleName}" in route-docs.ts`);

    const params: Record<string, ZodTypeAny> = {};
    for (const name of [...route.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!)) {
      const format = src.pathParams[name] ?? 'string';
      params[name] =
        format === 'uuid'
          ? z.string().uuid()
          : format === 'integer'
            ? z.number().int()
            : z.string();
    }

    const request: RouteConfig['request'] = {};
    if (Object.keys(params).length) request.params = z.object(params);
    const querySchemaName = src.querySchema ?? doc.query;
    if (querySchemaName) {
      const schema = zodExport(querySchemaName, 'query', route, problems);
      if (schema) request.query = schema as AnyZodObject;
    } else if (src.queryParams.length) {
      request.query = z.object(
        Object.fromEntries(src.queryParams.map((q) => [q, z.string().optional()])),
      );
    } else if (src.takesQuery && route.key !== 'GET /api/v1/reports/{report}') {
      problems.push(
        `${route.key}: takes a query string but no schema was found; add \`query\` in route-docs.ts`,
      );
    }
    const bodySchemaName = src.bodySchema ?? doc.body;
    if (doc.multipart) {
      request.body = {
        required: true,
        content: {
          'multipart/form-data': {
            schema: {
              type: 'object',
              required: ['file'],
              properties: {
                file: { type: 'string', format: 'binary' },
                ...Object.fromEntries(
                  Object.entries(doc.multipart.fields).map(([k, d]) => [
                    k,
                    { type: 'string', description: d },
                  ]),
                ),
              },
            },
          },
        },
      };
    } else if (bodySchemaName) {
      const schema = zodExport(bodySchemaName, 'body', route, problems);
      if (schema)
        request.body = {
          required: true,
          content: { 'application/json': { schema: component(bodySchemaName, schema) } },
        };
    } else if (src.takesBody) {
      problems.push(
        `${route.key}: takes a body but no schema was found; add \`body\` in route-docs.ts`,
      );
    }

    const [status, ok] = successResponse(route, src, doc, types, usedTypes, problems);
    const responses: RouteConfig['responses'] = { [status]: ok };
    if (route.access.kind !== 'public')
      responses['401'] = { $ref: '#/components/responses/Unauthorized' };
    if (route.access.kind === 'permission' || route.access.kind === 'api-key')
      responses['403'] = { $ref: '#/components/responses/Forbidden' };
    responses.default = { $ref: '#/components/responses/Error' };

    const a = route.access;
    registry.registerPath({
      method: route.method,
      path: route.path,
      operationId: `${route.controllerName.replace(/Controller$/, '')}_${route.handlerName}`,
      summary: doc.summary,
      description: [doc.description, accessText(route)].filter(Boolean).join('\n\n'),
      tags: tag ? [tag.name] : [],
      security: security(route),
      ...(Object.keys(request).length ? { request } : {}),
      responses,
      'x-access': a.kind,
      ...(a.kind === 'permission' ? { 'x-permission': a.permission } : {}),
      ...(a.kind === 'api-key'
        ? {
            'x-api-key-scope': a.scope,
            ...(a.userPermission ? { 'x-permission': a.userPermission } : {}),
          }
        : {}),
      ...(route.rateLimitBucket ? { 'x-rate-limit': route.rateLimitBucket } : {}),
    });
  }
  for (const key of Object.keys(ROUTE_DOCS))
    if (!seen.has(key)) problems.push(`${key}: in route-docs.ts but no controller has this route`);

  for (const name of [...usedTypes].sort()) {
    registry.registerComponent('schemas', name, {
      type: 'object',
      description: `TypeScript type \`${name}\` in \`${types.get(name)}\`. Its fields are listed there.`,
      'x-typescript-type': name,
    });
  }

  const usedTags = new Set(
    routes.map((r) => sources.get(`${r.controllerName}.${r.handlerName}`)?.moduleName),
  );
  const document = new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'SkillForge API',
      version: '1',
      description: [
        'Generated from the code by `pnpm openapi`; do not edit by hand.',
        'Every route needs the `Authorization: Bearer <token>` header unless it says it is public.',
        'Each operation says who may call it: `x-access` is `public`, `signed-in`, `permission` or `api-key`; `x-permission` names the permission and `x-api-key-scope` the API key scope.',
        'Managers are limited to their own team: a person outside the team answers 404, as if they did not exist.',
        'Response types name a TypeScript type in `packages/shared/src`; request bodies and query strings are the exact zod schemas the API checks.',
        'Guides: `docs/integration-api-guide.md` (API keys, webhooks), `docs/permission-matrix.md` (who may do what).',
      ].join('\n\n'),
    },
    servers: [{ url: '/', description: 'The SkillForge server you are signed in to' }],
    tags: Object.entries(TAGS)
      .filter(([folder]) => usedTags.has(folder))
      .map(([, t]) => t),
  });
  return { document, problems, routes };
}

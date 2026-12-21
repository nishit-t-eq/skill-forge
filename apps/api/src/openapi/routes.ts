import 'reflect-metadata';
import { RequestMethod, type Type } from '@nestjs/common';
import {
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  MODULE_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { AppModule } from '../app.module';
import { GLOBAL_PREFIX, GLOBAL_PREFIX_EXCLUDE } from '../app';
import { NO_AUDIT_KEY } from '../common/audit-context';
import {
  AUTHENTICATED_KEY,
  FILE_COOKIE_KEY,
  PERMISSION_KEY,
  PUBLIC_KEY,
  RATE_LIMIT_KEY,
} from '../common/decorators';
import type { AppConfig } from '../config/config';
import { API_KEY_ROUTE_KEY, type ApiKeyRouteRule } from '../modules/iam/api-key-auth';

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** Who may call a route, read from the same decorators the guards read (ADR-004, ADR-023). */
export type RouteAccess =
  | { kind: 'public' }
  | { kind: 'signed-in' }
  | { kind: 'permission'; permission: string }
  | { kind: 'api-key'; scope: string; userPermission?: string }
  /** No access decorator: PolicyGuard refuses every call. The tests reject such a route. */
  | { kind: 'none' };

export interface RouteInfo {
  method: HttpMethod;
  /** OpenAPI form with the global prefix, for example `/api/v1/courses/{id}`. */
  path: string;
  /** Registry key: `GET /api/v1/courses/{id}`. */
  key: string;
  controller: Type;
  controllerName: string;
  handlerName: string;
  access: RouteAccess;
  /** Also accepts the file viewing cookie (ADR-011). */
  fileCookie: boolean;
  rateLimitBucket?: string;
  httpCode?: number;
  noAuditReason?: string;
}

const METHODS: Partial<Record<RequestMethod, HttpMethod>> = {
  [RequestMethod.GET]: 'get',
  [RequestMethod.POST]: 'post',
  [RequestMethod.PUT]: 'put',
  [RequestMethod.PATCH]: 'patch',
  [RequestMethod.DELETE]: 'delete',
};
const METHOD_ORDER: HttpMethod[] = ['get', 'post', 'put', 'patch', 'delete'];

type ModuleRef =
  | Type
  | { module: Type; controllers?: Type[]; imports?: ModuleRef[] }
  | { forwardRef: () => ModuleRef };

/** Every controller the API mounts, found by walking the module tree from AppModule. */
export function listControllers(): Type[] {
  const seen = new Set<unknown>();
  const controllers: Type[] = [];
  const visit = (ref: ModuleRef | undefined) => {
    if (!ref) return;
    if (typeof ref === 'object' && 'forwardRef' in ref) return visit(ref.forwardRef());
    const moduleClass = typeof ref === 'function' ? ref : ref.module;
    if (seen.has(moduleClass)) return;
    seen.add(moduleClass);
    const own =
      (Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, moduleClass) as Type[] | undefined) ?? [];
    const dynamic = typeof ref === 'object' ? (ref.controllers ?? []) : [];
    for (const c of [...own, ...dynamic]) if (!controllers.includes(c)) controllers.push(c);
    const imports = [
      ...((Reflect.getMetadata(MODULE_METADATA.IMPORTS, moduleClass) as ModuleRef[] | undefined) ??
        []),
      ...(typeof ref === 'object' ? (ref.imports ?? []) : []),
    ];
    imports.forEach(visit);
  };
  // The config is only stored in providers; nothing is created here.
  visit(AppModule.forConfig({} as AppConfig) as ModuleRef);
  return controllers;
}

const asList = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(String) : [value === undefined ? '' : String(value)];

function joinPath(...parts: string[]): string {
  const joined = parts
    .flatMap((p) => p.split('/'))
    .filter((p) => p.length > 0)
    .join('/');
  return `/${joined}`;
}

/** `:id` and a named wildcard `*path` (rest of the URL) both become `{name}`. */
const toOpenApiPath = (nestPath: string) => nestPath.replace(/[:*]([A-Za-z0-9_]+)/g, '{$1}');

function metadata<T>(key: string, handler: object, controller: Type): T | undefined {
  return (
    (Reflect.getMetadata(key, handler) as T | undefined) ??
    (Reflect.getMetadata(key, controller) as T | undefined)
  );
}

function accessOf(handler: object, controller: Type): RouteAccess {
  if (metadata<boolean>(PUBLIC_KEY, handler, controller)) return { kind: 'public' };
  const keyRoute = metadata<ApiKeyRouteRule>(API_KEY_ROUTE_KEY, handler, controller);
  if (keyRoute)
    return {
      kind: 'api-key',
      scope: keyRoute.scope,
      ...(keyRoute.userPermission ? { userPermission: keyRoute.userPermission } : {}),
    };
  const permission = metadata<string>(PERMISSION_KEY, handler, controller);
  if (permission) return { kind: 'permission', permission };
  if (metadata<boolean>(AUTHENTICATED_KEY, handler, controller)) return { kind: 'signed-in' };
  return { kind: 'none' };
}

/** Every HTTP route of the API, sorted by path then method. */
export function listRoutes(): RouteInfo[] {
  const routes: RouteInfo[] = [];
  for (const controller of listControllers()) {
    const base = asList(Reflect.getMetadata(PATH_METADATA, controller));
    const proto = controller.prototype as Record<string, unknown>;
    for (const handlerName of Object.getOwnPropertyNames(proto)) {
      if (handlerName === 'constructor') continue;
      const handler = proto[handlerName];
      if (typeof handler !== 'function') continue;
      const nestMethod = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
      const routePath = Reflect.getMetadata(PATH_METADATA, handler) as unknown;
      if (nestMethod === undefined || routePath === undefined) continue;
      const method = METHODS[nestMethod];
      if (!method)
        throw new Error(
          `${controller.name}.${handlerName}: HTTP method ${RequestMethod[nestMethod]} is not supported by the document`,
        );
      for (const b of base) {
        for (const r of asList(routePath)) {
          const local = joinPath(b, r);
          const excluded = GLOBAL_PREFIX_EXCLUDE.includes(local.slice(1));
          const path = toOpenApiPath(excluded ? local : joinPath(GLOBAL_PREFIX, local));
          const rateLimitBucket = Reflect.getMetadata(RATE_LIMIT_KEY, handler) as
            string | undefined;
          const httpCode = Reflect.getMetadata(HTTP_CODE_METADATA, handler) as number | undefined;
          const noAuditReason = metadata<string>(NO_AUDIT_KEY, handler, controller);
          routes.push({
            method,
            path,
            key: `${method.toUpperCase()} ${path}`,
            controller,
            controllerName: controller.name,
            handlerName,
            access: accessOf(handler, controller),
            fileCookie: Boolean(metadata<boolean>(FILE_COOKIE_KEY, handler, controller)),
            ...(rateLimitBucket ? { rateLimitBucket } : {}),
            ...(httpCode ? { httpCode } : {}),
            ...(noAuditReason ? { noAuditReason } : {}),
          });
        }
      }
    }
  }
  return routes.sort((a, b) =>
    a.path === b.path
      ? METHOD_ORDER.indexOf(a.method) - METHOD_ORDER.indexOf(b.method)
      : a.path < b.path
        ? -1
        : 1,
  );
}

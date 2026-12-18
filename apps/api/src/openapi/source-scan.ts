import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';

/** What a controller method's source says about its request and response (read, never run). */
export interface HandlerSource {
  /** Path of the controller file, relative to `apps/api/src`, with forward slashes. */
  file: string;
  /** The module folder under `modules/`, or the top folder for files outside it. */
  moduleName: string;
  /** Name of the zod schema the request body is parsed with, when the controller parses it. */
  bodySchema?: string;
  /** True when the method takes the request body, parsed here or in a service. */
  takesBody: boolean;
  /** Name of the zod schema the query string is parsed with. */
  querySchema?: string;
  /** True when the method takes the whole query string, parsed here or in a service. */
  takesQuery: boolean;
  /** Single query values read with `@Query('name')`. */
  queryParams: string[];
  /** Format of each path parameter, from its pipe. */
  pathParams: Record<string, 'uuid' | 'integer' | 'string'>;
  /** The method writes the response itself (`@Res()` without passthrough): a file, a stream or a redirect. */
  writesResponse: boolean;
  /** TypeScript return type without `Promise<…>`, or undefined when not written down. */
  returnType?: string;
  /** The method carries an HTTP route decorator (`@Get`, `@Post`, …). */
  isRoute: boolean;
}

const ROUTE_DECORATORS = ['Get', 'Post', 'Put', 'Patch', 'Delete', 'All', 'Options', 'Head'];

/** The API's source folder, from `src/openapi` in tests or `dist/openapi` in the built command. */
export const API_SRC_DIR = join(__dirname, '..', '..', 'src');

function controllerFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return controllerFiles(full);
    return entry.name.endsWith('.controller.ts') ? [full] : [];
  });
}

const decoratorsOf = (node: ts.Node): ts.Decorator[] =>
  ts.canHaveDecorators(node) ? [...(ts.getDecorators(node) ?? [])] : [];

function decoratorCall(
  decorator: ts.Decorator,
): { name: string; args: readonly ts.Expression[] } | undefined {
  const expr = decorator.expression;
  if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression))
    return { name: expr.expression.text, args: expr.arguments };
  return undefined;
}

function unwrapPromise(type: ts.TypeNode | undefined, sf: ts.SourceFile): string | undefined {
  if (!type) return undefined;
  if (
    ts.isTypeReferenceNode(type) &&
    ts.isIdentifier(type.typeName) &&
    type.typeName.text === 'Promise' &&
    type.typeArguments?.[0]
  ) {
    return type.typeArguments[0].getText(sf).replace(/\s+/g, ' ');
  }
  return type.getText(sf).replace(/\s+/g, ' ');
}

function scanMethod(
  method: ts.MethodDeclaration,
  sf: ts.SourceFile,
  file: string,
  moduleName: string,
): HandlerSource {
  let bodyParam: string | undefined;
  let queryParam: string | undefined;
  const queryParams: string[] = [];
  const pathParams: HandlerSource['pathParams'] = {};
  let writesResponse = false;
  for (const param of method.parameters) {
    const name = ts.isIdentifier(param.name) ? param.name.text : undefined;
    for (const d of decoratorsOf(param)) {
      const call = decoratorCall(d);
      if (!call) continue;
      const first = call.args[0];
      if (call.name === 'Body') bodyParam = name;
      if (call.name === 'Query') {
        if (first && ts.isStringLiteral(first)) queryParams.push(first.text);
        else queryParam = name;
      }
      if (call.name === 'Param' && first && ts.isStringLiteral(first)) {
        const pipe = call.args[1]?.getText(sf) ?? '';
        pathParams[first.text] = /uuid/i.test(pipe)
          ? 'uuid'
          : /ParseInt/.test(pipe)
            ? 'integer'
            : 'string';
      }
      if (call.name === 'Res' && !(first && /passthrough:\s*true/.test(first.getText(sf))))
        writesResponse = true;
    }
  }
  let bodySchema: string | undefined;
  let querySchema: string | undefined;
  const note = (schema: string, arg: ts.Expression | undefined) => {
    if (!arg || !ts.isIdentifier(arg)) return;
    if (arg.text === bodyParam) bodySchema ??= schema;
    if (arg.text === queryParam) querySchema ??= schema;
  };
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      // parse(schema, input)
      if (
        ts.isIdentifier(callee) &&
        callee.text === 'parse' &&
        node.arguments[0] &&
        ts.isIdentifier(node.arguments[0])
      )
        note(node.arguments[0].text, node.arguments[1]);
      // schema.parse(input) / schema.safeParse(input)
      if (
        ts.isPropertyAccessExpression(callee) &&
        ['parse', 'safeParse'].includes(callee.name.text) &&
        ts.isIdentifier(callee.expression)
      )
        note(callee.expression.text, node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  if (method.body) visit(method.body);
  return {
    file,
    moduleName,
    ...(bodySchema ? { bodySchema } : {}),
    takesBody: bodyParam !== undefined,
    ...(querySchema ? { querySchema } : {}),
    takesQuery: queryParam !== undefined,
    queryParams,
    pathParams,
    writesResponse,
    ...(method.type ? { returnType: unwrapPromise(method.type, sf) } : {}),
    isRoute: decoratorsOf(method).some((d) =>
      ROUTE_DECORATORS.includes(decoratorCall(d)?.name ?? ''),
    ),
  };
}

/** Reads every `*.controller.ts` under the API source: `ClassName.methodName` → what its source says. */
export function scanControllers(srcDir = API_SRC_DIR): Map<string, HandlerSource> {
  const result = new Map<string, HandlerSource>();
  for (const full of controllerFiles(srcDir)) {
    const file = relative(srcDir, full).split(sep).join('/');
    const parts = file.split('/');
    const moduleName = parts[0] === 'modules' ? parts[1]! : parts[0]!;
    const sf = ts.createSourceFile(full, readFileSync(full, 'utf8'), ts.ScriptTarget.ES2022, true);
    sf.forEachChild((node) => {
      if (!ts.isClassDeclaration(node) || !node.name) return;
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
          result.set(
            `${node.name.text}.${member.name.text}`,
            scanMethod(member, sf, file, moduleName),
          );
        }
      }
    });
  }
  return result;
}

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_ROLE_PERMISSIONS,
  PERMISSION_DESCRIPTIONS,
  PERMISSIONS,
  ROLE_CODES,
  ROLE_NAMES,
  TENANT_WIDE_ROLES,
} from '@skillforge/shared';
import ts from 'typescript';
import type { RouteInfo } from './routes';
import { API_SRC_DIR } from './source-scan';

export const REPO_ROOT = join(API_SRC_DIR, '..', '..', '..');
export const PERMISSION_MATRIX_FILE = join(REPO_ROOT, 'docs', 'permission-matrix.md');
export const GENERATED_START = '<!-- generated:start (pnpm openapi) -->';
export const GENERATED_END = '<!-- generated:end -->';

/** Pages in the web app's menu and the permission each needs, read from apps/web/src/app/navItems.ts. */
export function webPages(
  file = join(REPO_ROOT, 'apps', 'web', 'src', 'app', 'navItems.ts'),
): { label: string; path: string; permission: string }[] {
  const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true);
  const pages: { label: string; path: string; permission: string }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const props = Object.fromEntries(
        node.properties.flatMap((p) =>
          ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && ts.isStringLiteral(p.initializer)
            ? [[p.name.text, p.initializer.text]]
            : [],
        ),
      ) as Record<string, string>;
      if (props.label && props.path && props.permission)
        pages.push({ label: props.label, path: props.path, permission: props.permission });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return pages;
}

const cell = (s: string) => s.replace(/\|/g, '\\|');

/** The generated part of docs/permission-matrix.md, from the role defaults in packages/shared and the API routes. */
export function renderPermissionMatrix(routes: RouteInfo[]): string {
  const pages = webPages();
  const lines: string[] = [];
  lines.push(GENERATED_START);
  lines.push(
    '<!-- Do not edit between these markers: run `pnpm openapi` after changing roles, permissions or routes. -->',
  );
  lines.push('');
  lines.push('### Roles and permissions');
  lines.push('');
  lines.push(
    `| Permission | What it allows | ${ROLE_CODES.map((r) => ROLE_NAMES[r]).join(' | ')} |`,
  );
  lines.push(`|---|---|${ROLE_CODES.map(() => ':-:').join('|')}|`);
  for (const p of PERMISSIONS) {
    const marks = ROLE_CODES.map((r) =>
      (DEFAULT_ROLE_PERMISSIONS[r] as readonly string[]).includes(p) ? 'yes' : '',
    );
    lines.push(`| \`${p}\` | ${cell(PERMISSION_DESCRIPTIONS[p])} | ${marks.join(' | ')} |`);
  }
  lines.push('');
  lines.push(
    `Roles that see the whole company when granted company-wide: ${TENANT_WIDE_ROLES.map((r) => ROLE_NAMES[r]).join(', ')}.`,
  );
  lines.push('');
  lines.push('### Pages in the menu');
  lines.push('');
  lines.push('| Page | Address | Permission |');
  lines.push('|---|---|---|');
  for (const page of pages)
    lines.push(`| ${cell(page.label)} | \`${page.path}\` | \`${page.permission}\` |`);
  lines.push('');
  lines.push('### API routes by access rule');
  lines.push('');
  lines.push(
    'Every route of the API, grouped by what it needs. Paths start with `/api/v1` except `/health`. Details are in [openapi.yaml](openapi.yaml).',
  );
  const groups = new Map<string, string[]>();
  const add = (group: string, route: RouteInfo) =>
    groups.set(group, [
      ...(groups.get(group) ?? []),
      `\`${route.method.toUpperCase()} ${route.path}\``,
    ]);
  for (const route of routes) {
    const a = route.access;
    if (a.kind === 'public') add('Public (no sign-in)', route);
    else if (a.kind === 'signed-in') add('Any signed-in user', route);
    else if (a.kind === 'permission') add(`\`${a.permission}\``, route);
    else if (a.kind === 'api-key')
      add(
        `API key scope \`${a.scope}\`` +
          (a.userPermission ? ` (or a signed-in user with \`${a.userPermission}\`)` : ''),
        route,
      );
    else add('No access rule (always refused)', route);
  }
  const order = (g: string) =>
    g.startsWith('Public') ? 0 : g.startsWith('Any') ? 1 : g.startsWith('API') ? 3 : 2;
  for (const group of [...groups.keys()].sort(
    (a, b) => order(a) - order(b) || a.localeCompare(b),
  )) {
    lines.push('');
    lines.push(`**${group}**`);
    lines.push('');
    for (const r of groups.get(group)!) lines.push(`- ${r}`);
  }
  lines.push('');
  lines.push(GENERATED_END);
  return lines.join('\n');
}

/** Replaces the generated part of the permission matrix document, keeping the hand-written text around it. */
export function withGeneratedSection(current: string, generated: string): string {
  const start = current.indexOf(GENERATED_START);
  const end = current.indexOf(GENERATED_END);
  if (start < 0 || end < start)
    throw new Error(
      `${PERMISSION_MATRIX_FILE} must contain the markers ${GENERATED_START} and ${GENERATED_END}`,
    );
  return current.slice(0, start) + generated + current.slice(end + GENERATED_END.length);
}

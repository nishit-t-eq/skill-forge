import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { buildOpenApi } from './build-openapi';
import {
  PERMISSION_MATRIX_FILE,
  REPO_ROOT,
  renderPermissionMatrix,
  withGeneratedSection,
} from './permission-matrix';
import { API_SRC_DIR } from './source-scan';

export const OPENAPI_YAML_FILE = join(REPO_ROOT, 'docs', 'openapi.yaml');
/** The copy the API serves at GET /api/v1/openapi.json (compiled into the build). */
export const OPENAPI_JSON_FILE = join(API_SRC_DIR, 'openapi', 'openapi.generated.json');

const YAML_HEADER = [
  '# SkillForge API: OpenAPI 3.1 description.',
  '# Generated from the API code by `pnpm openapi`. Do not edit by hand: the tests fail when it is out of date.',
  '# Signed-in Super Admins and L&D Admins can also fetch it from GET /api/v1/openapi.json.',
  '',
].join('\n');

export interface GeneratedFile {
  path: string;
  content: string;
}

/** Every file `pnpm openapi` writes, with the content it should have now. Throws when the code cannot be documented. */
export function generatedFiles(): GeneratedFile[] {
  const { document, problems, routes } = buildOpenApi();
  if (problems.length) throw new Error(`The API cannot be documented:\n- ${problems.join('\n- ')}`);
  const matrix = existsSync(PERMISSION_MATRIX_FILE)
    ? readFileSync(PERMISSION_MATRIX_FILE, 'utf8')
    : '';
  return [
    {
      path: OPENAPI_YAML_FILE,
      content: YAML_HEADER + stringify(document, { lineWidth: 0, aliasDuplicateObjects: false }),
    },
    { path: OPENAPI_JSON_FILE, content: `${JSON.stringify(document, null, 2)}\n` },
    {
      path: PERMISSION_MATRIX_FILE,
      content: withGeneratedSection(matrix, renderPermissionMatrix(routes)),
    },
  ];
}

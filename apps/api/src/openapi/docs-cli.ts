import { readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { generatedFiles } from './generated-files';
import { REPO_ROOT } from './permission-matrix';

/**
 * `pnpm openapi`: writes docs/openapi.yaml, the served JSON copy and the generated part of
 * docs/permission-matrix.md from the code. Run from the built API (`dist/openapi/docs-cli.js`).
 */
function main() {
  for (const file of generatedFiles()) {
    const name = relative(REPO_ROOT, file.path);
    let current = '';
    try {
      current = readFileSync(file.path, 'utf8');
    } catch {
      // new file
    }
    if (current === file.content) {
      console.log(`unchanged  ${name}`);
      continue;
    }
    writeFileSync(file.path, file.content);
    console.log(`written    ${name}`);
  }
}

try {
  main();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
